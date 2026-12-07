import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Hash of everything the plugin ships that changes behaviour: the bundle and the hooks declaration. */
export function bundleHash(pluginDir) {
  const h = createHash("sha256");
  const files = [
    ...readdirSync(join(pluginDir, "dist")).sort().map((f) => join("dist", f)),
    join("hooks", "hooks.json"),
    join("hooks", "grok-hooks.json"),
    ".mcp.json",
    "grok-mcp.json",
  ];
  for (const f of files) h.update(f).update("\0").update(readFileSync(join(pluginDir, f))).update("\0");
  return h.digest("hex");
}
