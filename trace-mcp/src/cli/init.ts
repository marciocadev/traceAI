import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const CLAUDE_MD_BEGIN = "<!-- trace:begin -->";
export const CLAUDE_MD_END = "<!-- trace:end -->";

export const CLAUDE_MD_BLOCK = `${CLAUDE_MD_BEGIN}
## Rastreabilidade de requisitos (trace)

Este projeto liga cada alteração de código ao requisito que a justifica. Regras:

1. **Antes de editar qualquer arquivo**, decomponha o pedido do usuário chamando \`mcp__trace__graph_create\`
   (passe o prompt literal em \`prompt_text\`; um nó por requisito, com \`depends_on\` e \`scope\`). Se o pedido
   muda algo já combinado, use \`graph_amend\`.
   O \`scope\` lista, em globs, os arquivos que o nó pode tocar (ex.: \`["src/auth/**", "test/auth/**"]\`). Editar
   fora dele é sinalizado ao usuário (ou bloqueado). Se precisar de outro arquivo, ative o nó certo ou proponha
   ampliar o escopo com \`graph_amend\` e espere a aprovação.
2. O resultado é uma **proposta pendente**. Pare, diga ao usuário qual proposta aguarda aprovação e **não edite
   nada**. Só o usuário aprova (\`trace approve PRn\` num terminal dele). Você não pode nem deve tentar aprovar.
3. Com o nó aprovado, chame \`node_activate\` (com o \`session_id\` informado no início da sessão) antes de cada
   grupo de edições. Edit/Write são bloqueados sem um nó ativo.
4. Se o trabalho exigir algo fora do grafo, proponha um nó \`kind: "implicit"\` via \`graph_amend\` **antes** de editar.
5. Ao terminar um nó, chame \`node_set_status\` com \`done\`. Se uma alteração ficou sem nó, use \`change_annotate\`.
6. Não use o shell para tocar em \`.trace/\` nem para aprovar/rejeitar propostas.
${CLAUDE_MD_END}
`;

type Json = Record<string, unknown>;

interface HookSpec {
  event: string;
  matcher?: string;
  arg: string;
  timeout: number;
}

const HOOKS: HookSpec[] = [
  { event: "SessionStart", arg: "session-start", timeout: 30 },
  { event: "PreToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash", arg: "pre-tool-use", timeout: 30 },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit", arg: "post-tool-use", timeout: 30 },
  { event: "Stop", arg: "stop", timeout: 60 },
  { event: "SessionEnd", arg: "session-end", timeout: 10 },
];

const isOurs = (h: unknown): boolean =>
  typeof h === "object" && h !== null && String((h as Json)["command"] ?? "").includes("hooks/main.js");

function readJson(path: string): Json {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8").trim();
  return text ? (JSON.parse(text) as Json) : {};
}

/** Merges the trace hooks into an existing settings object, replacing earlier trace entries only. */
export function mergeSettings(settings: Json, distDir: string): Json {
  const hooks = { ...((settings["hooks"] as Json | undefined) ?? {}) };
  for (const spec of HOOKS) {
    const groups = (((hooks[spec.event] as Json[] | undefined) ?? []) as Json[])
      .map((g) => ({ ...g, hooks: ((g["hooks"] as unknown[]) ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => (g["hooks"] as unknown[]).length > 0);
    groups.push({
      ...(spec.matcher ? { matcher: spec.matcher } : {}),
      hooks: [{ type: "command", command: `node "${join(distDir, "hooks", "main.js")}" ${spec.arg}`, timeout: spec.timeout }],
    });
    hooks[spec.event] = groups;
  }
  return { ...settings, hooks };
}

export function mergeMcp(mcp: Json, distDir: string): Json {
  const servers = { ...((mcp["mcpServers"] as Json | undefined) ?? {}) };
  servers["trace"] = { command: "node", args: [join(distDir, "index.js")] };
  return { ...mcp, mcpServers: servers };
}

export function mergeClaudeMd(existing: string): string {
  const b = existing.indexOf(CLAUDE_MD_BEGIN);
  const e = existing.indexOf(CLAUDE_MD_END);
  if (b >= 0 && e > b) return existing.slice(0, b) + CLAUDE_MD_BLOCK.trimEnd() + existing.slice(e + CLAUDE_MD_END.length);
  return existing ? existing.replace(/\n*$/, "\n\n") + CLAUDE_MD_BLOCK : CLAUDE_MD_BLOCK;
}

export function mergeGitignore(existing: string): string {
  if (existing.split("\n").some((l) => l.trim() === ".trace/" || l.trim() === ".trace")) return existing;
  return existing.replace(/\n*$/, existing ? "\n" : "") + ".trace/\n";
}

export interface InitResult {
  written: string[];
}

/** Idempotently wires the project: hooks, MCP server, CLAUDE.md rules and .gitignore. */
export function runInit(projectDir: string, distDir: string): InitResult {
  const files: [string, (old: string) => string][] = [
    [join(projectDir, ".claude", "settings.json"), (old) => JSON.stringify(mergeSettings(old ? (JSON.parse(old) as Json) : {}, distDir), null, 2) + "\n"],
    [join(projectDir, ".mcp.json"), (old) => JSON.stringify(mergeMcp(old ? (JSON.parse(old) as Json) : {}, distDir), null, 2) + "\n"],
    [join(projectDir, "CLAUDE.md"), mergeClaudeMd],
    [join(projectDir, ".gitignore"), mergeGitignore],
  ];
  const written: string[] = [];
  for (const [path, merge] of files) {
    const old = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (path.endsWith(".json") && old.trim()) readJson(path); // fail early with a clear error on invalid JSON
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, merge(old));
    written.push(path);
  }
  return { written };
}
