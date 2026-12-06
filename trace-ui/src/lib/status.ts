import type { NodeStatus } from "./types";

interface StatusStyle {
  label: string;
  /** Complete class strings only: Tailwind cannot see classes assembled at runtime. */
  badge: string;
  border: string;
  inactive: boolean;
}

export const STATUS: Record<NodeStatus, StatusStyle> = {
  proposed: {
    label: "Proposed",
    badge: "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300",
    border: "border-dashed border-amber-400 dark:border-amber-500/70",
    inactive: false,
  },
  approved: {
    label: "Approved",
    badge: "bg-sky-100 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300",
    border: "border-sky-300 dark:border-sky-500/60",
    inactive: false,
  },
  in_progress: {
    label: "In progress",
    badge: "bg-indigo-100 text-indigo-800 dark:bg-indigo-400/15 dark:text-indigo-300",
    border: "border-indigo-400 dark:border-indigo-400/70",
    inactive: false,
  },
  done: {
    label: "Done",
    badge: "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300",
    border: "border-emerald-400 dark:border-emerald-500/60",
    inactive: false,
  },
  dropped: {
    label: "Dropped",
    badge: "bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300",
    border: "border-zinc-300 dark:border-zinc-600",
    inactive: true,
  },
  superseded: {
    label: "Superseded",
    badge: "bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300",
    border: "border-zinc-300 dark:border-zinc-600",
    inactive: true,
  },
  rejected: {
    label: "Rejected",
    badge: "bg-rose-100 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300",
    border: "border-rose-300 dark:border-rose-500/50",
    inactive: true,
  },
};

export const KIND_LABEL = { explicit: "explicit", implicit: "implicit", constraint: "constraint" } as const;
export const ATTRIBUTION_LABEL = { declared: "declared", active: "active node", unattributed: "no node" } as const;
