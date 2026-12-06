import type { TraceRepo } from "../store/repo.js";

export interface WaitDeps {
  /** Blocks for `ms`. Replaced in tests. */
  sleep: (ms: number) => void;
  now: () => number;
}

export const realDeps: WaitDeps = {
  sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  now: () => Date.now(),
};

/** Longest a Stop hook may wait; the hook's own timeout (see init.ts) must stay above it. */
export const MAX_WAIT_SECONDS = 840;
const POLL_MS = 1000;

/**
 * The AI stopped to wait for the user's approval. Rather than leave the session idle until the user types
 * "continue", keep the Stop hook open until one of this session's proposals is decided, then tell the AI what
 * to do next (a Stop hook that answers `block` makes Claude carry on, with `reason` as its instruction).
 * Returns that instruction, or null if nothing was pending or the wait ran out.
 */
export function waitForDecision(repo: TraceRepo, sessionId: string, seconds: number, deps: WaitDeps = realDeps): string | null {
  // Decided while the AI was still writing its last message (or while nobody waited): tell it now.
  const already = announce(repo, sessionId);
  if (already) return already;
  const pending = repo.pendingProposalsOf(sessionId);
  if (pending.length === 0 || seconds <= 0) return null;
  const deadline = deps.now() + Math.min(seconds, MAX_WAIT_SECONDS) * 1000;
  for (;;) {
    deps.sleep(POLL_MS);
    const next = announce(repo, sessionId);
    if (next) return next;
    if (deps.now() >= deadline) return null;
  }
}

/** The instruction for decisions the AI has not heard of, marked as told; null when there are none. */
export function announce(repo: TraceRepo, sessionId: string): string | null {
  const decided = repo.unannouncedDecisions(sessionId);
  if (decided.length === 0) return null;
  const msg = instruction(repo, sessionId, decided, repo.pendingProposalsOf(sessionId).length);
  repo.markAnnounced(sessionId, decided.map((d) => d.id));
  return msg;
}

function instruction(
  repo: TraceRepo,
  sessionId: string,
  decided: { id: string; status: string }[],
  stillPending: number,
): string {
  const parts: string[] = ["The user has decided on your proposal(s)."];
  const approved = decided.filter((d) => d.status === "approved");
  const rejected = decided.filter((d) => d.status === "rejected");
  for (const p of approved) {
    const nodes = repo.listNodes({ status: ["approved"] }).filter((n) => n.proposal_id === p.id);
    parts.push(
      `Approved ${p.id}: ` +
        (nodes.length ? nodes.map((n) => `${n.id} "${n.title}"${n.scope.length ? ` (scope ${n.scope.join(", ")})` : ""}${n.acceptance.length ? ` [criteria the user kept: ${n.acceptance.map((a) => a.text).join(" | ")}]` : ""}`).join("; ") : "no new nodes (its amendments were applied)") +
        ".",
    );
  }
  for (const p of rejected) parts.push(`Rejected ${p.id}: do not implement it. Ask the user what to change.`);
  if (approved.length) {
    parts.push(
      `Continue now, without waiting for another message: call node_activate with session_id="${sessionId}" for the first approved node ` +
        "(respecting depends_on), implement it, " +
        (repo.criteriaVerifier === "ai"
          ? "then check each of its acceptance criteria yourself (run the tests or commands that prove it) and record each with criterion_verify and the evidence, fixing the code when one fails, "
          : "") +
        "call node_set_status done when it is finished, and go on to the next.",
    );
  }
  if (stillPending > 0) parts.push(`${stillPending} other proposal(s) still await approval; do not touch what they cover.`);
  return parts.join(" ");
}
