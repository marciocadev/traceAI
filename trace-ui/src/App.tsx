import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { NodeDetail } from "./components/NodeDetail";
import { ExportMenu } from "./components/ExportMenu";
import { FilterBar, type View } from "./components/FilterBar";
import { HookErrorsPanel } from "./components/HookErrorsPanel";
import { NodeTable } from "./components/NodeTable";
import { TimelinePanel } from "./components/TimelinePanel";
import { OrphanDetail } from "./components/OrphanDetail";
import { ProposalsPanel } from "./components/ProposalsPanel";
import { ChatPanel } from "./components/ChatPanel";
import { useChat } from "./hooks/useChat";
import { headerChrome, ThemeSwitch } from "./components/WindowChrome";
import { SessionsPanel } from "./components/SessionsPanel";
import { Button, Empty, ErrorNote } from "./components/ui";
import { FlowCanvas } from "./features/flow/FlowCanvas";
import { useProject } from "./hooks/useProject";
import { useAlerts } from "./hooks/useAlerts";
import { useTraceGraph } from "./hooks/useTraceGraph";
import { NOTIFY_KEY, notifyEnabled } from "./lib/alerts";
import { indexGraph, ORPHAN_ID, summarize } from "./lib/graph";
import { demoGraph } from "./lib/demo";
import { EMPTY_FILTER, isSearchShortcut, listNodes, matchingIds, matchOrphans, type NodeFilter, type Sort } from "./lib/filter";
import { api } from "./lib/tauri";
import type { ExportedGraph, GraphChange } from "./lib/types";
import { basename, cx, errorMessage } from "./lib/util";

type Tab = "chat" | "detail" | "proposals" | "sessions" | "timeline" | "errors";

// Monaco is heavy: load it only when someone opens the code viewer.
const CodeViewer = lazy(() => import("./features/viewer/CodeViewer"));

interface ViewerState {
  title: string;
  /** Ids, not objects: the viewer re-reads them from the live graph so review marks show up at once. */
  changeIds: string[];
  initialChangeId: string;
}

export function App() {
  const chrome = useMemo(headerChrome, []);
  const { project, error: projectError, loading, pick } = useProject();
  const { graph, error, adopt } = useTraceGraph(project !== null);
  const index = useMemo(() => (graph ? indexGraph(graph) : null), [graph]);

  // Demo mode only: ?select=R2&tab=proposals deep-links a view (handy for screenshots).
  const demoParams = api.isDemo() ? new URLSearchParams(window.location.search) : null;
  const [selectedId, setSelectedId] = useState<string | null>(demoParams?.get("select") ?? null);
  // Once a project is open, the conversation with Claude is where work starts.
  const [tab, setTab] = useState<Tab>((demoParams?.get("tab") as Tab | null) ?? (api.isDemo() ? "detail" : "chat"));
  const chat = useChat(project ?? "none", !api.isDemo() && project !== null);
  const [showInactive, setShowInactive] = useState(false);
  const [onlyUnreviewed, setOnlyUnreviewed] = useState(false);
  const [onlySuspect, setOnlySuspect] = useState(false);
  const [filter, setFilter] = useState<NodeFilter>(EMPTY_FILTER);
  const [view, setView] = useState<View>("graph");
  const [sort, setSort] = useState<Sort>({ key: "id", dir: "asc" });
  const searchRef = useRef<HTMLInputElement>(null);
  const [notify, setNotify] = useState(() => notifyEnabled());
  const toggleNotify = useCallback(() => {
    setNotify((v) => {
      localStorage.setItem(NOTIFY_KEY, v ? "off" : "on");
      return !v;
    });
  }, []);
  useAlerts(graph, notify, () => setTab("proposals"));

  // "/" (or Ctrl/Cmd+K) jumps to the search from anywhere, like most tools with a long list.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement;
      const typing = el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
      if (isSearchShortcut(e, typing)) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [viewer, setViewer] = useState<ViewerState | null>(() => {
    const id = demoParams?.get("viewer"); // demo mode only: ?viewer=C3 opens the code viewer on that change
    const change = id ? demoGraph.changes.find((c) => c.id === id) : undefined;
    return change
      ? { title: change.node_id ?? "Changes with no requirement", initialChangeId: change.id, changeIds: demoGraph.changes.filter((c) => c.node_id === change.node_id).map((c) => c.id) }
      : null;
  });
  const openViewer = useCallback(
    (changes: GraphChange[], initialChangeId: string, title: string) => setViewer({ changeIds: changes.map((c) => c.id), initialChangeId, title }),
    [],
  );
  const closeViewer = useCallback(() => setViewer(null), []);

  const select = useCallback((id: string | null) => {
    setSelectedId(id);
    if (id) setTab("detail");
  }, []);

  /** Runs a mutation; returns an error message for the caller to display, or null on success. */
  const run = useCallback(
    async (fn: () => Promise<ExportedGraph>): Promise<string | null> => {
      try {
        adopt(await fn());
        return null;
      } catch (e) {
        return errorMessage(e);
      }
    },
    [adopt],
  );

  const reviewChange = useCallback((id: string, reviewed: boolean) => run(() => api.review([id], reviewed)), [run]);
  const reviewMany = useCallback((ids: string[], reviewed: boolean) => run(() => api.review(ids, reviewed)), [run]);
  const setCriterion = useCallback((nodeId: string, index: number, met: boolean) => run(() => api.setCriterion(nodeId, index, met)), [run]);
  const reviewNode = useCallback((nodeId: string) => run(() => api.reviewNode(nodeId)), [run]);

  if (loading) return <Shell><p className="m-auto text-sm text-zinc-500">Loading…</p></Shell>;

  if (!project || !index) {
    return (
      <Shell>
        <div className="m-auto max-w-md space-y-4 p-6 text-center">
          <h1 className="text-2xl font-semibold">Trace</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-300">
            See what you asked for, what the AI generated for each request, and what it did without being asked.
          </p>
          {(projectError || error) && <ErrorNote>{projectError ?? error}</ErrorNote>}
          {project && !index && !error && <p className="text-sm text-zinc-500">Reading the graph…</p>}
          <Button tone="approve" onClick={pick}>Open project…</Button>
          <p className="text-xs text-zinc-500">
            The folder must have <code className="font-mono">.trace/graph.db</code>: run <code className="font-mono">trace init</code> in the project and start a Claude Code session.
          </p>
        </div>
      </Shell>
    );
  }

  const counts = summarize(index);
  const matches = matchingIds(index, filter);
  const orphansMatch = matches === null || matchOrphans(index, filter);
  const listed = listNodes(index, filter, sort, showInactive);
  const sessionIds = index.graph.sessions.map((s) => s.id);
  const pending = index.pendingProposals.length;
  const askCount = index.graph.permissions.filter((p) => p.status === "pending").length;
  const hookErrors = index.graph.hook_errors;
  const activeTab: Tab = tab === "errors" && hookErrors.length === 0 ? "detail" : tab;
  const selectedNode = selectedId && selectedId !== ORPHAN_ID ? index.nodeById.get(selectedId) : undefined;
  const effectiveSelected = selectedId === ORPHAN_ID || selectedNode ? selectedId : null;

  return (
    <Shell>
      <header
        {...(chrome.dragRegion ? { "data-tauri-drag-region": true } : {})}
        className={cx("flex h-12 shrink-0 items-center gap-4 border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900", chrome.className)}
      >
        <h1 className="text-sm font-bold tracking-wide">Trace</h1>
        <span className="truncate text-sm text-zinc-600 dark:text-zinc-300" title={project}>{basename(project)}</span>
        {api.isDemo() && <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] text-amber-800 dark:bg-amber-400/15 dark:text-amber-300">demo · read-only</span>}
        <div className="ml-auto flex items-center gap-3 text-xs text-zinc-600 dark:text-zinc-300">
          <span>{counts.total} requirements</span>
          <span>{counts.inProgress} in progress</span>
          <span>{counts.done} done</span>
          <button
            type="button"
            onClick={() => select(ORPHAN_ID)}
            className={cx("rounded-full px-2 py-0.5 font-medium", counts.orphans ? "bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300" : "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300")}
          >
            {counts.orphans ? `⚠ ${counts.orphans} with no requirement` : "✓ nothing without a requirement"}
          </button>
          {counts.suspect > 0 && (
            <button
              type="button"
              onClick={() => setOnlySuspect((v) => !v)}
              aria-pressed={onlySuspect}
              className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800 dark:bg-amber-400/15 dark:text-amber-300"
              title="Nodes marked done with no code changes or unmet criteria. Click to highlight them in the graph."
            >
              ⚠ {counts.suspect} done without evidence
            </button>
          )}
          {counts.changes > 0 && (
            <span
              className={cx("rounded-full px-2 py-0.5 font-medium", counts.unreviewed ? "bg-sky-100 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300" : "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300")}
              title="Diffs you have not marked as reviewed yet"
            >
              {counts.unreviewed ? `${counts.unreviewed} of ${counts.changes} to review` : "✓ all reviewed"}
            </span>
          )}
          {hookErrors.length > 0 && (
            <button
              type="button"
              onClick={() => setTab("errors")}
              className="rounded-full bg-rose-600 px-2 py-0.5 font-semibold text-white"
              title="Tracking may be incomplete: a hook failed while Claude Code kept working"
            >
              ⚠ tracking failed {hookErrors.length}×
            </button>
          )}
          {counts.outOfScope > 0 && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800 dark:bg-amber-400/15 dark:text-amber-300" title="Changes outside the node's declared scope">
              ⚠ {counts.outOfScope} out of scope
            </span>
          )}
          {!api.isDemo() && (
            <label className="flex cursor-pointer items-center gap-1" title="Desktop notification when a proposal needs approval, or the AI is blocked waiting for it (only while the app is in the background)">
              <input type="checkbox" checked={notify} onChange={toggleNotify} /> notify
            </label>
          )}
          {!api.isDemo() && <ExportMenu />}
          {!api.isDemo() && <Button onClick={pick} className="py-1 text-xs">Change project…</Button>}
          <ThemeSwitch />
        </div>
      </header>

      {error && <ErrorNote>{error}</ErrorNote>}

      <div className="flex min-h-0 flex-1">
        <main className="flex min-w-0 flex-1 flex-col">
          <FilterBar
            filter={filter}
            onChange={setFilter}
            sessions={sessionIds}
            view={view}
            onView={setView}
            shown={matches ? { matching: matches.size, total: index.graph.nodes.length } : null}
            searchRef={searchRef}
            showInactive={showInactive}
            onToggleInactive={setShowInactive}
          />
          <div className="min-h-0 flex-1">
          {view === "list" ? (
            <NodeTable index={index} nodes={listed} sort={sort} onSort={setSort} selectedId={effectiveSelected} onSelect={select} />
          ) : (
          <ReactFlowProvider>
            <FlowCanvas index={index} selectedId={effectiveSelected} showInactive={showInactive} onlyUnreviewed={onlyUnreviewed} onlySuspect={onlySuspect} matches={matches} orphansMatch={orphansMatch} onSelect={select} onToggleInactive={setShowInactive} onToggleUnreviewed={setOnlyUnreviewed} onToggleSuspect={setOnlySuspect} />
          </ReactFlowProvider>
          )}
          </div>
        </main>

        <aside className="flex w-[460px] shrink-0 flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <nav className="flex border-b border-zinc-200 text-sm dark:border-zinc-800" role="tablist">
            {([
              ["chat", "Claude"],
              ["detail", "Detail"],
              ["proposals", "Proposals"],
              ["sessions", "Sessions"],
              ["timeline", "Timeline"],
              ...(hookErrors.length > 0 ? ([["errors", "Errors"]] as const) : []),
            ] as const).map(([id, label]) => (
              <button
                key={id}
                role="tab"
                aria-selected={activeTab === id}
                onClick={() => setTab(id)}
                className={cx(
                  "flex-1 border-b-2 px-3 py-2.5 font-medium",
                  activeTab === id ? "border-indigo-500 text-indigo-600 dark:text-indigo-300" : "border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-100",
                )}
              >
                {label}
                {id === "errors" && <span className="ml-1.5 rounded-full bg-rose-600 px-1.5 text-[11px] font-semibold text-white">{hookErrors.length}</span>}
                {id === "chat" && askCount > 0 && <span className="ml-1.5 rounded-full bg-fuchsia-600 px-1.5 text-[11px] font-semibold text-white">{askCount}</span>}
                {id === "proposals" && pending > 0 && <span className="ml-1.5 rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold text-white">{pending}</span>}
              </button>
            ))}
          </nav>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {activeTab === "detail" &&
              (effectiveSelected === ORPHAN_ID ? (
                <OrphanDetail index={index} onAssign={(c, n) => run(() => api.assignChange(c, n))} onReview={reviewChange} onOpenViewer={openViewer} />
              ) : selectedNode ? (
                <NodeDetail node={selectedNode} index={index} onSelect={select} onGoProposals={() => setTab("proposals")} onOpenViewer={openViewer} onReview={reviewChange} onReviewNode={reviewNode} onCriterion={setCriterion} />
              ) : (
                <Empty>Click a requirement in the graph to see what it asked for and the diff it generated.</Empty>
              ))}
            {activeTab === "chat" && (
              <ChatPanel
                index={index}
                items={chat.items}
                sessionId={chat.sessionId}
                running={chat.running}
                demo={api.isDemo()}
                onSend={(p) => void chat.send(p)}
                onStop={chat.stop}
                onReset={chat.reset}
                onGoProposals={() => setTab("proposals")}
                onAnswer={(id, allow, msg) => run(() => api.answerPermission(id, allow, msg))}
              />
            )}
            {activeTab === "proposals" && (
              <ProposalsPanel
                index={index}
                onSelect={select}
                onApprove={(id, nodes, drop) => run(() => api.approve(id, nodes, drop))}
                onReject={(id, nodes) => run(() => api.reject(id, nodes))}
                onLink={(node, dep) => run(() => api.link(node, dep))}
              />
            )}
            {activeTab === "sessions" && <SessionsPanel index={index} onSelect={select} />}
            {activeTab === "timeline" && <TimelinePanel graph={index.graph} onSelect={select} />}
            {activeTab === "errors" && <HookErrorsPanel errors={hookErrors} />}
          </div>
        </aside>
      </div>

      {viewer && (
        <Suspense fallback={<div className="fixed inset-0 z-50 grid place-items-center bg-white/80 text-sm dark:bg-zinc-950/80">Loading editor…</div>}>
          <CodeViewer
            title={viewer.title}
            changes={viewer.changeIds.flatMap((id) => index.changeById.get(id) ?? [])}
            allChanges={index.graph.changes}
            initialChangeId={viewer.initialChangeId}
            loadContents={api.changeContents}
            onReview={reviewMany}
            onClose={closeViewer}
          />
        </Suspense>
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col">{children}</div>;
}
