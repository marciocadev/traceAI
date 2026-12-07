import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ContentSide, ContentSkipped } from "../schema.js";

export const MAX_DIFF_BYTES = 2 * 1024 * 1024;

export const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
export const isBinary = (b: Buffer): boolean => b.subarray(0, 8000).includes(0);

export interface Snapshot {
  existed: boolean;
  /** utf8 text, or null when the file was absent, binary, too large or sensitive. */
  text: string | null;
  hash: string | null;
  skipped: ContentSkipped | null;
}

/**
 * Files whose content is never stored (neither as text nor inside patches): credentials and key
 * material. Their changes are still recorded, with hashes only. Example/template files are allowed.
 */
const SENSITIVE = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|asc|gpg)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|netrc|pgpass)$/i,
  /^(credentials|secrets?)(\..+)?$/i,
];
const SAFE_SUFFIX = /\.(example|sample|template|dist)$/i;

export function isSensitivePath(path: string): boolean {
  const name = basename(path);
  return !SAFE_SUFFIX.test(name) && SENSITIVE.some((re) => re.test(name));
}

/** Turns raw bytes (null = file absent) into the stored representation. */
export function classify(buf: Buffer | null, path: string): Snapshot {
  if (buf === null) return { existed: false, text: null, hash: null, skipped: null };
  const hash = sha256(buf);
  if (isSensitivePath(path)) return { existed: true, text: null, hash, skipped: "sensitive" };
  if (buf.length > MAX_DIFF_BYTES) return { existed: true, text: null, hash, skipped: "too_large" };
  if (isBinary(buf)) return { existed: true, text: null, hash, skipped: "binary" };
  return { existed: true, text: buf.toString("utf8"), hash, skipped: null };
}

export const toSide = (s: Snapshot): ContentSide => ({ exists: s.existed, text: s.text, skipped: s.skipped });

const dir = (projectDir: string) => join(projectDir, ".trace", "snapshots");
const safe = (id: string) => id.replace(/[^A-Za-z0-9_.-]/g, "_");

export function readState(absPath: string): Snapshot {
  const isFile = existsSync(absPath) && statSync(absPath).isFile();
  return classify(isFile ? readFileSync(absPath) : null, absPath);
}

/** PreToolUse: remember what the file looked like before the tool ran. */
export function saveSnapshot(projectDir: string, toolUseId: string, absPath: string): void {
  mkdirSync(dir(projectDir), { recursive: true });
  writeFileSync(join(dir(projectDir), `${safe(toolUseId)}.json`), JSON.stringify(readState(absPath)));
}

/** Stores a snapshot built elsewhere (e.g. reconstructed from an edit's old/new strings). */
export function putSnapshot(projectDir: string, id: string, snap: Snapshot): void {
  mkdirSync(dir(projectDir), { recursive: true });
  writeFileSync(join(dir(projectDir), `${safe(id)}.json`), JSON.stringify(snap));
}

/** PostToolUse: fetch (and delete) the snapshot taken by the matching PreToolUse. */
export function takeSnapshot(projectDir: string, toolUseId: string): Snapshot | null {
  const file = join(dir(projectDir), `${safe(toolUseId)}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Snapshot;
  } finally {
    rmSync(file, { force: true });
  }
}
