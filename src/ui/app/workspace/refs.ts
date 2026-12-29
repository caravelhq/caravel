// Resource reference — the typed address for any tab in the workspace.
// Kinds registered in Phase 3: dashboard, file, report.
// envelope, project, chat registered in Phases 4–5.
// tasks, files registered in Phase 6 (promoted from legacy:tasks / legacy:files).
// report: kept in the union for URL parsing and old persisted-state migration; not registered.

export type ResourceRef =
  | { kind: "dashboard" }
  | { kind: "file"; path: string; branch?: string }
  | { kind: "report"; taskId: string; path?: string }
  | { kind: "envelope"; taskId: string }
  | { kind: "project"; slug: string }
  | { kind: "chat"; chatId: string }
  | { kind: "tasks" }
  | { kind: "files" };

export function refKey(ref: ResourceRef | undefined | null): string {
  if (!ref) return "";
  switch (ref.kind) {
    case "dashboard": return "dashboard";
    case "file": return ref.branch ? `file:${ref.path}@${ref.branch}` : `file:${ref.path}`;
    case "report": return `report:${ref.taskId}`;
    case "envelope": return `envelope:${ref.taskId}`;
    case "project": return `project:${ref.slug}`;
    case "chat": return `chat:${ref.chatId}`;
    case "tasks": return "tasks";
    case "files": return "files";
  }
}
