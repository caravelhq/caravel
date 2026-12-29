import { defineStore } from "pinia";
import { ref, watch } from "vue";

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
  isSymlink?: boolean;
  fromGit?: boolean;
}

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem("files." + key);
    if (v === null) return fallback;
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown): void {
  try { localStorage.setItem("files." + key, JSON.stringify(value)); } catch {}
}

export const useFilesStore = defineStore("files", () => {
  // Persisted state — restored from localStorage on boot.
  const currentDir = ref<string>(load<string>("currentDir", "."));
  const selectedBranch = ref<string>(load<string>("selectedBranch", ""));
  const loaded = ref<boolean>(false);

  watch(currentDir, (v) => save("currentDir", v));
  watch(selectedBranch, (v) => save("selectedBranch", v));

  // Runtime state — rebuilt on every mount.
  const entries = ref<FileEntry[]>([]);
  const loading = ref<boolean>(false);
  const error = ref<string | null>(null);
  const branches = ref<string[]>([]);
  const headBranch = ref<string>("");
  const activeRepoRoot = ref<string>(".");
  const rootLabel = ref<string>("");
  const hasRepo = ref<boolean>(false);

  async function loadDirectory(dirPath: string): Promise<void> {
    currentDir.value = dirPath || ".";
    loading.value = true;
    error.value = null;
    entries.value = [];
    try {
      let url = "/api/files/list?path=" + encodeURIComponent(currentDir.value);
      if (selectedBranch.value) url += "&branch=" + encodeURIComponent(selectedBranch.value);
      const res = await fetch(url);
      const data = await res.json() as {
        ok: boolean; error?: string;
        entries: FileEntry[]; hasRepo: boolean;
        current?: string; root?: string; rootLabel?: string;
      };
      if (!data.ok) throw new Error(data.error || "failed");
      if (data.root && data.root !== activeRepoRoot.value) {
        // Navigated into a different git repo — reset branch selection so the
        // new repo's HEAD is used rather than the previous repo's persisted branch.
        activeRepoRoot.value = data.root;
        selectedBranch.value = "";
      }
      hasRepo.value = !!data.hasRepo;
      headBranch.value = data.current || "";
      entries.value = data.entries;
    } catch (err) {
      error.value = String(err instanceof Error ? err.message : err);
    } finally {
      loading.value = false;
    }
  }

  async function refreshBranches(): Promise<void> {
    try {
      const res = await fetch(
        "/api/git/branches?path=" + encodeURIComponent(currentDir.value || ".")
      );
      const data = await res.json() as {
        ok: boolean; hasRepo: boolean;
        branches?: string[]; current?: string;
        root?: string; rootLabel?: string;
      };
      if (!data.ok) {
        hasRepo.value = false;
        branches.value = [];
        selectedBranch.value = "";
        headBranch.value = "";
        return;
      }
      const hasR = data.hasRepo !== false && (data.branches || []).length > 0;
      hasRepo.value = hasR;
      if (hasR) {
        if (data.root) activeRepoRoot.value = data.root;
        if (data.rootLabel) rootLabel.value = data.rootLabel;
        headBranch.value = data.current || "";
        branches.value = data.branches || [];
        if (!selectedBranch.value) selectedBranch.value = headBranch.value;
      } else {
        branches.value = [];
        selectedBranch.value = "";
        headBranch.value = "";
      }
    } catch {
      hasRepo.value = false;
      branches.value = [];
    }
  }

  return {
    currentDir, selectedBranch, loaded,
    entries, loading, error,
    branches, headBranch, activeRepoRoot, rootLabel, hasRepo,
    loadDirectory, refreshBranches,
  };
});
