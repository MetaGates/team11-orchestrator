import type Database from "better-sqlite3";
import { parseSqliteUtc } from "./scoring.js";

/**
 * Confidence decay engine for Team11 Memory — v2 (2026-04-22).
 *
 * Upgrades over v1 flat 5%/week:
 * - 14-day grace period: recently-reinforced entries don't decay at all
 * - Explicit verification adds up to 20 percentage points of confidence and restarts the timer
 * - Contradiction-aware: the contradictions table flags conflicts; decay does NOT overwrite
 *
 * Still below 50% => flagged stale. Below 25% => archived (superseded_by = -1).
 */

const DECAY_RATE = 0.05; // 5% per week after grace period
const STALE_THRESHOLD = 0.5; // Flag at 50%
const ARCHIVE_THRESHOLD = 0.25; // Archive at 25%
const GRACE_PERIOD_DAYS = 14; // Time since creation or explicit confirmation
const REINFORCE_BUMP = 0.2; // Each reinforcement adds 20% (capped at 1.0)

export function findingStatus(successor: number | null): "current" | "archived" | "superseded" {
  if (successor === -1) return "archived";
  return successor ? "superseded" : "current";
}

export interface DecayResult {
  updated: number;
  flagged: number;
  archived: number;
  skipped_grace: number;
  flaggedEntries: Array<{ id: number; title: string; confidence: number }>;
  archivedEntries: Array<{ id: number; title: string; confidence: number }>;
}

/**
 * Calculate current confidence based on time since last reinforcement.
 *
 * - Within GRACE_PERIOD_DAYS of last_reinforced: no decay (returns null).
 * - After grace: exponential decay at DECAY_RATE per week measured from the
 *   grace-period boundary, computed from a STABLE base of 1.0 — NOT from the
 *   row's current (possibly already-decayed) confidence.
 *
 * Decaying from a stable base makes runDecay idempotent: for a fixed
 * last_reinforced, re-running yields the same target confidence
 * (1.0 * 0.95^weeksAfterGrace) instead of compounding the prior run's result
 * (the old `currentConfidence * 0.95^weeks` re-fed the persisted decayed score
 * back in while weeksAfterGrace was re-measured from the same fixed boundary,
 * so day-28-twice gave 0.95^2*... = 0.814 instead of the intended 0.9025).
 * Explicit reinforcement advances last_reinforced and resets the decay clock.
 *
 * `currentConfidence` is retained in the signature for call-site compatibility
 * but is intentionally NOT used in the decay math (see above).
 *
 * Returns null if the entry is in grace period (caller preserves existing confidence).
 */
export function calculateConfidence(
  lastReinforced: string,
  currentConfidence: number,
): number | null {
  void currentConfidence; // intentionally unused — decay is from a stable base
  const now = new Date();
  const reinforced = new Date(parseSqliteUtc(lastReinforced));
  const daysSince =
    (now.getTime() - reinforced.getTime()) / (1000 * 60 * 60 * 24);
  if (daysSince < GRACE_PERIOD_DAYS) {
    return null; // Grace — do not decay
  }
  const weeksAfterGrace = (daysSince - GRACE_PERIOD_DAYS) / 7;
  const decayed = 1.0 * Math.pow(1 - DECAY_RATE, weeksAfterGrace);
  return Math.max(0, decayed);
}

/**
 * Run confidence decay across all active findings.
 *
 * Respects the 14-day grace period — recently-reinforced entries are skipped.
 * Only decays entries that have been untouched for >= GRACE_PERIOD_DAYS.
 */
export function runDecay(db: Database.Database): DecayResult {
  const findings = db
    .prepare(
      `SELECT id, title, type, confidence_score, last_reinforced, created_at, superseded_by
       FROM findings
       WHERE superseded_by IS NULL OR superseded_by = 0`,
    )
    .all() as any[];

  let updated = 0;
  let flagged = 0;
  let archived = 0;
  let skipped_grace = 0;
  const flaggedEntries: DecayResult["flaggedEntries"] = [];
  const archivedEntries: DecayResult["archivedEntries"] = [];

  const updateStmt = db.prepare(
    `UPDATE findings SET confidence_score = ?,
       superseded_by = CASE WHEN ? THEN -1 ELSE superseded_by END
       WHERE id = ? AND COALESCE(superseded_by, 0) = 0 AND last_reinforced IS ?`,
  );

  for (const f of findings) {
    const currentConfidence = f.confidence_score ?? 1.0;
    const newConfidence = calculateConfidence(
      f.last_reinforced || f.created_at,
      currentConfidence,
    );
    if (newConfidence === null) {
      skipped_grace++;
      continue; // Still in grace period — don't touch
    }
    // Only act when the score actually moved this run. A row whose computed
    // confidence is unchanged (delta <= 0.01) is in steady-state: it was
    // written AND classified on the earlier run that crossed the threshold, so
    // re-flagging it here would double-count the same untouched row every run.
    // (Archived rows can't reach this point — the SELECT above already excludes
    // superseded_by = -1, which is why the old `superseded_by !== -1` guard was
    // dead and has been removed.)
    const changed = Math.abs(newConfidence - currentConfidence) > 0.01;
    if (!changed) {
      continue;
    }
    // An explicit correction or verification by another process can win after the SELECT.
    if (!updateStmt.run(newConfidence, Number(newConfidence < ARCHIVE_THRESHOLD), f.id, f.last_reinforced).changes) continue;
    updated++;
    if (newConfidence < ARCHIVE_THRESHOLD) {
      archived++;
      archivedEntries.push({
        id: f.id,
        title: f.title,
        confidence: newConfidence,
      });
    } else if (newConfidence < STALE_THRESHOLD) {
      flagged++;
      flaggedEntries.push({
        id: f.id,
        title: f.title,
        confidence: newConfidence,
      });
    }
  }

  return { updated, flagged, archived, skipped_grace, flaggedEntries, archivedEntries };
}

/**
 * Reinforce a finding.
 *
 * Adds REINFORCE_BUMP (20%) to current confidence, capped at 1.0.
 * Resets last_reinforced to now — entry re-enters grace period.
 *
 * Called when an agent explicitly re-confirms a fact.
 */
export function reinforce(db: Database.Database, findingId: number): void {
  db.prepare(
    `UPDATE findings SET
       confidence_score = MIN(1.0, COALESCE(confidence_score, 1.0) + ?),
       last_reinforced = datetime('now'),
       updated_at = datetime('now')
     WHERE id = ?`,
  ).run(REINFORCE_BUMP, findingId);
}

/**
 * Keep access analytics independent of the evidence and confidence timestamps.
 */
export function touchOnRead(db: Database.Database, findingId: number): void {
  touchManyOnRead(db, [findingId]);
}

/**
 * Bulk touch — same as touchOnRead but for a list of ids in one transaction.
 * Tools returning multiple entries should use this.
 */
export function touchManyOnRead(
  db: Database.Database,
  findingIds: number[],
): void {
  if (findingIds.length === 0) return;
  const stmt = db.prepare(`UPDATE findings SET
       accessed_at = datetime('now'),
       access_count = COALESCE(access_count, 0) + 1
     WHERE id = ?`);
  const txn = db.transaction((ids: number[]) => {
    for (const id of ids) stmt.run(id);
  });
  txn(findingIds);
}

/**
 * Restore an archived finding (un-archive).
 * Resets confidence to 1.0 and clears the archive marker.
 */
export function restore(db: Database.Database, findingId: number): boolean {
  return db.prepare(
    `UPDATE findings SET
       superseded_by = NULL,
       confidence_score = 1.0,
       last_reinforced = datetime('now'),
       updated_at = datetime('now')
     WHERE id = ? AND superseded_by = -1`,
  ).run(findingId).changes > 0;
}

/**
 * Garbage-collect stale file summaries.
 * Deletes entries not generated or accessed in the last 7 days.
 */
export function gcSummaries(db: Database.Database): { deleted: number } {
  const result = db.prepare(`
    DELETE FROM file_summaries
    WHERE generated_at < datetime('now', '-7 days')
      AND accessed_at < datetime('now', '-7 days')
  `).run();
  return { deleted: result.changes };
}
