import { useCallback, useEffect, useMemo, useState } from "react";
import { Background, Controls, MarkerType, MiniMap, NodeChangeset, Panel, ReactFlow, useReactFlow, type Edge, type Node } from "@xyflow/react";
import { buildFlow, ORPHAN_ID, type GraphIndex } from "../../lib/graph";
import { loadPositions, savePositions, withPositions, type Positions } from "../../lib/layout";
import { useIsDark } from "../../lib/theme";
import { nodeTypes } from "./nodes";

interface Props {
  index: GraphIndex;
  selectedId: string | null;
  showInactive: boolean;
  onlyUnreviewed: boolean;
  onlySuspect: boolean;
  /** Ids passing the search/filter bar, or null when it is empty. */
  matches: ReadonlySet<string> | null;
  orphansMatch: boolean;
  onSelect: (id: string | null) => void;
  onToggleInactive: (v: boolean) => void;
  onToggleUnreviewed: (v: boolean) => void;
  onToggleSuspect: (v: boolean) => void;
}

export function FlowCanvas({ index, selectedId, showInactive, onlyUnreviewed, onlySuspect, matches, orphansMatch, onSelect, onToggleInactive, onToggleUnreviewed, onToggleSuspect }: Props) {
  const isDark = useIsDark();
  const projectId = index.graph.project_id;
  const [positions, setPositions] = useState<Positions>(() => loadPositions(projectId));
  useEffect(() => {
    setPositions(loadPositions(projectId));
  }, [projectId]);

  const { nodes: laidOut, edges } = useMemo(() => {
    const flow = buildFlow(index, { showInactive, selectedId, onlyUnreviewed, onlySuspect, matches, orphansMatch });
    const rfNodes = withPositions(flow.nodes.map((n) => ({ ...n, connectable: false })), positions) as Node[];
    const rfEdges: Edge[] = flow.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      animated: e.animated,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      ...(e.kind === "overlap"
        ? {
            style: { strokeDasharray: "2 4", stroke: "#f59e0b", strokeWidth: 1.5 },
            markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: "#f59e0b" },
            label: "same files",
            labelStyle: { fontSize: 10, fill: isDark ? "#fcd34d" : "#b45309" },
            labelBgStyle: { fill: isDark ? "#27272a" : "#fffbeb" },
          }
        : { style: e.dashed ? { strokeDasharray: "6 4" } : undefined }),
    }));
    return { nodes: rfNodes, edges: rfEdges };
  }, [index, showInactive, selectedId, onlyUnreviewed, onlySuspect, matches, orphansMatch, positions, isDark]);

  // React Flow moves the node while dragging; the graph refreshes on every change, so keep a local copy and
  // persist where each node was dropped.
  const [nodes, setNodes] = useState<Node[]>(laidOut);
  useEffect(() => {
    setNodes(laidOut);
  }, [laidOut]);
  const onNodesChange = useCallback(
    // Only movement and measurement: selection is driven by the app (selectedId), not by React Flow.
    (changes: NodeChangeset<Node>) => {
      const moves = changes.toArray().filter((c) => c.type === "position" || c.type === "dimensions");
      if (moves.length) setNodes((ns) => new NodeChangeset<Node>(moves).applyTo(ns));
    },
    [],
  );
  const onNodeDragStop = useCallback(
    (_: unknown, _node: Node, dragged: Node[]) => {
      setPositions((prev) => {
        const next = { ...prev };
        for (const n of dragged) next[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
        savePositions(projectId, next);
        return next;
      });
    },
    [projectId],
  );
  const resetLayout = () => {
    savePositions(projectId, {});
    setPositions({});
    requestAnimationFrame(() => void fitView({ padding: "8%", maxZoom: 1 }));
  };
  const moved = Object.keys(positions).length > 0;

  // `fitView` on init can run before the flex layout settles; refit whenever the set of visible nodes changes.
  const { fitView } = useReactFlow();
  const shape = nodes.map((n) => n.id).join("|");
  useEffect(() => {
    const raf = requestAnimationFrame(() => void fitView({ padding: "8%", maxZoom: 1 }));
    return () => cancelAnimationFrame(raf);
  }, [shape, fitView]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      fitView
      fitViewOptions={{ padding: "8%", maxZoom: 1 }}
      minZoom={0.2}
      nodesConnectable={false}
      nodesDraggable
      onNodesChange={onNodesChange}
      onNodeDragStop={onNodeDragStop}
      forceColorMode={isDark ? "dark" : "light"}
      onNodeClick={(_, n) => onSelect(n.id)}
      onPaneClick={() => onSelect(null)}
      proOptions={{ hideAttribution: true }}
    >
      <Background gap={20} />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable nodeStrokeWidth={3} nodeColor={(n) => (n.id === ORPHAN_ID ? "#f43f5e" : "#a1a1aa")} />
      <Panel position="top-left">
        <div className="space-y-1">
          {([
            [showInactive, onToggleInactive, "Show dropped and rejected"],
            [onlyUnreviewed, onToggleUnreviewed, "Highlight only what is left to review"],
            [onlySuspect, onToggleSuspect, "Highlight done nodes without evidence"],
          ] as const).map(([checked, toggle, label]) => (
            <label key={label} className="flex cursor-pointer items-center gap-2 rounded-md border border-zinc-200 bg-white/90 px-2.5 py-1.5 text-xs shadow-xs backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/90">
              <input type="checkbox" checked={checked} onChange={(e) => toggle(e.target.checked)} />
              {label}
            </label>
          ))}
        </div>
      </Panel>
      <Panel position="top-right">
        <div className="flex items-center gap-2 rounded-md border border-zinc-200 bg-white/90 px-2.5 py-1.5 text-xs text-zinc-500 shadow-xs backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/90 dark:text-zinc-400">
          <span title="Drag nodes to arrange the graph; the layout is remembered for this project">drag nodes to arrange</span>
          {moved && (
            <button type="button" onClick={resetLayout} className="font-medium text-sky-700 hover:underline dark:text-sky-300">
              Reset layout
            </button>
          )}
        </div>
      </Panel>
    </ReactFlow>
  );
}
