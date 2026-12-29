<script setup lang="ts">
import { onMounted, onActivated } from "vue";
import { useWorkspaceStore } from "../stores/workspace";
import { useFilesStore } from "../stores/files";
import FileBranchSelect from "../components/files/FileBranchSelect.vue";
import FileBreadcrumb from "../components/files/FileBreadcrumb.vue";
import FileRow from "../components/files/FileRow.vue";

const ws = useWorkspaceStore();
const files = useFilesStore();

function onBranchChange(branch: string): void {
  files.selectedBranch = branch;
  files.loadDirectory(files.currentDir);
}

function onNavigate(path: string): void {
  files.loadDirectory(path);
}

function onOpen(path: string, type: "file" | "directory"): void {
  if (type === "directory") {
    files.loadDirectory(path);
  } else {
    ws.open({ kind: "file", path }, { preview: true });
  }
}

function onThrowOpen(path: string): void {
  ws.open({ kind: "file", path }, { side: true });
}

onMounted(async () => {
  files.loaded = true;

  // F7: issue the directory listing and branch fetch in parallel. The listing
  // is requested immediately with the persisted selectedBranch (empty = HEAD).
  // Re-issue only if refreshBranches resolves a different branch (repo root
  // changed, resetting the selection), to avoid a redundant round-trip on the
  // common case where both fetches use the same HEAD.
  const branchBefore = files.selectedBranch;
  await Promise.all([
    files.loadDirectory(files.currentDir),
    files.refreshBranches(),
  ]);
  if (files.selectedBranch !== branchBefore) {
    await files.loadDirectory(files.currentDir);
  }
});

// M3: under KeepAlive (enabled in Phase 6 step 2), FilesPage is not remounted on tab switch —
// revalidate the directory listing on each activation so the picker reflects changes made by
// other agents while it was deactivated. No spinner reset: entries swap in place.
onActivated(() => { void files.loadDirectory(files.currentDir); });
</script>

<template>
  <div id="files-panel" class="files-panel">
    <div class="files-toolbar">
      <div class="files-toolbar-row files-toolbar-row-branch">
        <FileBranchSelect
          :branches="files.branches"
          :head-branch="files.headBranch"
          :selected-branch="files.selectedBranch"
          :root-label="files.rootLabel"
          :has-repo="files.hasRepo"
          @change="onBranchChange"
        />
      </div>
      <div class="files-toolbar-row files-toolbar-row-crumb">
        <FileBreadcrumb :dir-path="files.currentDir" @navigate="onNavigate" />
      </div>
    </div>
    <div class="files-list" id="files-list">
      <div v-if="files.loading" class="files-loading">Loading...</div>
      <div v-else-if="files.error" class="files-loading">Error: {{ files.error }}</div>
      <div v-else-if="files.entries.length === 0" class="files-loading">Empty directory</div>
      <FileRow
        v-else
        v-for="entry in files.entries"
        :key="entry.path"
        :entry="entry"
        @open="onOpen"
        @throw-open="onThrowOpen"
      />
    </div>
  </div>
</template>
