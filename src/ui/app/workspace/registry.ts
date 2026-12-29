// Component registry: maps ResourceRef.kind → view component.
// report: retired as a tab kind in Phase 3.2 step 5; kept in refs.ts for URL parsing only.
// legacy: deleted in Phase 6 step 2; tasks:/files: are the first-class replacements.

import type { Component } from "vue";
import ChatView from "../views/ChatView.vue";
import DashboardView from "../views/DashboardView.vue";
import EnvelopeView from "../views/EnvelopeView.vue";
import FileView from "../views/FileView.vue";
import FilesPage from "../pages/FilesPage.vue";
import ProjectView from "../views/ProjectView.vue";
import TasksPage from "../pages/TasksPage.vue";
import type { ResourceRef } from "./refs";

const registry: Partial<Record<ResourceRef["kind"], Component>> = {
  chat: ChatView,
  dashboard: DashboardView,
  envelope: EnvelopeView,
  file: FileView,
  files: FilesPage,
  project: ProjectView,
  tasks: TasksPage,
};

export function getViewComponent(kind: ResourceRef["kind"]): Component | null {
  return registry[kind] ?? null;
}
