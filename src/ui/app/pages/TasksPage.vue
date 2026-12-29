<template>
  <div id="tasks-panel" class="tasks-panel">
    <div class="tasks-view-tabs" id="tasks-view-tabs" role="tablist" aria-label="Open panel view">
      <button
        type="button"
        class="tasks-view-tab"
        :class="{ 'is-active': tasksStore.view === 'projects' }"
        data-view="projects"
        role="tab"
        :aria-selected="tasksStore.view === 'projects' ? 'true' : 'false'"
        @click="setView('projects')"
      >Projects</button>
      <button
        type="button"
        class="tasks-view-tab"
        :class="{ 'is-active': tasksStore.view === 'all' }"
        data-view="all"
        role="tab"
        :aria-selected="tasksStore.view === 'all' ? 'true' : 'false'"
        @click="setView('all')"
      >Tasks</button>
      <button
        type="button"
        class="tasks-view-tab"
        :class="{ 'is-active': tasksStore.view === 'chats' }"
        data-view="chats"
        role="tab"
        :aria-selected="tasksStore.view === 'chats' ? 'true' : 'false'"
        @click="setView('chats')"
      >Chats</button>
    </div>
    <div v-if="tasksStore.view !== 'chats'" class="tasks-toolbar">
      <div class="tasks-filter-chips" id="tasks-filter-chips" role="tablist" aria-label="Filter tasks by status">
        <button type="button" class="tasks-filter-chip" :class="{ 'is-active': tasksStore.filter === 'all' }" data-filter="all" @click="tasksStore.filter = 'all'">All</button>
        <button type="button" class="tasks-filter-chip" :class="{ 'is-active': tasksStore.filter === 'open' }" data-filter="open" @click="tasksStore.filter = 'open'">Open</button>
        <button type="button" class="tasks-filter-chip" :class="{ 'is-active': tasksStore.filter === 'waiting' }" data-filter="waiting" @click="tasksStore.filter = 'waiting'">Waiting</button>
        <button type="button" class="tasks-filter-chip" :class="{ 'is-active': tasksStore.filter === 'done' }" data-filter="done" @click="tasksStore.filter = 'done'">Done</button>
        <button type="button" class="tasks-filter-chip" :class="{ 'is-active': tasksStore.filter === 'failed' }" data-filter="failed" @click="tasksStore.filter = 'failed'">Failed</button>
      </div>
      <div class="tasks-toolbar-right">
        <button id="tasks-new-btn" class="tasks-toolbar-btn" type="button" title="Create a new task" @click="nt.open()">+ New</button>
        <button id="tasks-refresh" class="tasks-toolbar-btn" type="button" title="Refresh" aria-label="Refresh" @click="refresh">↻</button>
      </div>
    </div>
    <div class="tasks-sidebar" id="tasks-sidebar">
      <TaskPickerTree v-if="tasksStore.view !== 'chats'" />
      <ChatPicker
        v-else
        active-chat-id=""
        @open="onChatOpen"
        @new="onChatNew"
        @rename="onChatRename"
        @resync="onChatResync"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { watch } from "vue";
import { useTasksStore } from "../stores/tasks";
import { useProjectsStore } from "../stores/projects";
import { useAttentionStore } from "../stores/attention";
import { useNewTaskStore } from "../stores/newTask";
import { useWorkspaceStore } from "../stores/workspace";
import { useResource } from "../composables/useResource";
import { tasksListSpec } from "../workspace/labels";
import TaskPickerTree from "../components/tasks/TaskPickerTree.vue";
import ChatPicker from "../components/chat/ChatPicker.vue";
import type { TaskRow } from "../stores/tasks";

const tasksStore = useTasksStore();
const projectsStore = useProjectsStore();
const attentionStore = useAttentionStore();
const nt = useNewTaskStore();
const ws = useWorkspaceStore();

// M2 / F4: use useResource with keepAliveAware so binds and unbinds track KeepAlive
// activate/deactivate rather than mount/unmount. The double-unbind guard in the
// composable (Phase 6 step 2) makes this safe even when LRU eviction or group
// unmount calls both onDeactivated and onBeforeUnmount on the same instance.
const { entry: tasksListEntry } = useResource("tasks:list", tasksListSpec, { keepAliveAware: true });
const { entry: attentionEntry } = useResource("attention", {
  topics: ["attention", "tasks"],
  fetch: () => attentionStore.fetch().then(() => attentionStore.tiers),
}, { keepAliveAware: true });

// Mirror the live entry into the tasks store cache. Component-scoped watch stays alive
// while deactivated (harmless — entry stops updating once unbound) and correct on
// reactivation (rebind → refetch → watch fires).
watch(
  () => tasksListEntry.value?.data,
  (data) => {
    if (Array.isArray(data)) {
      tasksStore.cache = data as TaskRow[];
      tasksStore.loaded = true;
    }
  },
  { immediate: true }
);

function setView(v: "projects" | "all" | "chats"): void {
  tasksStore.view = v;
  if (v === "projects") projectsStore.loadList();
}

function onChatOpen(chatId: string): void {
  ws.open({ kind: "chat", chatId });
}

function onChatNew(): void {
  const arr = new Uint8Array(12);
  crypto.getRandomValues(arr);
  const chatId = Array.from(arr).map((b) => b.toString(16).padStart(2, "0")).join("");
  ws.open({ kind: "chat", chatId });
}

async function onChatRename(chatId: string, name: string): Promise<void> {
  try {
    await fetch(`/api/chats/${encodeURIComponent(chatId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  } catch (_) {}
}

async function onChatResync(chatId: string): Promise<void> {
  try { await fetch(`/api/chats/${encodeURIComponent(chatId)}`); } catch (_) {}
}

function refresh(): void {
  // Force a fresh fetch outside the live cycle (button-initiated, not SSE-triggered).
  tasksListSpec.fetch().then((data) => {
    if (Array.isArray(data)) {
      tasksStore.cache = data as TaskRow[];
      tasksStore.loaded = true;
    }
  }).catch(() => {});
  if (tasksStore.view === "projects") {
    projectsStore.invalidateList();
    projectsStore.loadList();
  }
  attentionStore.fetch();
}

// Initial load if cache is cold (useResource handles freshness via SSE after bind).
if (!tasksStore.loaded) {
  tasksListSpec.fetch().then((data) => {
    if (Array.isArray(data)) {
      tasksStore.cache = data as TaskRow[];
      tasksStore.loaded = true;
    }
  }).catch(() => {});
}
if (tasksStore.view === "projects") projectsStore.loadList();

// attentionEntry is referenced only to keep the useResource binding active.
// The fetch side-effect updates attentionStore.tiers; nothing in this component reads the entry.
void attentionEntry;
</script>
