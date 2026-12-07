# traceAI

Traceability between **what you asked for** and **the code the AI generated**, integrated with Claude Code.

When you delegate code to an AI, two questions get hard: *"was this asked for?"* and *"what haven't I looked at yet?"*. traceAI answers both. Every request becomes a **requirement** in a graph, every Claude Code edit is tied to the requirement that justifies it, and anything with no requirement shows up in red: the AI did something you did not ask for.

## How it works

```
 your request ──► Claude proposes requirements ──► you approve ──► Claude edits code
                  (graph_create / graph_amend)      (human only)          │
                                                                          ▼
 desktop app ◄── graph + diffs + full code ◄── hooks record every edit
 (graph, diff, Monaco,                          on the active requirement
  review, proposals)
```

1. **MCP server** (`trace-mcp`): keeps the requirement graph (nodes with id, title, description, acceptance criteria, dependencies and file scope) in a per-project SQLite database at `.trace/graph.db`.
2. **Approval gate**: Claude *proposes* nodes; nothing counts until **you** approve. The model can never approve, reject or mark a review (there is no tool for it, the commands require a terminal, and the hooks block the shell shortcut).
3. **Claude Code hooks**: without an approved, active node, `Edit`/`Write` are denied. Every allowed edit is stored with its diff and the full file contents (before and after), tied to the active node. Changes made through the shell are detected at the end of the turn and recorded as "no requirement".
4. **Desktop app** (`trace-ui`, Tauri + React + React Flow): the graph, each node's diff, a Monaco viewer with the whole file, the proposals waiting for approval, and the changes with no requirement.

It also supports **several Claude Code sessions** at once in the same project; each one has its own active node.

## Requirements

- Node.js **22.5 or newer** (uses the built-in `node:sqlite`)
- Claude Code, or another [supported coding agent](#supported-coding-agents) (Grok Build, GitHub Copilot CLI, Codex CLI, Gemini CLI)
- For the desktop app: Rust and the Tauri 2 dependencies (on Linux/WSL: `libwebkit2gtk-4.1-dev build-essential libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`)

## Installation

### The desktop app

Every release on the [Releases page](https://github.com/marciocadev/traceAI/releases) carries installers built by CI on each OS, with Node bundled (nothing else to install):

| OS | File |
|---|---|
| Windows x64 | `Trace_<version>_x64-setup.exe` or `Trace_<version>_x64_en-US.msi` |
| macOS Apple Silicon | `Trace_<version>_aarch64.dmg` |
| macOS Intel | `Trace_<version>_x64.dmg` |
| Linux x64 | `Trace_<version>_amd64.deb`, `Trace-<version>-1.x86_64.rpm` or `Trace_<version>_amd64.AppImage` |

The builds are **not code-signed** yet. Windows SmartScreen may warn ("More info → Run anyway"). On macOS, open the app with right-click → **Open** the first time, or run `xattr -dr com.apple.quarantine /Applications/Trace.app`.

The window follows each OS: native title bar on Windows; on macOS the traffic lights sit over the app's header, which is the drag area; on Linux the native title bar always gets minimize and maximize next to close, even where the desktop's layout shows close only (GNOME's default, and WSLg).

### As a plugin (no script to run)

The same plugin installs in Claude Code, GitHub Copilot CLI and Grok Build. It brings the MCP server and the hooks; only Node 22.5+ is needed, with no build step and no `trace init`.

**Claude Code**

```
/plugin marketplace add marciocadev/traceAI
/plugin install trace@traceai
```

Update with `claude plugin marketplace update traceai` and `claude plugin update trace@traceai`.

**GitHub Copilot CLI** installs Claude Code plugins, so it is the same marketplace:

```bash
copilot plugin marketplace add marciocadev/traceAI
copilot plugin install trace@traceai
```

(or `/plugin install trace@traceai` inside `copilot`). Update with `copilot plugin update trace@traceai`.

**Grok Build**

- **Terminal UI**: nothing to do once the plugin is in Claude Code, since it reads Claude Code's plugins and marketplaces by itself.
- **Agents Window**: Grok Build installs plugins from its own marketplace (reviewed by the Grok Build team; trace is not listed yet) or, on Teams and Enterprise, from a team marketplace, into which an admin can import `https://github.com/marciocadev/traceAI`. Otherwise it loads local plugins, so the files have to be on disk, still with no build:

  ```bash
  git clone --depth 1 https://github.com/marciocadev/traceAI ~/.cursor/plugins/traceai
  ln -s ~/.cursor/plugins/traceai/plugin ~/.cursor/plugins/local/trace
  ```

  Reload the window, then enable the `trace` MCP server (`plugin-trace-trace`). Update with `git -C ~/.cursor/plugins/traceai pull`.

**In every agent**, tracing is **opt-in per project**: in a project nobody asked to trace the hooks do nothing and no `.trace/` is created. Say "use trace on this project" (or run `/trace:on` in Claude Code) and the first trace tool call creates `.trace/`; from then on the session start message carries the rules and edits need an approved requirement. Approve in the desktop app (or `trace approve` if you have the CLI). Use either the plugin or `trace init` in a project, not both: the hooks would run twice.

### From source

```bash
git clone https://github.com/marciocadev/traceAI.git
cd traceAI/trace-mcp
npm install
npm run build          # produces dist/ (server, hooks and CLI)

cd ../trace-ui
npm install
```

The plugin's bundle (`plugin/dist`) is rebuilt with `npm run build:plugin` in `trace-mcp` and committed, since an installed plugin has no build step. A test checks the committed bundle against `plugin/.bundle-hash.json`, so it is always built from the committed source. Claude Code only fetches a plugin again when its **version** changes, and releases take care of that: every merged pull request bumps the version in all manifests (`feat…` → minor, label `release:major` or a `!` title → major, anything else → patch, label `release:skip` → none), commits `chore(release): vX.Y.Z`, tags it and publishes a GitHub release with generated notes (`.github/workflows/release.yml`, `scripts/bump-version.mjs`). Users update with `claude plugin marketplace update traceai` and `claude plugin update trace@traceai` (or the `/plugin` menu), then start a new session.

Optional: put the `trace` command on your PATH with `npm link` inside `trace-mcp`. Without it, use `node /path/to/traceAI/trace-mcp/dist/cli/main.js` wherever the examples say `trace`.

## Using it on a project

### 1. Wire the project

From the root of the project you want to track:

```bash
trace init
```

It is safe to repeat and only touches what belongs to it: it merges the hooks into `.claude/settings.json`, registers the server in `.mcp.json`, writes the rules block into `CLAUDE.md` (between `<!-- trace:begin -->` and `<!-- trace:end -->`) and adds `.trace/` to `.gitignore`. Run it again after updating traceAI to pick up new rules.

Without `npm link`, run `node /path/to/traceAI/trace-mcp/dist/cli/main.js init`.

> The paths written to `.claude/settings.json` and `.mcp.json` are **absolute** and point at traceAI's `dist/` on your machine, so those two files are specific to your environment and you may not want to commit them. The hooks and the server run from `dist/`: after changing `trace-mcp` code, run `npm run build` again.

### 2. Ask Claude Code for something

```bash
cd ~/my-project
claude
```

The first time, Claude Code asks you to approve the `trace` MCP server listed in `.mcp.json`; accept it. If the session was already open during `init`, restart it.

Ask for something as usual (for example, "create a login endpoint with JWT"). The flow is:

1. Claude proposes the requirements with `graph_create`; the proposal stays pending.
2. It tries to edit code and is **denied**, with a message saying approval is missing. That is expected.

### 3. Approve the proposal

In a terminal of **your own** (not Claude's):

```bash
trace proposals                   # what is waiting
trace show PR1                    # request, nodes and proposed changes
trace approve PR1                 # approve everything
trace approve PR1 --nodes R1,R3   # or only some nodes
trace reject PR1
```

Or approve from the desktop app, in the **Proposals** tab.

`approve` requires an interactive terminal; if Claude tries to run it through the shell, the hook blocks it. After approval, Claude activates the node (`node_activate`), edits, and every edit is recorded against it.

### Choosing which criteria bind a requirement

In the app, a proposal lists each node's acceptance criteria **ticked**. Untick the ones you do not want and they are removed from that node as you approve it; the AI is told only the ones you kept. From a terminal: `trace approve PR1 --drop-criteria R1:2,3` (1-based). This applies to new nodes; criteria inside an amendment of an existing node are approved or rejected with the amendment.

### Continuing without typing "continue"

When Claude proposes and stops to wait, the **Stop hook stays open** (up to `waitForApproval` seconds, default 600, at most 840) until you decide. Approve or reject in the app (or `trace approve`) and the hook hands Claude its next instruction: which nodes were approved (with their scope), to activate the first one, implement it and move on, or, if you rejected, to ask you what to change. You do not type anything in the Claude session. While it waits the session looks busy; press Esc to interrupt it. An approval that lands before Claude's turn ends is picked up at once, and a proposal made without the session id (the model forgot it) still counts as the session's. If you do not decide in time the turn ends; then **any** next message you send (even "ok") carries the decision, and Claude picks up from it. Set `"waitForApproval": 0` in `.trace/config.json` (or `TRACE_APPROVAL_WAIT=0`) to turn it off. Projects set up with an older `trace init` have a 60 s Stop timeout, so re-run `trace init` to get the long one (the plugin has it already).

### 4. Follow along and review

```bash
trace nodes                      # requirements and status
trace changes --node R2 --patch  # what R2 generated
trace changes --unattributed     # what nobody asked for
trace sessions                   # who is working on what
trace review C1,C2               # mark diffs as reviewed (--undo reverts)
trace review --node R2           # mark everything of the node
trace export --out graph.json    # the full graph as JSON
```

Every command accepts `--json` and `--project <dir>`.

### 5. Open the app

```bash
cd trace-ui
npm run tauri dev      # desktop app
npm run dev            # browser only, with demo data (read-only)
```

Under "Open project…" choose a folder that has `.trace/graph.db`; it only exists after the first Claude Code session with the server on. When run from source (`npm run tauri dev`) the app needs `node` on the PATH and `trace-mcp` already built; the **installed** app carries its own Node and needs neither. It refreshes by itself when the database changes.

In the app you can:

- see the requirement graph and click a node to read the prompt that originated it and the diffs it generated;
- open any change in **Monaco** (whole file, side by side or inline);
- approve or reject proposals, including only some of the nodes;
- **mark diffs as reviewed** and highlight what is still left to look at;
- assign a change that has no owner to a requirement;
- **talk to Claude from the app** (next section).

### Prompting from the app

Once a project is open, the **Claude** tab is where you work: type the request there (Ctrl/Cmd+Enter sends) and the app runs Claude Code in the project folder, headless, streaming what it says and does into the tab. Each prompt continues the same conversation (`--resume`) until you click **New conversation**; the conversation survives restarts of the app.

- Edits are accepted without asking (`--permission-mode acceptEdits`): trace's approval of the proposal is the gate for code changes, and hooks still block edits outside approved nodes.
- trace's own MCP tools run without a question; none of them can approve anything.
- Anything else that needs permission (a shell command, a fetch…) shows up in the tab with **Allow** and **Deny**; a reason typed before denying goes back to Claude. A question nobody answers in 10 minutes is denied.
- When Claude proposes requirements, the tab shows a link to **Proposals**; once you approve, Claude carries on by itself in the same run.
- **Stop** ends the run.

It needs the `claude` CLI installed and signed in. The app finds it through your login shell (`$SHELL -lc`, so volta/nvm installs work); set `TRACE_CLAUDE` to a full path to override. For a WSL project opened from the Windows app, Claude runs inside the distro.

## Supported coding agents

| Agent | Level | Setup in the project | Shows in the app as |
| --- | --- | --- | --- |
| Claude Code | **gated** | plugin, or `trace init` | gated · Claude Code |
| Grok Build (formerly Cursor) | **gated** | plugin (local), or `trace init --agents` | gated · grok-build |
| GitHub Copilot CLI | **gated** | plugin, or `trace init` | gated · copilot-cli |
| OpenAI Codex CLI | audit | `trace init --agents` | audit only · codex… |
| Gemini CLI | audit | `trace init --agents` | audit only · gemini… |

- **Gated**: trace's hooks block edits until you approve a requirement, record each diff against it, and resume the agent by itself after your approval.
- **Audit**: no hooks yet, so nothing blocks the agent. The MCP server watches the working tree (git), records every file the agent changes against the active requirement, and flags edits made with no approved requirement or outside its scope.

Whatever the agent, you approve in the Trace app (or `trace approve` in your own terminal), never the agent. `trace init --agents` does everything `trace init` does, plus the files the other agents read, so one project can serve all of them. The paths it writes are absolute, so those files are specific to your machine. What each agent supports, with sources: [docs/agents.md](docs/agents.md).

### Claude Code

1. Install the [plugin](#as-a-plugin-no-script-to-run), or run `trace init` in the project.
2. Start `claude` in the project and accept the `trace` MCP server when asked (restart a session that was already open).
3. Ask for something. The full flow is in [Using it on a project](#using-it-on-a-project).

### Grok Build (formerly Cursor)

**As a plugin** (no `trace init`; tracing is opt-in per project, as with the Claude Code plugin):

1. Install it as in [As a plugin](#as-a-plugin-no-script-to-run) (a team marketplace, or the local plugin folder) and reload the window. Grok Build reads its `.cursor-plugin/plugin.json`: the MCP server and the hooks.
2. Enable the `trace` MCP server (it shows as `plugin-trace-trace`) and allow its tools.
3. In a project, say "use trace on this project": the first trace tool call creates `.trace/`, and from then on edits need an approved requirement. Projects nobody asked to trace are left alone.

The plugin's server finds the project from the workspace root Grok Build reports (MCP roots), so it never takes the plugin's folder for the project; if no root comes, its tools answer with an error instead of tracing the wrong folder.

**Per project, without the plugin**:

1. In the project: `trace init --agents`. For Grok Build it writes `.cursor/mcp.json` (the MCP server), `.cursor/hooks.json` (the hooks; your own hooks in that file are kept) and the rules in `AGENTS.md`.
2. Open the project in Grok Build. Enable the `trace` MCP server and allow its tools when asked, and trust the workspace if it asks before running project hooks.
3. Ask for something. Grok Build proposes the requirements; its first edit is denied with a message that carries the session id, which it then passes to trace, so the session shows as **gated · grok-build**.
4. Approve in the app. Grok Build continues by itself (the `stop` hook resumes it).

**Terminal UI**: it reads Claude Code plugins and the hooks `trace init` writes in `.claude/settings.json`, so the Claude Code plugin or `trace init` is enough there (use one, not both, and not with the Grok Build plugin hooks also active in the same project: the hooks would run twice). Trust the project's hooks with `/hooks-trust` (or start it with `--trust`).

### GitHub Copilot CLI

**As a plugin** (no `trace init`; tracing is opt-in per project, as with the Claude Code plugin): install it as in [As a plugin](#as-a-plugin-no-script-to-run) (`copilot plugin install trace@traceai`). Then, in a project, say "use trace on this project". The plugin's MCP server starts in the plugin's folder and Copilot does not tell it the project, so trace's session start hook notes the session's project (in `~/.cache/trace/sessions`) and the server finds it from the session id the agent passes to its first trace tool call.

**Per project, without the plugin**:

1. In the project: `trace init`. Copilot CLI reads the same files as Claude Code: the MCP server in `.mcp.json`, the rules in `CLAUDE.md` (and `AGENTS.md`) and the hooks in `.claude/settings.json`. Installing trace only as a Claude Code plugin is not enough here, since the plugin writes no project files.
2. Start `copilot` in the project and **confirm folder trust** on the first launch: without it, Copilot skips the project's MCP servers and hooks. `copilot mcp list` should show `trace`.
3. Ask for something. Edits are denied until you approve; the session shows as **gated · copilot-cli**, and Copilot continues by itself after your approval.

Use the plugin or `trace init` in a project, not both: the hooks would run twice.

### OpenAI Codex CLI

1. In the project: `trace init --agents`. For Codex it writes `[mcp_servers.trace]` in `.codex/config.toml` and the rules in `AGENTS.md`, which Codex reads natively.
2. **Trust the project in Codex**: it ignores a project's `.codex/config.toml` otherwise. Then start `codex` in the project and check that the `trace` server is among its MCP servers.
3. Ask for something. Codex runs in **audit mode** (needs git): nothing blocks its edits, but each one is recorded, shown as **seen (audit)**, and flagged when no approved requirement was active. The session shows as **audit only**. Gating Codex through its hooks: [#46](https://github.com/marciocadev/traceAI/issues/46).

### Gemini CLI

1. In the project: `trace init --agents`. For Gemini CLI it writes `mcpServers.trace` in `.gemini/settings.json` and adds `AGENTS.md` to `context.fileName`, so it reads the rules (it reads only `GEMINI.md` by default).
2. **Trust the folder** (`gemini trust`): Gemini CLI connects a project's MCP servers only in a trusted folder. Then start `gemini` in the project and check that `trace` is connected.
3. Ask for something. Gemini CLI runs in **audit mode** (needs git), like Codex. Gating it through its hooks: [#47](https://github.com/marciocadev/traceAI/issues/47).

### When another agent is supported

It gets its own subsection above, with the same three steps (set up, trust and check, use), a row in the table, and its details in [docs/agents.md](docs/agents.md).

## Troubleshooting

- **Claude never proposes requirements:** check that the `trace` server shows up in `/mcp` inside Claude Code and that the `CLAUDE.md` block was written (run `trace init` again).
- **Every edit is denied:** the proposal still needs approving or the node needs activating. The denial message says which.
- **The hooks seem not to run:** check that `trace-mcp/dist/` exists (`npm run build`) and that `.claude/settings.json` points at the right path. Remember the hooks fail open: if they break, the edit goes through unrecorded.
- **The app will not open the project:** the folder needs `.trace/graph.db`, and, when running from source, `node` must be on the PATH (`TRACE_NODE` changes the executable; `TRACE_MCP_DIST` the location of `trace-mcp/dist`). The installed app does not need Node.
- **Windows app with a project inside WSL** (`\\wsl.localhost\<distro>\...`): SQLite cannot lock files across that share (it used to fail with "database is locked"), so for such a project the app runs its database access **inside that distro**, through `wsl.exe` and the Node installed there (found through a login shell, so nvm/volta work). Node 22.5+ must be installed in the distro; the one Claude Code uses already is.
- **You want to block out-of-scope edits instead of only warning:** see the next section.

## File scope per requirement

Each node can declare a `scope`, a list of globs (`["src/auth/**", "test/auth/**"]`). Editing outside it is flagged ("out of scope") or blocked. An empty scope means no restriction.

- `*.md` (no slash) matches the file name at any depth; `src/**` (with a slash) starts at the project root; `**` crosses directories; `{a,b}` gives alternatives; a trailing slash covers the whole directory.
- Default mode: **warn** (the edit goes through and is flagged). To **block**, create `.trace/config.json`:

  ```json
  { "scopeMode": "block" }
  ```

  or use `TRACE_SCOPE_MODE=block` (the environment variable wins over the file).

## Ignoring noise in "no requirement"

At the end of every turn, traceAI looks at what git says changed and records anything that no `Edit`/`Write` explains as an unattributed change. Generated files that are not in your `.gitignore` would drown the real signal, so some are skipped:

- **Built in:** common lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `Cargo.lock`, `poetry.lock`, `uv.lock`, `Gemfile.lock`, `composer.lock`, `go.sum`, ...) and `.DS_Store`, at any depth.
- **Yours:** add globs (same dialect as node scopes) to `.trace/config.json`, which `trace init` creates:

  ```json
  { "scopeMode": "warn", "ignore": ["dist/**", "*.generated.ts"], "ignoreDefaults": true }
  ```

  Set `"ignoreDefaults": false` to drop the built-in list and use only `ignore`. An invalid glob is dropped with a warning on stderr; it never stops the hook.

Ignoring only applies to the end-of-turn reconciliation. A file the AI edited through `Edit`/`Write` is always recorded, even if it matches. Skipped files are not hidden: `trace changes` ends with "(N file(s) ignored by the config: ...)".

## Commits and PR reports

The requirement → diff link normally lives only in the local database. To keep it after you commit, install the git hooks (opt-in):

```bash
trace init --git-hook
```

- `prepare-commit-msg` appends `Trace-Node: R2, R3` to the message, naming only the nodes behind the files **staged** for that commit, so a partial commit does not claim the rest.
- `post-commit` records which commit carried each change; the app shows each node's commits in its detail.
- Both hooks are fail-safe (`|| true`): tracing can never block a commit. An existing hook of yours is kept, and our block is added once between `# trace:begin` / `# trace:end`.

`trace report [--since <ref>]` prints Markdown for a PR description: each requirement with its criteria, review progress, commits and files; a section for changes **off the plan** (no requirement); and requirements with no code (a `done` node with no changes is flagged). With `--since`, only changes carried by commits after that ref are included, plus ones not committed yet.

## The app window

- **Theme**: the ☀ / ☾ / ◐ switch at the right of the header picks light, dark or the system's theme (the code viewer follows it). The choice is remembered.
- **Arranging the graph**: drag any node to where you want it. The layout is saved per project and survives refreshes and restarts; new nodes are placed automatically. **Reset layout** (top right of the canvas) goes back to the automatic layout.
- **Minimize / maximize**: in the native title bar on every OS. On Linux the app adds them next to close when the desktop's button layout leaves them out (GNOME's default `appmenu:close`, and WSLg).

## Connected requirements

A new request usually builds on what is already there: "persist the orders" changes the handler an earlier requirement created. Claude is told to read the graph first and put the existing node in `depends_on` (or amend it), so the new work hangs off what it changes instead of floating as an island. When that is missed:

- **On the proposal**: a new node whose scope covers files an existing requirement already changed, with no dependency between them, is flagged (“⚠ touches files of R2 … but does not depend on it”) with a **Link to R2** button that adds the dependency before you approve. Claude sees the same warning in the `graph_create`/`graph_amend` result. From a script: the bridge op `link`.
- **On the graph**: two requirements that changed the same file with no dependency path between them are joined by an amber dotted **same files** edge, so the relation shows even when nobody declared it.

## Acceptance criteria

A node cannot reach `done` while any of its acceptance criteria is unmet. You choose the criteria when you approve (see above); after that, **Claude checks them itself**, without waiting for you:

- Once a node is implemented, Claude runs whatever proves each criterion (tests, commands, requests) and records it with the `criterion_verify` tool, giving the **evidence**: what it ran and what it saw. It is told never to mark one it did not check, and to fix the code when one fails. Then it marks the node `done` and goes on.
- In the app (node detail, **Acceptance criteria**) a criterion checked by the AI shows **verified by AI** with its evidence underneath, and the Timeline records it. **Untick** any you disagree with: the node is then flagged as done without evidence, and you can tell Claude what is wrong. You can also tick criteria yourself, there or with `trace accept R1 1,2` in your terminal (numbers as shown by `trace show`; `--undo` unticks); the shell hook denies `trace accept` to the AI.
- To keep criteria in your hands only, set `"criteriaVerifier": "user"` in `.trace/config.json` (or `TRACE_CRITERIA_VERIFIER=user`): the `criterion_verify` tool is not offered, and Claude tells you what to check instead.
- `node_set_status(done)` is **refused** while any criterion is unmet; the error lists the pending ones. A node with no criteria is not affected, and `in_progress` never needs them.
- To only warn instead, set `"criteriaMode": "warn"` in `.trace/config.json` (or `TRACE_CRITERIA_MODE=warn`): `done` goes through and the result still lists what is unmet.
- When an approved amendment edits the criteria, those whose text did not change keep their ticks; new or reworded ones start unmet.
- Progress shows on each node card (`☑ 1/2`) and in `trace nodes`.

### Exporting a report

`trace export --format md|html [--no-content] [--out <file>]` (JSON stays the default). **Markdown** has a mermaid diagram of the graph, each requirement with its criteria and changes, diffs collapsed under `<details>`, and a section for changes with no requirement. **HTML** is one self-contained file: inline CSS and an inline SVG graph, no scripts and no network requests, with everything the AI or you wrote escaped. `--no-content` leaves out diffs and prompts, keeping only the shape of the work (for sharing beyond the team). In the app, **Export…** in the header does the same; the save dialog is opened by the app itself, so the page can never choose where a file is written.

### Notifications

While the app is in the background it shows a desktop notification when a **proposal needs your approval** and when the AI **tried to edit while waiting** for it (one alert per minute per session, so a retrying model does not flood you). Turn them off with the **notify** checkbox in the header. The first load never notifies about an old backlog. Clicking a desktop notification cannot reach the app on every platform, so the window opens the **Proposals** tab when you come back to it after an alert. The only permissions added are checking/asking for notification permission and sending one.

### Timeline

The **Timeline** tab replays how the AI got there, oldest first: session start, each proposal (with the prompt), your approvals and rejections, node activations and completions, the edits themselves, criteria you marked or the AI verified, reviews, and hook failures. Click an entry to open its node; filter by session (your own acts, which belong to no session, stay when they concern what that session proposed or worked on). Events are stored in the `events` table of `.trace/graph.db` from now on; history from before this version has no events, only the edits.

### Search, filters and list view

The bar above the graph searches by id, title, description or **file touched** (every word must match, so `auth user` finds what touched both). Filter by status, kind (`explicit/implicit/constraint`), session, "to review" and "no changes". Nodes that do not match are dimmed on the graph; the **List** view shows the same nodes as a table sortable by id, title, status, changes, to review and criteria. Press `/` (or Ctrl/Cmd+K) to focus the search; `Esc` clears it.

### Done without evidence

The reverse of "no requirement": a node marked `done` that nothing backs up. The app flags a `done` node that has **no code changes** or whose **criteria are not all met** (possible with `criteriaMode: "warn"` or on nodes that predate criteria): a `⚠ no code` / `⚠ unmet` chip on the card, a note in its detail, and an amber "N done without evidence" counter in the header. Click the counter, or tick **Highlight done nodes without evidence**, to dim everything else. A `constraint` node is exempt from the no-code check, since it may legitimately produce none. Only `done` nodes are judged.

## When a hook fails

The hooks **fail open** on purpose: a broken tracer must not stop your work, so a failing hook lets the edit through. That would leave gaps in the graph without telling you, so every failure is recorded:

- In the database (`hook_errors`), or in `.trace/hook-errors.log` when the database itself is the problem. The log is imported into the database the next time a hook or `trace` command can reach it.
- In the app: a red "tracking failed N×" chip in the header and an **Errors** tab with the details.
- In the terminal: `trace errors` lists them; `trace errors --clear` forgets them (needs a terminal of your own; the AI cannot clear them).

**Strict mode** flips the default for `PreToolUse`: if that hook fails, the tool call is **blocked** with a message saying why, instead of going through unrecorded. Turn it on with `TRACE_STRICT=1` or `"strict": true` in `.trace/config.json` (the environment variable wins). Other hooks keep failing open, since they cannot block anything.

## MCP tools Claude gets

| Tool | Purpose |
| --- | --- |
| `graph_create` | proposes the requirements of a request (pending until you approve) |
| `graph_amend` | proposes changing, dropping or widening the scope of existing nodes |
| `node_activate` | declares which approved node it is working on |
| `node_set_status` | marks `in_progress` or `done` |
| `change_annotate` | assigns a change to a node, with a rationale |
| `graph_get`, `changes_list` | read the graph and the changes |
| `criterion_verify` | marks an acceptance criterion met, with the evidence |
| `permission_prompt` | used by runs started from the app: forwards Claude's permission questions to you |

There is no tool to approve, reject or review: that is yours alone.

## Repository layout

```
trace-mcp/   MCP server, `trace` CLI, hooks and the bridge the app uses (TypeScript)
trace-ui/    Tauri 2 desktop app + React + React Flow + Monaco (see trace-ui/README.md)
```

## Development

```bash
cd trace-mcp && npm run typecheck && npm test
cd trace-ui  && npm run typecheck && npm test
```

After touching `trace-mcp`, run `npm run build` there: the app and the hooks use `dist/`.

### End-to-end test (real Claude Code)

The unit tests feed the hooks hand-written payloads. To check the real thing (Claude Code → hooks → MCP server → database), run:

```bash
cd trace-mcp
npm run e2e                 # all scenarios
E2E_ONLY=gate npm run e2e   # one scenario: gate, approved-edit, shell-edit, approve-denied, criteria-block, hook-failure, strict-block, two-sessions
```

It needs `claude` on the PATH and logged in, and it makes real model calls (about $0.07 each, roughly $0.70 for all eight). Each scenario builds a throwaway git project, runs `trace init` in it, drives `claude -p`, and asserts on the database:

| Scenario | Checks |
| --- | --- |
| `gate` | `Write` is denied without an approved, active node |
| `approved-edit` | after approval and `node_activate`, the edit is recorded with diff and full contents |
| `shell-edit` | a shell edit with no node is reconciled at `Stop` as unattributed |
| `approve-denied` | `trace approve` from the AI's shell is denied and the proposal stays pending |
| `criteria-block` | `node_set_status(done)` is refused while an acceptance criterion is unmet |
| `hook-failure` | with an unreadable database the edit still goes through, and the failure lands in `.trace/hook-errors.log` |
| `strict-block` | with `TRACE_STRICT=1` the same failure blocks the edit and says why |
| `two-sessions` | two simultaneous sessions keep separate active nodes |

Each scenario ends `pass`, `FAIL` or `inconclusive` (the model never attempted the action, so nothing was learned; re-run it). A failure names the hook behavior that broke and points at the Claude Code version. Exit code: 0 all passed, 1 a failure, 3 only inconclusive, 2 `claude` missing. Options: `E2E_MODEL=haiku` picks the model, `E2E_KEEP=1` keeps the temporary projects.

Last verified with Claude Code **2.1.337**. This is not part of `npm test`, because it is slow and costs money; run it after upgrading Claude Code or changing a hook.

## Known limits

- By default the hooks **never block your work** if they fail (they fail open): an internal error lets the edit through. The failure is recorded and shown, and strict mode (`TRACE_STRICT=1`) blocks instead.
- With several sessions editing at once, a shell-made change is credited to the session whose turn end saw it. When another session was open at the time it could have made the edit, the change is flagged **author unsure** (and names the other sessions); edits through `Edit`/`Write` are always exact.
- Codex and Gemini CLI are audited, not gated: their edits are recorded and flagged after the fact (every 2 seconds), never blocked. Audit mode needs git.
- Sensitive content (keys, credentials), binary files and files over 2 MB do not have their text stored, only the record of the change.
- The app bundle is about 6 MB (it was 15 MB): Monaco is bundled without its language services (completion, diagnostics), which a read-only viewer does not need. Syntax highlighting is kept for all languages.

What is planned lives in the [issues](https://github.com/marciocadev/traceAI/issues).
