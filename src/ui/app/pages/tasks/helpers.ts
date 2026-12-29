// helpers.ts — shared utility functions for the Tasks page.
// Ported from client.js:4344–4440.

import type { TaskRow } from "../../stores/tasks";

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const diff = Math.max(0, Date.now() - t);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return mins + "m ago";
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + "h ago";
  return Math.floor(hrs / 24) + "d ago";
}

export function statusClass(status: string | null | undefined): string {
  if (!status) return "is-open";
  if (status === "open" || status === "claimed") return "is-open";
  if (status.indexOf("waiting:") === 0) return "is-waiting";
  if (status === "paused") return "is-paused";
  if (status === "done") return "is-done";
  if (status.indexOf("failed:") === 0 || status === "escalated") return "is-failed";
  return "is-open";
}

export function fmtDaysHours(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  if (days > 0) return days + "d " + hours + "h";
  return hours + "h " + Math.floor((seconds % 3600) / 60) + "m";
}

// countActiveDescendants: count open descendants for the close-cascade prompt.
export function countActiveDescendants(taskId: string, cache: TaskRow[]): number {
  if (!taskId || !cache.length) return 0;
  const byParent: Record<string, TaskRow[]> = {};
  for (const t of cache) {
    const p = (t.parent && t.parent !== "null") ? t.parent : null;
    if (!p) continue;
    (byParent[p] = byParent[p] || []).push(t);
  }
  const queue = [taskId];
  const seen: Record<string, boolean> = { [taskId]: true };
  let count = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const kid of byParent[cur] || []) {
      if (seen[kid.id]) continue;
      seen[kid.id] = true;
      if (!kid.closed || !kid.closed.status) count++;
      queue.push(kid.id);
    }
  }
  return count;
}

/**
 * WAL-149: the chat thread that belongs to a task.
 *
 * Worker sessions are keyed by the ROOT task id, not the leaf — every node in a
 * family (TSK-…-0004, TSK-…-0004.07, TSK-…-0004.07.02) resumes the same session,
 * which is what `multiAgentDispatch` means by "Same session thread
 * `task-<root>-<agent>` is resumed". So the envelope's Chat action has to strip
 * the dotted suffix or it opens a thread that has never existed.
 *
 * Returns null when either half is missing — the caller must not navigate to a
 * malformed thread id, which would silently create an empty chat.
 */
export function taskThreadId(taskId: string | null | undefined, agent: string | null | undefined): string | null {
  const id = String(taskId ?? "").trim();
  const who = String(agent ?? "").trim();
  if (!id || !who) return null;
  const root = id.split(".")[0];
  if (!root) return null;
  return `task-${root}-${who}`;
}
