# Coding agents other than Claude Code

trace works at three levels, depending on what the agent supports:

1. **Rules + MCP (advisory).** The agent reads the rules from `AGENTS.md` and uses trace's MCP tools to propose
   requirements, activate them and record criteria. Nothing enforces the rules.
2. **Audit mode.** The agent runs trace's MCP server without trace's hooks. The server watches the working tree (via git),
   records every file the agent changes, attributes it to the active requirement and flags it when no approved requirement
   was active or the file is outside the requirement's scope. It **records and flags; it never blocks.**
3. **Gated.** trace's hooks block edits until a user-approved requirement is active. Today only Claude Code is wired this way.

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

Each server entry sets `TRACE_PROJECT_DIR`, since not every agent starts MCP servers in the project folder. The paths
are absolute (like `.mcp.json` for Claude Code), so these files are machine-specific.

Codex and Gemini CLI only load project settings from a **trusted** folder: trust it in the agent first.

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

Checked on 2026-12-06 against each vendor's documentation.

| | Claude Code | OpenAI Codex CLI | Gemini CLI | Grok Build (formerly Cursor) | GitHub Copilot CLI |
| --- | --- | --- | --- | --- | --- |
| MCP | yes | yes | yes | yes | not stated on the pages read |
| Project MCP config | `.mcp.json` | `.codex/config.toml`, `[mcp_servers.<name>]`, trusted projects only | `.gemini/settings.json`, `mcpServers` | `.cursor/mcp.json`, `mcpServers` | — |
| Reads `AGENTS.md` | no (`CLAUDE.md`) | yes, natively | `GEMINI.md` by default; `context.fileName` sets the names | yes, natively | not stated on the pages read |
| Hooks | yes | yes: `PreToolUse`, `PostToolUse`, `SessionStart`, `Stop`… | yes: `BeforeTool`, `AfterTool`, `SessionStart`… | yes: `preToolUse`, `beforeShellExecution`, `afterFileEdit`… | yes: `preToolUse`, `postToolUse`, `sessionStart`… |
| Pre-tool hook can deny | yes | yes: `permissionDecision: "deny"`, or exit 2 | yes: `decision: "deny"`, or exit 2 | yes: `permission: "deny"`, or exit 2 | yes: `permissionDecision: "deny"`, or exit 2 |
| Edit / shell tool names | `Edit`, `Write` / `Bash` | `apply_patch`, `Edit`, `Write` / `Bash` | `write_file`, `replace` / `run_shell_command` | `Write`, `Delete` / `Shell` | `edit`, `create` / `bash`, `powershell` |
| Session id in hook input | `session_id` | `session_id` | `session_id` | `conversation_id` | `sessionId` (or `session_id`) |
| Project hooks | `.claude/settings.json` | `.codex/hooks.json`, trusted | `.gemini/settings.json`, fingerprinted | `.cursor/hooks.json` | `.github/hooks/*.json` |
| trace today | **gated** | audit | audit | audit | rules only (no MCP setup written) |

Every agent in the table has a pre-tool hook that can deny an edit, so each one can be **gated** like Claude Code. That
needs one adapter per agent: its event names, payload fields and deny format differ. These adapters are tracked in
[#46 Codex](https://github.com/marciocadev/traceAI/issues/46), [#47 Gemini CLI](https://github.com/marciocadev/traceAI/issues/47),
[#48 Grok Build](https://github.com/marciocadev/traceAI/issues/48) and [#49 Copilot CLI](https://github.com/marciocadev/traceAI/issues/49).

Sources:

- Codex: [hooks](https://learn.chatgpt.com/docs/hooks), [MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) (moved from developers.openai.com/codex)
- Gemini CLI: [hooks](https://geminicli.com/docs/hooks/), [hooks reference](https://geminicli.com/docs/hooks/reference/), [configuration](https://geminicli.com/docs/reference/configuration/), [MCP servers](https://geminicli.com/docs/tools/mcp-server/)
- Grok Build: [hooks](https://docs.grok.com/build/agents-window/hooks), [MCP](https://docs.grok.com/build/agents-window/mcp), [rules](https://docs.grok.com/build/agents-window/rules) (cursor.com/docs redirects here)
- GitHub Copilot: [about hooks](https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-hooks), [hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference)
