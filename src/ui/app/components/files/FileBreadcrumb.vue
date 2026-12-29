<script setup lang="ts">
const props = defineProps<{ dirPath: string }>();
defineEmits<{ (e: "navigate", path: string): void }>();

function segments(dirPath: string): Array<{ label: string; path: string }> {
  if (!dirPath || dirPath === ".") return [];
  return dirPath.split("/").map((label, i, parts) => ({
    label,
    path: parts.slice(0, i + 1).join("/"),
  }));
}
</script>

<template>
  <!-- id preserved: FP suite selects on #files-breadcrumb -->
  <div id="files-breadcrumb" class="files-breadcrumb">
    <button type="button" class="files-crumb-btn" @click="$emit('navigate', '.')">~</button>
    <template v-for="seg in segments(dirPath)" :key="seg.path">
      <span class="files-crumb-sep"> / </span>
      <button type="button" class="files-crumb-btn" @click="$emit('navigate', seg.path)">
        {{ seg.label }}
      </button>
    </template>
  </div>
</template>

<style scoped>
/* F5: raise breadcrumb segment buttons to 44px hit targets (D5) */
.files-crumb-btn {
  min-height: 44px;
  min-width: 44px;
  padding: 0 6px;
  /* inherit the existing .files-breadcrumb button appearance from styles.ts */
  border: none;
  background: transparent;
}
</style>
