<script setup lang="ts">
const props = defineProps<{
  branches: string[];
  headBranch: string;
  selectedBranch: string;
  rootLabel: string;
  hasRepo: boolean;
}>();
defineEmits<{ (e: "change", branch: string): void }>();
</script>

<template>
  <!-- id preserved: FP suite and @container files-panel rules select on it -->
  <select
    id="files-branch-select"
    class="files-branch-select"
    :title="rootLabel ? 'Repo: ' + rootLabel : 'Branch'"
    :hidden="!hasRepo"
    :value="selectedBranch"
    @change="$emit('change', ($event.target as HTMLSelectElement).value)"
  >
    <!-- synthetic entry when the persisted branch is absent from the current list -->
    <option
      v-if="selectedBranch && !branches.includes(selectedBranch)"
      :value="selectedBranch"
    >{{ selectedBranch }}</option>
    <option
      v-for="b in branches"
      :key="b"
      :value="b"
    >{{ b === headBranch ? b + ' (current)' : b }}</option>
  </select>
</template>
