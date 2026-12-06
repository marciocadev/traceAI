import { z } from "zod";
import type { ChangeContent, ExportedGraph } from "../schema.js";
import { render } from "../render.js";
import { TraceError, type TraceRepo } from "../store/repo.js";

/**
 * Request/response protocol used by the desktop UI (via `bridge.js`, JSON on stdin/stdout).
 * It is the human side of the approval gate, so every mutation reuses `TraceRepo` unchanged.
 */
const Ids = z.array(z.string().min(1)).min(1).optional();

export const BridgeRequest = z.discriminatedUnion("op", [
  z.object({ op: z.literal("export") }),
  z.object({
    op: z.literal("approve"),
    args: z.object({
      proposalId: z.string().min(1),
      nodeIds: Ids,
      /** Criteria the user unticked, per new node (0-based). */
      dropCriteria: z.record(z.string(), z.array(z.number().int().min(0))).optional(),
    }),
  }),
  z.object({ op: z.literal("reject"), args: z.object({ proposalId: z.string().min(1), nodeIds: Ids }) }),
  z.object({
    op: z.literal("criterion"),
    args: z.object({ nodeId: z.string().min(1), index: z.number().int().min(0), met: z.boolean() }),
  }),
  z.object({
    op: z.literal("review"),
    args: z.object({ changeIds: z.array(z.string().min(1)).min(1).max(500), reviewed: z.boolean() }),
  }),
  z.object({ op: z.literal("review_node"), args: z.object({ nodeId: z.string().min(1) }) }),
  z.object({
    op: z.literal("permission"),
    args: z.object({ id: z.number().int().min(1), allow: z.boolean(), message: z.string().max(2000).optional() }),
  }),
  z.object({ op: z.literal("link"), args: z.object({ nodeId: z.string().min(1), dependsOn: z.string().min(1) }) }),
  z.object({
    op: z.literal("assign_change"),
    args: z.object({ changeId: z.string().min(1), nodeId: z.string().min(1), rationale: z.string().max(1000).optional() }),
  }),
]);
export type BridgeRequest = z.infer<typeof BridgeRequest>;

export type BridgeResponse =
  | { ok: true; data: ExportedGraph }
  | { ok: false; error: { code: string; message: string } };

export function runBridge(repo: TraceRepo, raw: unknown): BridgeResponse {
  const parsed = BridgeRequest.safeParse(raw);
  if (!parsed.success) return { ok: false, error: { code: "invalid_input", message: parsed.error.message } };
  const req = parsed.data;
  try {
    switch (req.op) {
      case "export":
        break;
      case "approve":
        repo.approveProposal(req.args.proposalId, { nodeIds: req.args.nodeIds, dropCriteria: req.args.dropCriteria });
        break;
      case "reject":
        repo.rejectProposal(req.args.proposalId, { nodeIds: req.args.nodeIds });
        break;
      case "criterion":
        repo.setCriterion(req.args.nodeId, req.args.index, req.args.met);
        break;
      case "review":
        repo.setReviewed(req.args.changeIds, req.args.reviewed);
        break;
      case "review_node":
        repo.reviewNode(req.args.nodeId);
        break;
      case "permission":
        repo.decidePermission(req.args.id, req.args.allow, req.args.message);
        break;
      case "link":
        repo.linkDependency(req.args.nodeId, req.args.dependsOn);
        break;
      case "assign_change":
        repo.annotateChange(req.args.changeId, req.args.nodeId, req.args.rationale ?? "Assigned manually by the user");
        break;
    }
    return { ok: true, data: repo.exportGraph() };
  } catch (e) {
    if (e instanceof TraceError) return { ok: false, error: { code: e.code, message: e.message } };
    return { ok: false, error: { code: "internal", message: e instanceof Error ? e.message : String(e) } };
  }
}

/** Read-only side channel: the graph rendered as a document (Markdown or self-contained HTML). */
export const ReportRequest = z.object({
  op: z.literal("report"),
  args: z.object({ format: z.enum(["md", "html"]), omitContent: z.boolean().default(false) }),
});

export type ReportResponse = { ok: true; text: string } | { ok: false; error: { code: string; message: string } };

export function runBridgeReport(repo: TraceRepo, raw: unknown): ReportResponse {
  const parsed = ReportRequest.safeParse(raw);
  if (!parsed.success) return { ok: false, error: { code: "invalid_input", message: parsed.error.message } };
  try {
    return { ok: true, text: render(repo.exportGraph(), parsed.data.args.format, { omitContent: parsed.data.args.omitContent }) };
  } catch (e) {
    return { ok: false, error: { code: "internal", message: e instanceof Error ? e.message : String(e) } };
  }
}

export const isReportRequest = (raw: unknown): boolean =>
  typeof raw === "object" && raw !== null && (raw as { op?: unknown }).op === "report";

/** Read-only side channel: full before/after text of changes, kept out of `export` because it is heavy. */
export const ContentRequest = z.object({
  op: z.literal("change_content"),
  args: z.object({ changeIds: z.array(z.string().min(1)).min(1).max(500) }),
});

export type ContentResponse =
  | { ok: true; contents: Record<string, ChangeContent> }
  | { ok: false; error: { code: string; message: string } };

export function runBridgeContent(repo: TraceRepo, raw: unknown): ContentResponse {
  const parsed = ContentRequest.safeParse(raw);
  if (!parsed.success) return { ok: false, error: { code: "invalid_input", message: parsed.error.message } };
  try {
    return { ok: true, contents: repo.getChangeContents(parsed.data.args.changeIds) };
  } catch (e) {
    return { ok: false, error: { code: "internal", message: e instanceof Error ? e.message : String(e) } };
  }
}

export const isContentRequest = (raw: unknown): boolean =>
  typeof raw === "object" && raw !== null && (raw as { op?: unknown }).op === "change_content";
