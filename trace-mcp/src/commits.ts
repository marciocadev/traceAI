import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { TraceRepo } from "./store/repo.js";

function git(projectDir: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", projectDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null; // not a repo, git missing, no HEAD yet...
  }
}

const nul = (s: string | null): string[] => (s ?? "").split("\0").filter(Boolean);

export const stagedFiles = (dir: string): string[] => nul(git(dir, ["diff", "--cached", "--name-only", "-z", "--no-renames"]));
export const committedFiles = (dir: string, sha: string): string[] =>
  nul(git(dir, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", "--no-renames", sha]));
export const headSha = (dir: string): string | null => git(dir, ["rev-parse", "HEAD"])?.trim() || null;
/** Commits in `ref..HEAD`, or null when `ref` is not a valid revision. */
export const commitsSince = (dir: string, ref: string): string[] | null => {
  const out = git(dir, ["rev-list", `${ref}..HEAD`]);
  return out === null ? null : out.split("\n").filter(Boolean);
};

export const TRAILER = "Trace-Node";

/**
 * prepare-commit-msg: appends `Trace-Node: R2, R3` for the nodes behind the STAGED files, so a partial commit
 * only names what it actually contains. Never throws and never blocks the commit.
 */
export function addTrailer(repo: TraceRepo, projectDir: string, msgFile: string): string[] {
  try {
    const nodes = repo.pendingNodesForFiles(stagedFiles(projectDir));
    if (nodes.length === 0) return [];
    if (new RegExp(`^${TRAILER}:`, "m").test(readFileSync(msgFile, "utf8"))) return nodes; // amend / template already has it
    const value = nodes.join(", ");
    try {
      execFileSync("git", ["-C", projectDir, "interpret-trailers", "--in-place", "--trailer", `${TRAILER}: ${value}`, msgFile], { stdio: "ignore" });
    } catch {
      writeFileSync(msgFile, readFileSync(msgFile, "utf8").replace(/\n*$/, "\n\n") + `${TRAILER}: ${value}\n`);
    }
    return nodes;
  } catch {
    return [];
  }
}

/** post-commit: records which commit carried the changes of the files it contains. */
export function linkHead(repo: TraceRepo, projectDir: string): { sha: string | null; linked: number } {
  const sha = headSha(projectDir);
  if (!sha) return { sha: null, linked: 0 };
  return { sha, linked: repo.linkCommit(sha, committedFiles(projectDir, sha)) };
}

const BEGIN = "# trace:begin";
const END = "# trace:end";

const block = (distDir: string, command: string): string =>
  `${BEGIN}\nnode "${join(distDir, "cli", "main.js")}" --project "$(git rev-parse --show-toplevel)" ${command} >/dev/null 2>&1 || true\n${END}\n`;

/**
 * Installs prepare-commit-msg and post-commit. An existing hook is kept: our block is appended once,
 * between markers, and every call is wrapped in `|| true` so tracing can never block a commit.
 */
export function installGitHooks(projectDir: string, distDir: string): string[] | null {
  const hooksPath = git(projectDir, ["rev-parse", "--git-path", "hooks"])?.trim();
  if (!hooksPath) return null;
  const dir = isAbsolute(hooksPath) ? hooksPath : resolve(projectDir, hooksPath);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const [name, command] of [
    ["prepare-commit-msg", 'trailer "$1" "$2"'],
    ["post-commit", "link-commit"],
  ] as const) {
    const file = join(dir, name);
    const old = existsSync(file) ? readFileSync(file, "utf8") : "#!/bin/sh\n";
    const ours = block(distDir, command);
    const next = old.includes(BEGIN) ? old.replace(new RegExp(`${BEGIN}[\\s\\S]*?${END}\\n?`), ours) : old.replace(/\n*$/, "\n") + ours;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, next);
    chmodSync(file, 0o755);
    written.push(file);
  }
  return written;
}
