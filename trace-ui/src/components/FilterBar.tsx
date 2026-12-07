import type { Ref } from "react";
import { EMPTY_FILTER, isFilterActive, type NodeFilter, type NodeKind } from "../lib/filter";
import { STATUS } from "../lib/status";
import { sessionOption } from "../lib/sessions";
import type { GraphSession, NodeStatus } from "../lib/types";
import { cx } from "../lib/util";

export type View = "graph" | "list";

interface Props {
  filter: NodeFilter;
  onChange: (f: NodeFilter) => void;
  sessions: GraphSession[];
  view: View;
  onView: (v: View) => void;
  /** "3 of 8" while a filter is on. */
  shown: { matching: number; total: number } | null;
  searchRef: Ref<HTMLInputElement>;
  showInactive: boolean;
  onToggleInactive: (v: boolean) => void;
}

const select = "rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900";
const KINDS: NodeKind[] = ["explicit", "implicit", "constraint"];

export function FilterBar({ filter, onChange, sessions, view, onView, shown, searchRef, showInactive, onToggleInactive }: Props) {
  const set = <K extends keyof NodeFilter>(k: K, v: NodeFilter[K]) => onChange({ ...filter, [k]: v });
  return (
    <div role="search" className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
      <input
        ref={searchRef}
        type="search"
        value={filter.query}
        onChange={(e) => set("query", e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            set("query", "");
            e.currentTarget.blur();
          }
        }}
        placeholder="Search id, title or file…   ( / )"
        aria-label="Search requirements"
        className="min-w-56 flex-1 rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
      />
      <select aria-label="Status" value={filter.status} onChange={(e) => set("status", e.target.value as NodeStatus | "")} className={select}>
        <option value="">Any status</option>
        {(Object.keys(STATUS) as NodeStatus[]).map((s) => <option key={s} value={s}>{STATUS[s].label}</option>)}
      </select>
      <select aria-label="Kind" value={filter.kind} onChange={(e) => set("kind", e.target.value as NodeKind | "")} className={select}>
        <option value="">Any kind</option>
        {KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
      </select>
      <select aria-label="Session" value={filter.session} onChange={(e) => set("session", e.target.value)} className={cx(select, "max-w-44")} disabled={sessions.length === 0}>
        <option value="">Any session</option>
        {sessions.map((s) => <option key={s.id} value={s.id}>{sessionOption(s)}</option>)}
      </select>
      <label className="flex cursor-pointer items-center gap-1 text-xs">
        <input type="checkbox" checked={filter.pendingReview} onChange={(e) => set("pendingReview", e.target.checked)} /> to review
      </label>
      <label className="flex cursor-pointer items-center gap-1 text-xs">
        <input type="checkbox" checked={filter.noChanges} onChange={(e) => set("noChanges", e.target.checked)} /> no changes
      </label>
      {view === "list" && (
        <label className="flex cursor-pointer items-center gap-1 text-xs">
          <input type="checkbox" checked={showInactive} onChange={(e) => onToggleInactive(e.target.checked)} /> dropped/rejected
        </label>
      )}
      {isFilterActive(filter) && (
        <>
          {shown && <span className="text-xs text-zinc-500" aria-live="polite">{shown.matching} of {shown.total}</span>}
          <button type="button" onClick={() => onChange(EMPTY_FILTER)} className="text-xs text-indigo-600 underline dark:text-indigo-300">Clear</button>
        </>
      )}
      <div className="ml-auto flex overflow-hidden rounded-md border border-zinc-300 text-xs dark:border-zinc-700" role="group" aria-label="View">
        {(["graph", "list"] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={view === v}
            onClick={() => onView(v)}
            className={cx("px-2.5 py-1 capitalize", view === v ? "bg-indigo-600 text-white" : "hover:bg-zinc-100 dark:hover:bg-zinc-800")}
          >
            {v}
          </button>
        ))}
      </div>
    </div>
  );
}
