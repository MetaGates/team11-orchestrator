import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type Database from "better-sqlite3";
import { z } from "zod";
import { computeCompositeScore, estimateTokens } from "../scoring.js";
import { extractKeywords, buildFtsQuery } from "../tokenize.js";
import { embed, embeddingsAvailable } from "../embeddings.js";
import { findingStatus, touchManyOnRead, touchOnRead } from "../decay.js";

export function registerRecallTools(
  server: McpServer,
  db: Database.Database,
): void {
  // recall_context — primary retrieval tool
  server.tool(
    "recall_context",
    "Retrieve relevant context for a task from Team11's persistent memory. Returns findings, decisions, gotchas, and pheromone data ranked by relevance.",
    {
      task_description: z
        .string()
        .describe("Natural language description of the task"),
      max_tokens: z
        .number()
        .optional()
        .default(8000)
        .describe("Maximum tokens in response"),
    },
    async ({ task_description, max_tokens }) => {
      const keywords = extractKeywords(task_description);
      if (keywords.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                query: task_description,
                results_count: 0,
                findings: [],
                decisions: [],
                gotchas: [],
                facts: [],
                pheromones: [],
              }),
            },
          ],
        };
      }

      const ftsQuery = buildFtsQuery(keywords);
      const queryVector = embeddingsAvailable() ? await embed(task_description) : null;

      // Both indexes must see the same revision if another process corrects a claim.
      const merged = db.transaction(() => {
        const ftsResults = db.prepare(`
          SELECT f.*, bm25(findings_fts, 10.0, 1.0, 2.0) as bm25_score
          FROM findings_fts JOIN findings f ON f.id = findings_fts.rowid
          WHERE findings_fts MATCH ? AND COALESCE(f.superseded_by, 0) = 0
          ORDER BY bm25_score LIMIT 50
        `).all(ftsQuery);
        const vectors = queryVector ? db.prepare(`
          SELECT f.*, v.distance FROM findings_vec v JOIN findings f ON f.id = v.finding_id
          WHERE v.embedding MATCH ? AND k = 30 AND COALESCE(f.superseded_by, 0) = 0
          ORDER BY v.distance
        `).all(Buffer.from(queryVector.buffer)) : [];
        return mergeWithRRF(ftsResults, vectors);
      })();
      const scored = merged.map((r: any) => ({
        ...r,
        composite_score: computeCompositeScore({
          ...r,
          bm25_score: r.bm25_score ?? 0,
        }),
      }));
      // Final sort: RRF score primary, composite secondary
      scored.sort((a: any, b: any) => {
        const rrfDiff = (b.rrf_score ?? 0) - (a.rrf_score ?? 0);
        if (Math.abs(rrfDiff) > 0.001) return rrfDiff;
        return b.composite_score - a.composite_score;
      });

      // Token budget enforcement — reserve 500 tokens for envelope.
      // Skip-and-continue (not break): a single oversized high-rank entry must
      // not drop every smaller, lower-ranked entry after it.
      let tokenBudget = max_tokens - 500;
      const included: any[] = [];
      for (const r of scored) {
        const est = estimateTokens(r.title + r.content + (r.source_file ?? "") + (r.source_pair ?? ""));
        if (tokenBudget - est < 0) continue;
        tokenBudget -= est;
        included.push(r);
      }
      touchManyOnRead(db, included.map((r) => r.id));

      // Pheromone lookup by keyword match.
      // Per-keyword OR-expansion: ANY keyword matching ANY of the three columns
      // is a hit. The previous `%kw1%kw2%kw3%` single pattern required all
      // keywords to appear in that exact left-to-right order (ordered-AND),
      // which returned zero pheromones on any reordering. Each clause is a
      // bound parameter — no string interpolation into SQL.
      const pheromoneColumns = ["task", "files_touched", "gotchas"];
      const pheromoneClauses: string[] = [];
      const pheromoneParams: string[] = [];
      for (const keyword of keywords) {
        const likeParam = `%${keyword}%`;
        for (const column of pheromoneColumns) {
          pheromoneClauses.push(`${column} LIKE ?`);
          pheromoneParams.push(likeParam);
        }
      }
      const pheromones = db
        .prepare(
          `
        SELECT * FROM pheromones
        WHERE ${pheromoneClauses.join(" OR ")}
        ORDER BY created_at DESC LIMIT 10
      `,
        )
        .all(...pheromoneParams);

      const response = {
        query: task_description,
        results_count: included.length,
        token_estimate: max_tokens - tokenBudget,
        findings: included
          .filter((r: any) => r.type === "finding")
          .map(summarize),
        decisions: included
          .filter((r: any) => r.type === "decision")
          .map(summarize),
        gotchas: included
          .filter((r: any) => r.type === "gotcha")
          .map(summarize),
        facts: included
          .filter((r: any) => r.type === "fact")
          .map(summarize),
        // 'architecture' is a valid type in the schema enum (store.ts) and in
        // the search/list type filters. Without this bucket an architecture row
        // that ranks high is counted in results_count, charges the token budget,
        // and is counted as accessed — yet never appears in the output.
        architecture: included
          .filter((r: any) => r.type === "architecture")
          .map(summarize),
        pheromones: pheromones.map((p: any) => ({
          task: p.task,
          pair: p.pair,
          difficulty: p.difficulty,
          files: safeJsonParse(p.files_touched, []),
          gotchas: safeJsonParse(p.gotchas, []),
          duration_minutes: p.duration_minutes,
          estimated_duration_minutes: p.estimated_duration_minutes,
          rounds: p.rounds,
          findings_count: p.findings_count,
          verdict_breakdown: safeJsonParse(p.verdict_breakdown, null),
          created_at: p.created_at,
        })),
      };

      return {
        content: [
          { type: "text" as const, text: JSON.stringify(response, null, 2) },
        ],
      };
    },
  );

  // get_detail — fetch full content by ID
  server.tool(
    "get_detail",
    "Get the full content of a specific memory entry by ID. Use after recall_context returns summaries.",
    {
      id: z.number().describe("The finding/decision/gotcha ID"),
      include_history: z.boolean().optional().default(false)
        .describe("Include linked earlier and later revisions, their sources, and their status."),
    },
    async ({ id, include_history }) => {
      const result = db.transaction(() => {
        const entry = db.prepare("SELECT * FROM findings WHERE id = ?")
          .get(id) as { superseded_by: number | null; [key: string]: unknown } | undefined;
        if (!entry) return { error: "Not found" };
        entry.status = findingStatus(entry.superseded_by);
        touchOnRead(db, id);
        if (!include_history) return entry;

        // UNION deduplicates IDs even if an imported legacy chain contains a cycle.
        const revisions = db.prepare(`WITH RECURSIVE related(id) AS (
          VALUES (?)
          UNION SELECT f.superseded_by FROM findings f JOIN related r ON f.id = r.id WHERE f.superseded_by > 0
          UNION SELECT f.id FROM findings f JOIN related r ON f.superseded_by = r.id
        )
        SELECT f.id, f.title, f.type, f.created_at, f.source_file, f.source_pair, f.superseded_by
        FROM findings f JOIN related r ON r.id = f.id ORDER BY f.created_at, f.id`).all(id) as
          Array<{ superseded_by: number | null }>;
        entry.history = revisions.map((r) => ({ ...r, status: findingStatus(r.superseded_by) }));
        return entry;
      }).immediate();
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    },
  );
}

function summarize(r: any) {
  return {
    id: r.id,
    title: r.title,
    type: r.type,
    source_file: r.source_file,
    source_pair: r.source_pair,
    confidence: r.confidence,
    // `score` reflects the PRIMARY sort key (RRF) — the list is ordered by
    // rrf_score first, composite_score only as a tiebreaker (see the sort
    // comparator). Reporting composite_score as `score` mislabeled the rank.
    score: Math.round((r.rrf_score ?? 0) * 10000) / 10000,
    composite_score: Math.round((r.composite_score ?? 0) * 100) / 100,
    created_at: r.created_at,
    summary:
      r.content.length > 200
        ? r.content.substring(0, 200) + "..."
        : r.content,
  };
}

function safeJsonParse(str: string | null, fallback: any): any {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/**
 * Reciprocal Rank Fusion (RRF) to merge FTS5 + vector search results.
 * RRF score = sum(1 / (k + rank)) across both result sets.
 * k = 60 is the standard constant.
 */
function mergeWithRRF(ftsResults: any[], vecResults: any[], k: number = 60): any[] {
  const scores = new Map<number, { item: any; score: number }>();

  ftsResults.forEach((item, rank) => {
    const existing = scores.get(item.id) || { item, score: 0 };
    existing.score += 1 / (k + rank);
    if (!scores.has(item.id)) existing.item = item;
    scores.set(item.id, existing);
  });

  vecResults.forEach((item, rank) => {
    const existing = scores.get(item.id) || { item, score: 0 };
    existing.score += 1 / (k + rank);
    if (!scores.has(item.id)) existing.item = item;
    scores.set(item.id, existing);
  });

  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .map(({ item, score }) => ({ ...item, rrf_score: score }));
}
