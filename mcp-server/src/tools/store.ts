import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type Database from "better-sqlite3";
import { z } from "zod";
import { createHash } from "node:crypto";
import { embed, embeddingsAvailable } from "../embeddings.js";
import { forceSync, isSyncActive } from "../sync.js";

/**
 * Generate and store embedding for a finding.
 * Skips if embeddings unavailable or content unchanged (by hash).
 */
async function storeEmbedding(db: Database.Database, findingId: number | bigint, content: string): Promise<void> {
  if (!embeddingsAvailable()) return;

  const contentHash = createHash("sha256").update(content).digest("hex");

  // Check cache — skip if content unchanged
  const cached = db.prepare(`SELECT content_hash FROM embedding_cache WHERE finding_id = ?`).get(Number(findingId)) as { content_hash: string } | undefined;
  if (cached && cached.content_hash === contentHash) return;

  const vector = await embed(content);
  if (!vector) return;

  const vectorBlob = Buffer.from(vector.buffer);
  const id = Number(findingId);

  // Both writes must land together or not at all: the embedding_cache hash is the
  // short-circuit guard at the top of this function, so a crash AFTER the vec
  // insert but BEFORE the cache insert (or vice versa) would permanently desync
  // the two — the cache would say "up to date" while findings_vec held a stale or
  // missing vector. better-sqlite3 transactions are synchronous, and the only
  // async step (embed) already completed above, so this wraps cleanly.
  const writeBoth = db.transaction((blob: Buffer, hash: string) => {
    // sqlite-vec's vec0 virtual table does NOT honour OR REPLACE: re-embedding
    // an existing finding_id raised "UNIQUE constraint failed on findings_vec
    // primary key" (hit by scripts/repair-findings.ts on 2026-08-24; the
    // carrier only ever embeds brand-new rows, which masked it). Delete-then-
    // insert inside this same transaction is the upsert vec0 supports.
    db.prepare(`DELETE FROM findings_vec WHERE finding_id = CAST(? AS INTEGER)`).run(id);
    db.prepare(`INSERT INTO findings_vec (finding_id, embedding) VALUES (CAST(? AS INTEGER), ?)`).run(id, blob);
    db.prepare(`INSERT OR REPLACE INTO embedding_cache (finding_id, content_hash, embedding) VALUES (?, ?, ?)`).run(id, hash, blob);
  });
  writeBoth(vectorBlob, contentHash);
}

export function registerStoreTools(
  server: McpServer,
  db: Database.Database,
): void {
  const provenance = {
    source_pair: z.string().optional().describe("Which pair recorded this"),
    source_file: z.string().optional().describe("Original evidence reference, including a revision or heading when available"),
    supersedes: z.array(z.number().int().positive().safe()).nonempty().optional()
      .describe("IDs this sourced correction replaces. Include duplicate records of the old claim."),
  };

  async function storeFinding(finding: {
    title: string;
    content: string;
    type: string;
    importance: number;
    confidence: string;
    source_pair?: string;
    source_file?: string;
    supersedes?: number[];
    tags?: string[];
  }) {
    const { title, content, type, confidence, importance, source_pair, source_file, supersedes, tags } = finding;
    const tagsJson = tags ? JSON.stringify(tags) : null;

    if (supersedes && (!source_file?.trim() || !title.trim() || !content.trim())) {
      throw new Error("A correction needs a title, corrected claim, and source_file identifying its evidence.");
    }
    const insert = `INSERT INTO findings
      (title, content, type, confidence, importance, source_pair, source_file, tags)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
    const fields = [title, content, type, confidence, importance, source_pair ?? null, source_file ?? null, tagsJson];
    const predecessors = [...new Set(supersedes)];
    const id = db.transaction(() => {
      if (!supersedes) return Number(db.prepare(insert).run(...fields).lastInsertRowid);

      // The source and title identify this revision. Accept the identical write
      // again after a lost reply, but never repurpose an existing revision.
      db.prepare(insert + " ON CONFLICT(title, source_file) DO NOTHING").run(...fields);
      const replacement = db.prepare(`SELECT id FROM findings
        WHERE title = ? AND content = ? AND type = ? AND confidence = ? AND importance = ?
          AND source_pair IS ? AND source_file = ? AND tags IS ?
          AND COALESCE(superseded_by, 0) = 0`).get(...fields) as { id: number } | undefined;
      if (!replacement) {
        throw new Error("That title and source already identify a different or inactive revision. Cite the new revision or choose a distinct title.");
      }
      const link = db.prepare(`UPDATE findings SET superseded_by = ?, updated_at = datetime('now')
        WHERE id = ? AND COALESCE(superseded_by, 0) = 0`);
      const state = db.prepare("SELECT superseded_by FROM findings WHERE id = ?");
      for (const oldId of predecessors) {
        if (oldId === replacement.id) throw new Error("A correction cannot replace itself.");
        if (link.run(replacement.id, oldId).changes) continue;
        const old = state.get(oldId) as { superseded_by: number | null } | undefined;
        if (old?.superseded_by !== replacement.id) {
          throw new Error(`Finding ${oldId} is missing, archived, or superseded by another revision.`);
        }
      }
      return replacement.id;
    }).immediate();

    await storeEmbedding(db, id, `${title} ${content}`);
    if (isSyncActive()) await forceSync();

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            stored: true,
            id,
            ...(supersedes && { supersedes: predecessors }),
            type,
          }),
        },
      ],
    };
  }

  server.tool(
    "store_finding",
    "Store a finding, decision, gotcha, or fact in Team11's persistent memory.",
    {
      title: z.string().describe("Short title for the finding"),
      content: z.string().describe("Full content/description"),
      type: z.enum(["finding", "decision", "gotcha", "fact", "architecture"]).default("finding"),
      confidence: z.enum(["high", "medium", "low"]).optional().default("medium"),
      importance: z.number().min(0).max(1).optional().default(0.4),
      tags: z.array(z.string()).optional().describe("Tags for categorization"),
      ...provenance,
    },
    storeFinding,
  );

  server.tool(
    "store_decision",
    "Store an architectural or design decision with rationale.",
    {
      title: z.string().describe("Decision title"),
      content: z.string().regex(/\S/).describe("What was decided"),
      rationale: z.string().describe("Why this was decided"),
      decided_by: z.string().optional().default("Human"),
      tags: z.array(z.string()).optional(),
      ...provenance,
    },
    ({ content, rationale, decided_by, ...fields }) => storeFinding({
      ...fields, content: `${content}\n\nRationale: ${rationale}\nDecided by: ${decided_by}`,
      type: "decision", confidence: "high", importance: 0.8,
    }),
  );

  server.tool(
    "store_gotcha",
    "Store a gotcha or non-obvious pitfall for future agents to avoid.",
    {
      title: z.string().describe("Brief gotcha description"),
      content: z.string().regex(/\S/).describe("Full explanation with file paths and evidence"),
      evidence: z.string().optional().describe("How this was discovered"),
      tags: z.array(z.string()).optional(),
      ...provenance,
    },
    ({ content, evidence, ...fields }) => storeFinding({
      ...fields, content: evidence ? `${content}\n\nEvidence: ${evidence}` : content,
      type: "gotcha", confidence: "high", importance: 0.7,
    }),
  );
}

// Re-export for use by seed script
export { storeEmbedding };
