import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { addTrailer, commitsSince, linkHead } from "../commits.js";
import { buildReport } from "../report.js";
import { render, type RenderFormat } from "../render.js";
import { NodeStatus } from "../schema.js";
import { TraceError, type TraceRepo } from "../store/repo.js";

export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** True when a human is at a terminal. Approving/rejecting requires it. */
  isTTY: boolean;
  /** The project root (for git commands). Defaults to the current directory. */
  projectDir?: string;
}

const HELP = `trace - requirement graph for AI-generated code

Usage: trace [--project <dir>] [--json] <command>

  init [--agents] [--git-hook]       Wire a project: hooks, MCP server, CLAUDE.md rules, .gitignore
                                     --agents: also AGENTS.md and the MCP server for Codex, Gemini CLI
                                     and Grok Build, plus Grok Build's hooks (gated); Codex and Gemini
                                     run in audit mode (edits recorded and flagged, not blocked)

  proposals [--all]                  List proposals awaiting approval (--all: every proposal)
  show <PRn>                         Prompt, nodes and amendments of a proposal
  approve <PRn> [--nodes R1,R2] [--drop-criteria R1:2,3]
                                     Approve a proposal, or only some nodes; the 1-based criteria
                                     listed are removed from the node           (human, TTY only)
  reject  <PRn> [--nodes R1,R2]      Reject a proposal, or only some nodes       (human, TTY only)
  nodes [--status <s>[,<s>]]         List requirement nodes
  changes [--node Rn] [--unattributed] [--patch]
                                     List captured code changes
  review <Cn[,Cn...]> [--undo]       Mark changes as reviewed (or --undo)        (human, TTY only)
  review --node <Rn>                 Mark every change of a node as reviewed     (human, TTY only)
  report [--since <ref>]             Markdown for a PR: requirements, their diffs, what was off the plan
  trailer <msgfile> [source]         (git hook) add a Trace-Node trailer for the staged files
  link-commit                        (git hook) record which commit carried each change
  accept <Rn> <i[,i...]> [--undo]    Mark acceptance criteria (1-based) as met   (human, TTY only)
  errors [--clear]                   Hook failures on record (--clear forgets them) (--clear: human, TTY only)
  sessions                           Sessions and the node each one is working on
  export [--format json|md|html] [--no-content] [--out <file>]
                                     The graph as JSON (default), Markdown with a mermaid diagram, or one
                                     self-contained HTML file. --no-content leaves out diffs and prompts.
`;

class UsageError extends Error {}

const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

export function runCommand(argv: string[], repo: TraceRepo, io: CliIo): number {
  try {
    return dispatch(argv, repo, io);
  } catch (e) {
    if (e instanceof TraceError) {
      io.err(`error (${e.code}): ${e.message}\n`);
      return 1;
    }
    if (e instanceof UsageError || (e instanceof TypeError && "code" in e)) {
      io.err(`${(e as Error).message}\n\n${HELP}`);
      return 2;
    }
    throw e;
  }
}

function dispatch(argv: string[], repo: TraceRepo, io: CliIo): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      all: { type: "boolean" },
      nodes: { type: "string" },
      "drop-criteria": { type: "string", multiple: true },
      node: { type: "string" },
      status: { type: "string" },
      unattributed: { type: "boolean" },
      patch: { type: "boolean" },
      out: { type: "string" },
      undo: { type: "boolean" },
      clear: { type: "boolean" },
      since: { type: "string" },
      format: { type: "string" },
      "no-content": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  const emit = (data: unknown, human: () => string) => io.out(values.json ? JSON.stringify(data, null, 2) + "\n" : human());
  const needId = (): string => {
    if (!rest[0]) throw new UsageError(`'${cmd}' needs a proposal id (e.g. PR1)`);
    return rest[0];
  };
  const nodeIds = values.nodes ? values.nodes.split(",").map((s) => s.trim()).filter(Boolean) : undefined;

  if (!cmd || values.help || cmd === "help") {
    io.out(HELP);
    return 0;
  }

  switch (cmd) {
    case "proposals": {
      const list = repo.listProposals(values.all ? undefined : "pending");
      emit(list, () =>
        list.length
          ? list
              .map((p) => {
                const d = repo.getProposalDetail(p.id);
                const txt = d.prompt.text.replace(/\s+/g, " ").slice(0, 70);
                return `${pad(p.id, 5)} ${pad(p.status, 9)} ${d.new_nodes.length} node(s), ${d.revisions.length} amendment(s)  "${txt}"`;
              })
              .join("\n") + "\n"
          : "No pending proposals.\n",
      );
      return 0;
    }

    case "show": {
      const d = repo.getProposalDetail(needId());
      emit(d, () => {
        const L: string[] = [];
        L.push(`${d.proposal.id} [${d.proposal.status}]  prompt ${d.prompt.id}  session ${d.prompt.session_id}`);
        L.push(`> ${d.prompt.text.replace(/\n/g, "\n> ")}`, "");
        if (d.new_nodes.length) L.push("New nodes:");
        for (const n of d.new_nodes) {
          L.push(`  ${n.id} [${n.status}] (${n.kind}) ${n.title}${n.depends_on.length ? `  <- ${n.depends_on.join(", ")}` : ""}`);
          if (n.description) L.push(`      ${n.description}`);
          if (n.scope.length) L.push(`      scope: ${n.scope.join(", ")}`);
          n.acceptance.forEach((a, i) => L.push(`      [${a.met ? "x" : " "}] ${i + 1}. ${a.text}`));
        }
        if (d.revisions.length) L.push("", "Amendments:");
        for (const r of d.revisions) {
          const cur = r.current;
          if (r.action === "drop") {
            L.push(`  ${r.node_id} [${r.state}] DROP "${cur?.title}"${r.superseded_by ? ` (superseded by ${r.superseded_by})` : ""}${r.reason ? ` - ${r.reason}` : ""}`);
          } else {
            L.push(`  ${r.node_id} [${r.state}] UPDATE "${cur?.title}"`);
            if (r.title !== null) L.push(`      title: ${cur?.title} -> ${r.title}`);
            if (r.description !== null) L.push(`      description: ${cur?.description || "(empty)"} -> ${r.description}`);
            if (r.acceptance) L.push(`      acceptance: ${JSON.stringify(r.acceptance)} (met state is kept for unchanged criteria)`);
            if (r.depends_on) L.push(`      depends_on: [${cur?.depends_on.join(", ")}] -> [${r.depends_on.join(", ")}]`);
            if (r.scope) L.push(`      scope: [${cur?.scope.join(", ")}] -> [${r.scope.join(", ")}]`);
          }
        }
        return L.join("\n") + "\n";
      });
      return 0;
    }

    case "approve":
    case "reject": {
      const id = needId();
      if (!io.isTTY) {
        io.err(
          `Refusing to ${cmd} without a terminal. Approval is the human gate: run this yourself in a separate ` +
            `terminal (or use the UI), not from the AI's shell.\n`,
        );
        return 3;
      }
      if (cmd === "approve") {
        const dropCriteria: Record<string, number[]> = {};
        for (const spec of values["drop-criteria"] ?? []) {
          const m = /^(R\d+):(\d+(?:,\d+)*)$/.exec(spec);
          if (!m) throw new UsageError(`--drop-criteria wants Rn:i[,i...] (1-based), got '${spec}'`);
          dropCriteria[m[1]!] = [...(dropCriteria[m[1]!] ?? []), ...m[2]!.split(",").map((n) => Number(n) - 1)];
        }
        repo.approveProposal(id, { nodeIds, dropCriteria });
      }
      else repo.rejectProposal(id, { nodeIds });
      const d = repo.getProposalDetail(id);
      emit(d, () =>
        `${id} is now ${d.proposal.status}.\n` +
        d.new_nodes.map((n) => `  ${n.id} ${n.status}  ${n.title}`).join("\n") +
        (d.new_nodes.length ? "\n" : ""),
      );
      return 0;
    }

    case "review": {
      if (!io.isTTY) {
        io.err(
          `Refusing to review without a terminal. Marking a diff as reviewed is your call, not the AI's: ` +
            `run it yourself in a separate terminal (or use the UI).\n`,
        );
        return 3;
      }
      let result: { updated: number };
      if (values.node) {
        result = repo.reviewNode(values.node);
      } else {
        const ids = rest.flatMap((a) => a.split(",")).map((s) => s.trim()).filter(Boolean);
        if (ids.length === 0) throw new UsageError("'review' needs change ids (e.g. C1,C2) or --node <Rn>");
        result = repo.setReviewed(ids, !values.undo);
      }
      io.out(`${result.updated} change(s) ${values.undo ? "marked as not reviewed" : "marked as reviewed"}.\n`);
      return 0;
    }

    case "nodes": {
      const status = values.status
        ? values.status.split(",").map((s) => {
            const r = NodeStatus.safeParse(s.trim());
            if (!r.success) throw new UsageError(`unknown status '${s.trim()}' (one of: ${NodeStatus.options.join(", ")})`);
            return r.data;
          })
        : undefined;
      const list = repo.listNodes(status ? { status } : {});
      emit(list, () =>
        list.length
          ? list
              .map((n) => `${pad(n.id, 5)} ${pad(n.status, 12)} ${pad(n.kind, 10)} ${n.title}${n.acceptance.length ? `  (${n.acceptance.filter((c) => c.met).length}/${n.acceptance.length} criteria)` : ""}${n.depends_on.length ? `  <- ${n.depends_on.join(", ")}` : ""}`)
              .join("\n") + "\n"
          : "No nodes.\n",
      );
      return 0;
    }

    case "changes": {
      const list = repo.listChanges({ nodeId: values.node, unattributed: values.unattributed });
      emit(list, () =>
        list.length
          ? list
              .map(
                (c) =>
                  `${pad(c.id, 5)} ${pad(c.node_id ?? "-", 5)} ${pad(c.attribution, 12)} ${pad(c.tool, 9)} ${c.file}  [${c.session_id}]${c.out_of_scope ? "  ⚠ out of scope" : ""}${c.reviewed_at ? "  ✓ reviewed" : ""}` +
                  (values.patch ? `\n${c.patch}` : ""),
              )
              .join("\n") + "\n"
          : "No changes.\n",
      );
      // Ignored files must not vanish silently: say how many, and where to change it.
      const ignored = values.node || values.json ? [] : [...new Set(repo.listIgnored().map((i) => i.file))];
      if (ignored.length) {
        io.out(`(${ignored.length} file(s) ignored by the config: ${ignored.join(", ")}. See "ignore" in .trace/config.json)\n`);
      }
      return 0;
    }

    case "report": {
      const dir = io.projectDir ?? process.cwd();
      let commits: Set<string> | undefined;
      if (values.since) {
        const list = commitsSince(dir, values.since);
        if (list === null) throw new UsageError(`'${values.since}' is not a git revision in this project`);
        commits = new Set(list);
      }
      io.out(buildReport(repo.exportGraph(), { commits, since: values.since }) + "\n");
      return 0;
    }

    case "trailer": {
      if (!rest[0]) throw new UsageError("'trailer' needs the commit message file");
      if (rest[1] !== "merge") addTrailer(repo, io.projectDir ?? process.cwd(), rest[0]);
      return 0;
    }

    case "link-commit": {
      const { sha, linked } = linkHead(repo, io.projectDir ?? process.cwd());
      io.out(sha ? `${linked} change(s) linked to ${sha.slice(0, 7)}.\n` : "No commit to link.\n");
      return 0;
    }

    case "accept": {
      if (!io.isTTY) {
        io.err("Refusing to mark criteria without a terminal. Whether a criterion is met is your call, not the AI's: run it yourself (or use the app).\n");
        return 3;
      }
      const nodeId = rest[0];
      const nums = (rest[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!nodeId || nums.length === 0) throw new UsageError("'accept' needs a node and criterion numbers (e.g. accept R1 1,2)");
      const idx = nums.map((s) => {
        const n = Number(s);
        if (!Number.isInteger(n) || n < 1) throw new UsageError(`'${s}' is not a criterion number (1, 2, ...)`);
        return n - 1;
      });
      let node = repo.setCriterion(nodeId, idx[0]!, !values.undo);
      for (const i of idx.slice(1)) node = repo.setCriterion(nodeId, i, !values.undo);
      io.out(node.acceptance.map((a, i) => `[${a.met ? "x" : " "}] ${i + 1}. ${a.text}`).join("\n") + "\n");
      return 0;
    }

    case "errors": {
      if (values.clear) {
        if (!io.isTTY) {
          io.err("Refusing to clear hook errors without a terminal. That is your call, not the AI's: run it yourself.\n");
          return 3;
        }
        io.out(`${repo.clearHookErrors()} hook error(s) cleared.\n`);
        return 0;
      }
      const list = repo.listHookErrors();
      emit(list, () =>
        list.length
          ? list.map((e) => `${pad(String(e.id), 4)} ${e.ts}  ${pad(e.event, 14)} ${pad(e.session_id ?? "-", 38)} ${e.message.split("\n")[0]}`).join("\n") + "\n"
          : "No hook failures on record.\n",
      );
      return 0;
    }

    case "sessions": {
      const list = repo.listSessions();
      emit(list, () =>
        list.length
          ? list
              .map((s) => `${pad(s.id, 38)} ${pad(s.ended_at ? "ended" : "open", 6)} active: ${pad(s.active_node ?? "-", 5)} last seen ${s.last_seen_at}`)
              .join("\n") + "\n"
          : "No sessions.\n",
      );
      return 0;
    }

    case "export": {
      const format = values.format ?? "json";
      if (!["json", "md", "html"].includes(format)) throw new UsageError(`--format must be json, md or html (got '${format}')`);
      const graph = repo.exportGraph();
      const text = format === "json" ? JSON.stringify(graph, null, 2) + "\n" : render(graph, format as RenderFormat, { omitContent: values["no-content"] }) + (format === "md" ? "\n" : "");
      if (values.out) {
        writeFileSync(values.out, text);
        io.err(`wrote ${values.out}\n`);
      } else io.out(text);
      return 0;
    }

    default:
      throw new UsageError(`unknown command '${cmd}'`);
  }
}
