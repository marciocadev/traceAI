# Coding agents other than Claude Code

trace works at three levels, depending on what the agent supports:

1. **Rules + MCP (advisory).** The agent reads the rules from `AGENTS.md` and uses trace's MCP tools to propose
   requirements, activate them and record criteria. Nothing enforces the rules.
2. **Audit mode.** The agent runs trace's MCP server without trace's hooks. The server watches the working tree (via git),
   records every file the agent changes, attributes it to the active requirement and flags it when no approved requirement
   was active or the file is outside the requirement's scope. It **records and flags; it never blocks.**
3. **Gated.** trace's hooks block edits until a user-approved requirement is active. Claude Code, Grok Build and GitHub Copilot CLI are wired this way.

Every session is shown in the app as **gated** or **audit only**, with the agent's name.

## Setup

```bash
trace init --agents
```

This does everything `trace init` does for Claude Code, plus:

| File | For | What |
| --- | --- | --- |
| `AGENTS.md` | Codex, Grok Build, Gemini CLI (see below), Copilot | the rules, between `<!-- trace:begin -->` markers (the rest of the file is kept) |
| `.codex/config.toml` | Codex | `[mcp_servers.trace]` |
| `.gemini/settings.json` | Gemini CLI | `mcpServers.trace`, and `AGENTS.md` added to `context.fileName` |
| `.cursor/mcp.json` | Grok Build (formerly Cursor) | `mcpServers.trace` |
| `.cursor/hooks.json` | Grok Build (Agents Window) | trace's hooks (your own hooks in the file are kept) |

Each server entry sets `TRACE_PROJECT_DIR`, since not every agent starts MCP servers in the project folder. The paths
are absolute (like `.mcp.json` for Claude Code), so these files are machine-specific.

Codex and Gemini CLI only load project settings from a **trusted** folder: trust it in the agent first.

### Grok Build (gated)

As a **plugin**, `plugin/` carries a Grok Build manifest (`.cursor-plugin/plugin.json`) beside Claude Code's, with its own
hooks file (`hooks/grok-hooks.json`, calling `dist/grok.mjs` relative to the plugin folder) and MCP file (`grok-mcp.json`).
Because the manifest names both paths, Grok Build does not pick up Claude Code's `hooks/hooks.json` or `.mcp.json`. Install
it locally in `~/.cursor/plugins/local/trace`, or through a team marketplace from this repository
(`.cursor-plugin/marketplace.json`). Like the Claude Code plugin, it does nothing in a project until tracing is turned on
there. The documentation does not say in which folder a plugin's MCP server starts, so the server asks the client for its
workspace roots (`TRACE_PROJECT_FROM_ROOTS=1`), then tries `${workspaceFolder}`, and refuses to run in its own plugin
folder. Not yet submitted to the public marketplace (the Grok Build team reviews submissions).

Per project, without the plugin:

`.cursor/hooks.json` wires these Agents Window hooks to `hooks/grok-main.js`, which translates them to the same checks
Claude Code gets:

| Hook | What trace does |
| --- | --- |
| `sessionStart` | registers the session (the `conversation_id`) and hands the agent its session id (`additional_context`) |
| `preToolUse` (`Write\|Delete`) | **denies** the edit while no user-approved requirement is active; the message names the session id to pass to `node_activate` |
| `beforeShellExecution` | denies commands that would approve, review or touch `.trace/`, as for Claude Code |
| `afterFileEdit` | records the diff against the active requirement |
| `stop` | records edits made through the shell, and once you decide on a pending proposal resumes the agent (`followup_message`, no `loop_limit`) |
| `sessionEnd` | closes the session |

- Grok Build's MCP client starts in audit mode like any other; as soon as the agent passes the session id its hooks
  gave it, the server follows that session and audit mode ends (an audit session that recorded nothing is removed).
- The **Terminal UI** reads `.claude/settings.json` itself, so `trace init` already covers it: the hooks accept its
  camelCase input and deny in its format (`{"decision": "deny"}`, exit 2). It also reads `.cursor/hooks.json`; under it the
  Agents Window adapter steps aside (`GROK_HOOK_EVENT` is set) so nothing runs twice. Project hooks need `/hooks-trust`.
- Limits: the documentation does not describe `Write`'s input, so trace looks for the usual path fields. When it finds
  none, the gate still holds, but the `.trace/` guard and `scopeMode: "block"` cannot apply before the edit (a
  scope breach is still flagged once recorded). Without a snapshot, the "before" side of a diff is rebuilt by undoing
  the edit's old/new strings. Deletes are recorded at `stop`.

### GitHub Copilot CLI (gated: plugin, or plain `trace init`)

Checked in a real session (Copilot CLI 1.0.121, December 2026):

- **Plugin.** Copilot CLI installs Claude Code marketplaces and plugins (`.claude-plugin/`), so `copilot plugin marketplace add
  marciocadev/traceAI` + `copilot plugin install trace@traceai` installs trace's plugin as is. It runs the plugin's
  Claude-format `hooks/hooks.json` (expanding `${CLAUDE_PLUGIN_ROOT}`; `CLAUDE_PROJECT_DIR` is set to the project) and its
  `.mcp.json`. But it starts the MCP server **in the plugin's folder**, with only `PLUGIN_ROOT` / `COPILOT_PLUGIN_ROOT` /
  `CLAUDE_PLUGIN_ROOT` and no MCP roots, so the server cannot see the project. trace's session start hook therefore writes
  `~/.cache/trace/sessions/<session>.json` (session → project; kept 7 days), and the server, until it knows its project,
  takes it from the `session_id` the agent passes (the session start context tells it to). Until then its tools answer
  with an error asking for the `session_id`, and it never treats the plugin folder as a project.
- **Edit tool input.** The model used sent its edits as `tool_name: "Edit"` with `tool_input` an **apply_patch text**
  (`*** Begin Patch` / `*** Update File:` / `*** Add File:` ...), and with a `tool_use_id`. trace splits such a patch into
  one edit per file: each is gated, snapshotted and recorded on its own.

Copilot CLI reads what `trace init` already writes for Claude Code: the MCP server in `.mcp.json`, the rules in
`CLAUDE.md` (and `AGENTS.md`), and the hooks in `.claude/settings.json`. It runs those hooks in its "VS Code-compatible"
form (snake_case fields, Claude Code tool names), which trace recognises by the ISO `timestamp` Claude Code never sends,
and answers in Copilot's format:

| Hook | What trace does |
| --- | --- |
| `SessionStart` | registers the session and hands the agent its session id (`additionalContext`) |
| `PreToolUse` | **denies** edits (`edit`, `create`) while no user-approved requirement is active, and self-approval or `.trace/` access from the shell (`permissionDecision`) |
| `PostToolUse` | records the diff against the active requirement and tells the model where it went (`additionalContext`) |
| `Stop` | records shell edits, and once you decide on a pending proposal resumes the agent (`decision: "block"`, at most 8 times in a row, a Copilot limit) |
| `SessionEnd` | closes the session |

- When an edit comes without a tool call id (the documentation says none is sent; the real session had one), the snapshot taken
  before it is paired with the one after by session and file.
- Its `PreToolUse` is fail-closed (any non-zero exit denies); trace answers `allow` with exit 0 when the tracer itself
  fails, unless strict mode is on, so a broken tracer does not stop your work there either.
- Copilot loads project MCP servers and repository hooks only in a **trusted** folder: trust it on first launch.
- Installed as a Claude Code plugin in Claude Code only, trace writes no project files: install the plugin in Copilot too
  (above), or run `trace init`.

### Audit mode in detail

- It turns on by itself for any MCP client that is not Claude Code (`audit: "auto"`, the default). Set `"audit": "on"` or
  `"off"` in `.trace/config.json`, or `TRACE_AUDIT=on|off`, to force it.
- The MCP server process is the session: the agent does not pass a session id. Its id is the agent's MCP client name plus
  a random suffix (e.g. `codex-mcp-client-1a2b3c4d`).
- What was already uncommitted when the session started is never credited to it.
- The tree is scanned every 2 seconds, and right before the active requirement or a status changes, so edits land on the
  requirement that was active when they were made. Files written in the last second wait for the next scan.
- Recorded changes show **seen (audit)**. Edits made with no approved requirement active appear under **No requirement**.
- It needs git. Without a repository the session is recorded and a tracking failure explains why its edits are not.
- If a change in that state was already recorded (by a Claude Code hook, or another audited session), it is not recorded
  twice. With another session open, a change is flagged **author unsure**, as shell edits are.

## Support matrix

Checked on 2026-12-06 (Copilot CLI on 2026-12-07) against each vendor's documentation.

| | Claude Code | OpenAI Codex CLI | Gemini CLI | Grok Build (formerly Cursor) | GitHub Copilot CLI |
| --- | --- | --- | --- | --- | --- |
| MCP | yes | yes | yes | yes | yes |
| Project MCP config | `.mcp.json` | `.codex/config.toml`, `[mcp_servers.<name>]`, trusted projects only | `.gemini/settings.json`, `mcpServers` | `.cursor/mcp.json`, `mcpServers` | `.mcp.json` or `.github/mcp.json`, `mcpServers`, trusted folders only |
| Reads `AGENTS.md` | no (`CLAUDE.md`) | yes, natively | `GEMINI.md` by default; `context.fileName` sets the names | yes, natively | yes, and `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md` |
| Hooks | yes | yes: `PreToolUse`, `PostToolUse`, `SessionStart`, `Stop`… | yes: `BeforeTool`, `AfterTool`, `SessionStart`… | yes: `preToolUse`, `beforeShellExecution`, `afterFileEdit`… | yes: `preToolUse`, `postToolUse`, `sessionStart`… |
| Pre-tool hook can deny | yes | yes: `permissionDecision: "deny"`, or exit 2 | yes: `decision: "deny"`, or exit 2 | yes: `permission: "deny"`, or exit 2 | yes: `permissionDecision: "deny"`, or exit 2 |
| Edit / shell tool names | `Edit`, `Write` / `Bash` | `apply_patch`, `Edit`, `Write` / `Bash` | `write_file`, `replace` / `run_shell_command` | `Write`, `Delete` / `Shell` | `edit`, `create` / `bash`, `powershell` |
| Session id in hook input | `session_id` | `session_id` | `session_id` | `conversation_id` | `sessionId` (or `session_id`) |
| Project hooks | `.claude/settings.json` | `.codex/hooks.json`, trusted | `.gemini/settings.json`, fingerprinted | `.cursor/hooks.json` | `.github/hooks/*.json`, and `.claude/settings.json` (VS Code-compatible form) |
| trace today | **gated** | audit | audit | **gated** (hooks) | **gated** (`.claude/settings.json`) |

Every agent in the table has a pre-tool hook that can deny an edit, so each one can be **gated** like Claude Code. That
needs one adapter per agent: its event names, payload fields and deny format differ. Grok Build's (#48) and Copilot CLI's
(#49) are done; the others are tracked in [#46 Codex](https://github.com/marciocadev/traceAI/issues/46) and
[#47 Gemini CLI](https://github.com/marciocadev/traceAI/issues/47).

Sources:

- Codex: [hooks](https://learn.chatgpt.com/docs/hooks), [MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) (moved from developers.openai.com/codex)
- Gemini CLI: [hooks](https://geminicli.com/docs/hooks/), [hooks reference](https://geminicli.com/docs/hooks/reference/), [configuration](https://geminicli.com/docs/reference/configuration/), [MCP servers](https://geminicli.com/docs/tools/mcp-server/)
- Grok Build: [hooks](https://docs.grok.com/build/agents-window/hooks), [Terminal UI hooks](https://docs.grok.com/build/features/hooks), [MCP](https://docs.grok.com/build/agents-window/mcp), [rules](https://docs.grok.com/build/agents-window/rules) (cursor.com/docs redirects here)
- GitHub Copilot: [about hooks](https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-hooks), [hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference), [CLI MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers), [custom instructions support](https://docs.github.com/en/copilot/reference/custom-instructions-support)
