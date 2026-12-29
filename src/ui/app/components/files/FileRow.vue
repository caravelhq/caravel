<script setup lang="ts">
import { fileIcon, fmtSize } from "../../lib/highlight";
import type { FileEntry } from "../../stores/files";

const props = defineProps<{ entry: FileEntry }>();
const emit = defineEmits<{
  (e: "open", path: string, type: "file" | "directory"): void;
  (e: "throw-open", path: string): void;
}>();

function onDragStart(ev: DragEvent): void {
  if (!ev.dataTransfer) return;
  const ref = JSON.stringify({ kind: "file", path: props.entry.path });
  ev.dataTransfer.setData("application/x-caravel-ref", ref);
  ev.dataTransfer.setData("text/plain", props.entry.path);
  ev.dataTransfer.effectAllowed = "copy";
}
</script>

<template>
  <button
    type="button"
    class="files-item"
    :data-path="entry.path"
    :data-type="entry.type"
    :draggable="entry.type === 'file' ? true : undefined"
    @click="emit('open', entry.path, entry.type)"
    @dragstart="onDragStart"
  >
    <span class="files-item-icon">{{ fileIcon(entry) }}</span>
    <span class="files-item-name" :title="entry.isSymlink ? 'symlink' : undefined">
      {{ entry.name }}{{ entry.isSymlink ? ' ↗' : '' }}
    </span>
    <!-- Right-side group: size + ⇥ throw button, pushed to the row's right end -->
    <span v-if="entry.type === 'file'" class="files-item-right">
      <span v-if="entry.size != null" class="files-item-size">{{ fmtSize(entry.size) }}</span>
      <!-- ⇥ throw button: 44px hit area, 18px glyph (F5/D5) -->
      <button
        type="button"
        class="files-throw-btn"
        title="Open in other group"
        @click.stop="emit('throw-open', entry.path)"
      >⇥</button>
    </span>
  </button>
</template>

<style scoped>
/* Right-side group: size + throw button, pushed to the row's right edge */
.files-item-right {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  flex-shrink: 0;
}

/* Cancel the global margin-left:auto on .files-item-size that was designed for
   direct flex children of .files-item; here it lives inside the right wrapper */
:deep(.files-item-size) {
  margin-left: 0;
}

/* F5/D5: 44px hit area on the ⇥ throw button (glyph stays 18px). */
.files-throw-btn {
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

/* D5: row height trade-off — 36px on mobile for thumb-tappable targets, 28px above.
   A 44px row would cut visible rows from ~19 to ~12 at 360px. */
@media (max-width: 600px) {
  .files-item {
    min-height: 36px;
  }
}
</style>
