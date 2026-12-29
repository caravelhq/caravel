// Form-based task dispatch — used by the dashboard's "new task" UI to create
// a task envelope without going through Alice in chat. Same effect as
// `node .claude/skills/task/script/task.mjs new` but in-process so the daemon
// can react immediately and surface validation errors back to the form.

import { mkdir, readdir, readFile, rename, unlink, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import { loadChat } from "./chats";
import { abortInflightWorker, loadGraph, detectCycles } from "../../multiAgent";
import { listAgentNamesSync } from "../../agents";
import { inferProjectFromContext, readParentProject as _readParentProject } from "../../projectUtils";
import { loadTemplate, saveTemplate } from "./templateYaml";
import { nextCronMatch } from "../../cron";
import {
  BUCKETS as ALL_BUCKETS_SCHEMA,
  GRAPH_SCAN_BUCKETS,
  REPORT_FILE_BUCKETS,
  LIVE_TASK_BUCKETS,
} from "../../envelope/schema";

const PROJECT_DIR = process.cwd();
const AGENTS_DIR = join(PROJECT_DIR, "agents");

// Roster is derived from disk (agents/<name>/agent.json), same as knownAgents()
// in multiAgent.ts. Adding an agent needs no code change here — this fixes the
// drift that rejected fabio (and would reject enco/jess) with "unknown target
// agent" while the runner itself accepted them.
function knownAgents(): string[] {
  return listAgentNamesSync();
}
const KNOWN_KINDS = ["research", "code", "review", "summarise", "decide", "other"];
const KNOWN_PRIORITIES = ["P0", "P1", "P2", "P3"]; // used by createScheduledTemplate only

interface CreateTaskInput {
  to?: string;
  from?: string;
  parent?: string | null;
  reply_to?: string;
  kind?: string;
  headline?: string;
  brief?: string;
  output_format?: string;
  context?: string[];
  needs?: string[];
  after?: string[];
  budget?: { max_turns?: number; max_subagents?: number; max_usd?: number | null };
  chat_id?: string | null;
  auto_resume?: boolean;
  // Optional explicit project tag. When omitted, the runner's reader
  // auto-infers from `context:` paths at read time. Set when you know
  // the project but the context paths don't point at the folder
  // (e.g. retro-creating an envelope or a cross-project lift).
  project?: string | null;
  // Belt-and-braces recurring identity. Scheduler sets this when spawning
  // from a template so the task listing can mark the row recurring: true.
  // Instances already carry parent: <templateId>; this is redundant but
  // makes the check in listTasks a single field read.
  recurring_template?: string;
}

export type CreateTaskResult =
  | { ok: true; id: string; path: string }
  | { ok: false; error: string };

function todayPrefix(): string {
  const d = new Date();
  return `TSK-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}-`;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Single-level decimal sub-task scheme: a task with a parent gets
// `{root}.NN` (zero-padded 2 digits) where `root` is the parent's top-level
// id (everything before the first `.`) and NN is the next unused integer
// suffix among existing children of that root. This keeps orchestration trees
// readable — grandchildren become siblings rather than nested deeper:
//   TSK-2026-05-04-0001 → TSK-2026-05-04-0001.01, .02, .03, ...
// Top-level tasks (no parent) keep the flat date-prefixed counter.
async function nextTaskId(parent: string | null): Promise<string> {
  // Reserve ids from EVERY bucket an envelope can occupy, including `archived`
  // and `scheduled` (swept-off / template envelopes) and `paused` + `blocked`
  // (added by WAL-76 / WAL-72). A bucket missing here is not a display gap —
  // its ids become invisible to the allocator and get REISSUED. That is how
  // TSK-2026-07-08-0001.08 was handed to jess on 2026-09-04 while alice
  // already held a paused continuation with the same id.
  const SCAN_DIRS = ALL_BUCKETS_SCHEMA;

  if (parent) {
    const root = parent.split(".")[0]!;
    const childRe = new RegExp(`^${escapeRegex(root)}\\.(\\d+)\\.yaml$`);
    let maxN = 0;
    for (const a of knownAgents()) {
      for (const sub of SCAN_DIRS) {
        const dir = join(AGENTS_DIR, a, "tasks", sub);
        if (!existsSync(dir)) continue;
        const entries = await readdir(dir).catch(() => [] as string[]);
        for (const e of entries) {
          const m = childRe.exec(e);
          if (!m) continue;
          const n = Number.parseInt(m[1] ?? "", 10);
          if (Number.isFinite(n) && n > maxN) maxN = n;
        }
      }
    }
    return `${root}.${String(maxN + 1).padStart(2, "0")}`;
  }

  const prefix = todayPrefix();
  let maxN = 0;
  for (const a of knownAgents()) {
    for (const sub of SCAN_DIRS) {
      const dir = join(AGENTS_DIR, a, "tasks", sub);
      if (!existsSync(dir)) continue;
      const entries = await readdir(dir).catch(() => [] as string[]);
      for (const e of entries) {
        if (!e.startsWith(prefix) || !e.endsWith(".yaml")) continue;
        const tail = e.slice(prefix.length, -5);
        // Skip child ids (contain a dot before .yaml) — those belong to the
        // sub-task counter, not the top-level one.
        if (tail.includes(".")) continue;
        const n = Number.parseInt(tail, 10);
        if (Number.isFinite(n) && n > maxN) maxN = n;
      }
    }
  }
  return prefix + String(maxN + 1).padStart(4, "0");
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? prefix + line : line))
    .join("\n");
}

// inferProjectFromContext and readParentProject live in src/projectUtils.ts so
// both this module and multiAgent.ts (the runner) can share the same
// implementation without a circular import (multiAgentDispatch already imports
// loadGraph/detectCycles from multiAgent). Re-exported here as-is; the import
// at the top of this file is the single source of truth.
export { inferProjectFromContext };

function yamlEscape(value: string): string {
  return JSON.stringify(value);
}

async function appendJournal(agent: string, entry: Record<string, unknown>): Promise<void> {
  const path = join(AGENTS_DIR, agent, "tasks", "journal.ndjson");
  await mkdir(join(AGENTS_DIR, agent, "tasks"), { recursive: true });
  await writeFile(path, JSON.stringify(entry) + "\n", { flag: "a" });
}

export async function createTask(input: CreateTaskInput): Promise<CreateTaskResult> {
  const to = (input.to ?? "").trim();
  const from = (input.from ?? "user").trim() || "user";
  const kind = (input.kind ?? "other").trim();
  const brief = (input.brief ?? "").trim();
  const outputFormat = (input.output_format ?? "").trim();
  const replyTo = (input.reply_to ?? from).trim() || from;
  const parent = input.parent && input.parent !== "null" ? String(input.parent).trim() : null;
  const context = Array.isArray(input.context) ? input.context.map((c) => String(c).trim()).filter(Boolean) : [];
  // WAL-63 Phase 3: project resolution. Three input states to honour:
  //   undefined / ""  → infer from context (auto)
  //   null            → explicit "no project" — leave the field absent
  //   "<slug>"        → use that exact slug
  // Matches the dashboard dropdown's "(auto)" / "(none)" / "<slug>" UX.
  let project: string | null = null;
  if (input.project === null) {
    project = null;
  } else {
    const trimmed = (input.project ?? "").trim();
    if (trimmed) {
      project = trimmed;
    } else {
      project = inferProjectFromContext(context);
      // Inherit the parent task's project when context inference came up
      // empty — a sub-task belongs to its parent's project rather than
      // "unknown". Only when the caller didn't explicitly pass null ("none").
      if (!project && parent) {
        project = await readParentProject(parent);
      }
    }
  }

  const headline = (input.headline ?? "").trim();

  const needsRaw = Array.isArray(input.needs) ? input.needs.map((s) => String(s).trim()).filter(Boolean) : [];
  const afterRaw = Array.isArray(input.after) ? input.after.map((s) => String(s).trim()).filter(Boolean) : [];

  if (!knownAgents().includes(to)) return { ok: false, error: `unknown target agent: ${to || "(empty)"}` };
  if (!KNOWN_KINDS.includes(kind)) return { ok: false, error: `unknown kind: ${kind}` };
  if (!headline) return { ok: false, error: "headline is required (≤10 words)" };
  const headlineWords = headline.split(/\s+/).filter(Boolean).length;
  if (headlineWords > 10) return { ok: false, error: `headline too long (${headlineWords} words; max 10)` };
  if (!brief) return { ok: false, error: "brief is required" };
  if ((kind === "code" || kind === "review" || kind === "summarise") && !outputFormat) {
    return { ok: false, error: `output_format is required for kind=${kind}` };
  }

  const id = await nextTaskId(parent);

  // Edge validation: self-reference, dangling id, cycle. Runs loadGraph to
  // get the current corpus, inserts a synthetic node for this candidate, then
  // calls detectCycles. loadGraph's reconcile pass mutates continuation
  // envelopes — those are the runner's own writes, equivalent to a tick, and
  // acceptable at dispatch frequency (~645 files, low hundreds of ms).
  const allEdges = [...needsRaw, ...afterRaw];
  if (allEdges.length > 0) {
    for (const depId of allEdges) {
      if (depId === id) return { ok: false, error: `self-reference: ${depId}` };
    }
    const graph = await loadGraph(AGENTS_DIR, knownAgents());
    for (const depId of needsRaw) {
      // An archived task is a valid (immediately-satisfied) dep; non-existent is not.
      if (!graph.nodes.has(depId)) {
        return { ok: false, error: `dangling needs: reference — task ${depId} does not exist` };
      }
    }
    for (const depId of afterRaw) {
      if (!graph.nodes.has(depId)) {
        return { ok: false, error: `dangling after: reference — task ${depId} does not exist` };
      }
    }
    // Insert synthetic candidate node, then cycle-check.
    graph.nodes.set(id, {
      id, owner: to, rawStatus: "open", bucket: "open",
      isDone: false, isFailed: false, isTerminal: false,
      needs: needsRaw, after: afterRaw, to, parent: parent ?? null,
      reply_to: null, kind, leaseHolder: null,
    });
    const cycles = detectCycles(graph.nodes);
    graph.nodes.delete(id);
    if (cycles.length > 0) {
      const c = cycles[0]!;
      return { ok: false, error: `cycle: ${c.problem}` };
    }
  }
  const now = new Date().toISOString();

  const budget = {
    max_turns: input.budget?.max_turns ?? (kind === "code" ? 50 : kind === "decide" ? 10 : 30),
    max_subagents: input.budget?.max_subagents ?? 0,
    max_usd: input.budget?.max_usd ?? null,
  };

  // Stamp the originating chat's metadata onto the envelope so the dashboard
  // can show "from chat <name> · <preview>" without an extra fetch round-trip
  // and so the runner has enough info to post status updates with full
  // context. Best-effort: if the chat lookup fails we still record chat_id.
  const dispatchLines: string[] = [];
  if (input.chat_id) {
    dispatchLines.push(`dispatch:`);
    dispatchLines.push(`  chat_id: ${input.chat_id}`);
    dispatchLines.push(`  chat_ts: ${now}`);
    try {
      const chat = await loadChat(input.chat_id);
      if (chat) {
        if (chat.name) dispatchLines.push(`  chat_name: ${yamlEscape(chat.name)}`);
        if (chat.preview) dispatchLines.push(`  chat_preview: ${yamlEscape(chat.preview)}`);
        if (chat.agentId) dispatchLines.push(`  chat_agent: ${yamlEscape(chat.agentId)}`);
      }
    } catch {
      // Lookup failure is non-fatal — proceed with chat_id only.
    }
    if (input.auto_resume === false) dispatchLines.push(`  auto_resume: false`);
  }

  const contextBlock = context.length === 0
    ? `context: []`
    : `context:\n${context.map((c) => `  - ${c}`).join("\n")}`;

  const yaml = [
    `id: ${id}`,
    // Quote the headline — an unquoted colon ("Follow-on: X") makes the
    // envelope unparseable to js-yaml and the task goes invisible in the UI.
    `headline: ${yamlEscape(headline)}`,
    `created: ${now}`,
    `updated: ${now}`,
    ``,
    `from: ${from}`,
    `to: ${to}`,
    `parent: ${parent ?? "null"}`,
    `reply_to: ${replyTo}`,
    ``,
    `kind: ${kind}`,
    ...(project ? [`project: ${project}`] : []),
    ...(input.recurring_template ? [`recurring_template: ${input.recurring_template}`] : []),
    `deadline: null`,
    ``,
    `budget:`,
    `  max_turns: ${budget.max_turns}`,
    `  max_subagents: ${budget.max_subagents}`,
    `  max_usd: ${budget.max_usd ?? "null"}`,
    ``,
    `brief: |`,
    indent(brief, "  "),
    ``,
    outputFormat
      ? `output_format: |\n${indent(outputFormat, "  ")}\n`
      : `output_format: ""`,
    ``,
    contextBlock,
    ...(needsRaw.length > 0 ? [`needs:\n${needsRaw.map((d) => `  - ${d}`).join("\n")}`] : []),
    ...(afterRaw.length > 0 ? [`after:\n${afterRaw.map((d) => `  - ${d}`).join("\n")}`] : []),
    ``,
    `status: open`,
    `lease:`,
    `  holder: null`,
    `  expires: null`,
    `history:`,
    `  - ts: ${now}`,
    `    from: null`,
    `    to: open`,
    `    by: ${from}`,
    `    note: ${yamlEscape("created via dashboard /api/tasks/new")}`,
    ``,
    `summary:`,
    `  brief: ""`,
    `  response: ""`,
    `report: ""`,
    ...(dispatchLines.length > 0 ? ["", ...dispatchLines] : []),
    ``,
  ].join("\n");

  const openDir = join(AGENTS_DIR, to, "tasks", "open");
  await mkdir(openDir, { recursive: true });
  const outPath = join(openDir, `${id}.yaml`);
  await writeFile(outPath, yaml);

  await appendJournal(to, {
    ts: now,
    id,
    status: "open",
    kind,
    from,
    to,
    parent,
    summary: "",
  });

  return { ok: true, id, path: outPath };
}

// === Close / Reopen (WAL-63 Phase 1) =======================================
//
// `closed` is the user-attention overlay on the envelope. It records that
// Kelly (or an automated rule on her behalf) has retired the task from the
// active inbox. Independent of the runner-owned `status` field — a closed
// task keeps whatever execution state it had when retired.
//
// The shape on disk is a top-level block:
//
//   closed:
//     status: closed | superseded | cancelled
//     at: <ISO-8601>
//     by: user | alice | runner | auto-on-next | auto-backfill | auto-backfill-archive
//     reason: "free-form note"
//
// Set to `null` (or omitted) means active. The dispatch writers below are the
// only path that mutates this field outside the backfill script and the
// runner's spawnNextTask / maybeCloseParentOnUserUnblock helpers.

export type ClosedStatus = "closed" | "superseded" | "cancelled";

export interface ClosedBlock {
  status: ClosedStatus;
  at: string;
  by: string;
  reason: string;
}

const TASK_BUCKETS = LIVE_TASK_BUCKETS;
type TaskBucket = (typeof TASK_BUCKETS)[number];

// Thin wrapper so callers in this module don't need to pass agentsDir/agents
// explicitly — they're already in scope here.
function readParentProject(parentId: string): Promise<string | null> {
  return _readParentProject(parentId, AGENTS_DIR, knownAgents());
}

// Strip any existing `closed:` field from the YAML. Handles three shapes:
//   single-line scalar (`closed: null`, `closed: foo`)
//   inline mapping (`closed: { status: closed, ... }`)
//   block mapping (`closed:\n  status: ...\n  at: ...`)
// Returns the cleaned YAML. Idempotent — no-op when the field is absent.
function stripClosedBlock(yaml: string): string {
  // Block-mapping form first (multi-line, indented children).
  let next = yaml.replace(/^closed:\s*\n(?:[ \t]+[^\n]*\n?)+/m, "");
  // Then single-line scalar / inline mapping. Match the rest of the line
  // including its trailing newline so we don't leave a blank line behind.
  next = next.replace(/^closed:[^\n]*\n/m, "");
  return next;
}

function formatClosedBlock(closed: ClosedBlock): string {
  return (
    "closed:\n" +
    `  status: ${closed.status}\n` +
    `  at: ${closed.at}\n` +
    `  by: ${closed.by}\n` +
    `  reason: ${yamlEscape(closed.reason)}\n`
  );
}

// Insert a `closed:` block (or `closed: null` when clearing) immediately
// after the top-level `status:` line. Stable placement keeps the envelope
// readable across re-writes. Falls back to appending at end-of-document
// when no `status:` line exists.
function setClosedField(yaml: string, closed: ClosedBlock | null): string {
  const cleaned = stripClosedBlock(yaml);
  const insertion = closed === null ? "closed: null\n" : formatClosedBlock(closed);
  const statusRe = /^status:[^\n]*\n/m;
  if (statusRe.test(cleaned)) {
    return cleaned.replace(statusRe, (m) => m + insertion);
  }
  return cleaned.trimEnd() + "\n" + insertion;
}

// Locate the envelope file for (agent, taskId) across the four runner-owned
// buckets. The 'archived' bucket is intentionally excluded — closing an
// already-archived task is meaningless; the file has already left the active
// directories.
async function locateActiveEnvelope(
  agent: string,
  taskId: string
): Promise<{ path: string; bucket: TaskBucket } | null> {
  for (const bucket of TASK_BUCKETS) {
    const p = join(AGENTS_DIR, agent, "tasks", bucket, `${taskId}.yaml`);
    if (existsSync(p)) return { path: p, bucket };
  }
  return null;
}

interface CloseTaskInput {
  agent: string;
  taskId: string;
  status?: ClosedStatus; // explicit override; otherwise inferred from runner status
  reason?: string;
  by?: string;           // default "user"
  cascade?: boolean;     // close all non-closed descendants too
}

export type CloseTaskResult =
  | { ok: true; id: string; closed: ClosedBlock; cascaded: string[] }
  | { ok: false; error: string };

// Close a task — write the `closed` block on the envelope. Refuses if the
// task is currently `claimed` (a worker is mid-turn; cancel via Abort, not
// Close). Returns the closed block actually written so the UI can echo it.
//
// Cascade walks the family tree (children of children of …) and closes any
// non-closed descendant with status `cancelled`, reason citing the parent
// closure. Stops at already-closed descendants — those stay as they were.
// No file moves — closing is a metadata flip, not an archival operation.
// The runner's sweepArchive picks closed envelopes up later based on age.
export async function closeTask(input: CloseTaskInput): Promise<CloseTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();

  if (!knownAgents().includes(agent)) {
    return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  }
  if (!/^TSK-/.test(taskId)) {
    return { ok: false, error: `invalid task id: ${taskId}` };
  }

  const loc = await locateActiveEnvelope(agent, taskId);
  if (!loc) {
    return { ok: false, error: `task ${taskId} not found in agents/${agent}/tasks/{open,waiting,done,failed}/` };
  }

  let yaml: string;
  try {
    yaml = await readFile(loc.path, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read envelope: ${String(err)}` };
  }

  const runnerStatus = (/^status:\s*(.*)$/m.exec(yaml)?.[1] ?? "").trim();
  if (runnerStatus === "claimed") {
    return { ok: false, error: "cannot close a claimed task — a worker is mid-turn. Wait for it to land or abort the lease." };
  }

  // If the envelope already carries a non-null closed block, this is a
  // re-close (idempotent). We still rewrite with the new metadata so the
  // history reflects who pushed the most recent close.
  const inferredStatus: ClosedStatus = input.status
    ? input.status
    : runnerStatus === "done"
      ? "closed"
      : "cancelled";

  const now = new Date().toISOString();
  const closed: ClosedBlock = {
    status: inferredStatus,
    at: now,
    by: (input.by ?? "user").trim() || "user",
    reason: (input.reason ?? "").trim(),
  };

  let nextYaml = setClosedField(yaml, closed);
  nextYaml = setUpdated(nextYaml, now);
  nextYaml = appendHistoryEntry(nextYaml, {
    ts: now,
    from: runnerStatus || loc.bucket,
    to: runnerStatus || loc.bucket,
    by: closed.by,
    note: `closed: ${closed.status}${closed.reason ? ` — ${closed.reason}` : ""}`,
  });
  await writeFile(loc.path, nextYaml);

  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status: runnerStatus || loc.bucket,
    transition: `closed:${closed.status}`,
    by: closed.by,
    note: closed.reason || `closed via dashboard`,
  });

  const cascaded: string[] = [];
  if (input.cascade) {
    const descendants = await collectActiveDescendants(taskId);
    for (const d of descendants) {
      try {
        const dYaml = await readFile(d.path, "utf-8");
        if (hasNonNullClosed(dYaml)) continue;
        const dStatus = (/^status:\s*(.*)$/m.exec(dYaml)?.[1] ?? "").trim();
        if (dStatus === "claimed") continue; // never bulldoze an in-flight worker
        const dClosed: ClosedBlock = {
          status: "cancelled",
          at: now,
          by: closed.by,
          reason: `cascade-cancelled by parent ${taskId} closure`,
        };
        let nextD = setClosedField(dYaml, dClosed);
        nextD = setUpdated(nextD, now);
        nextD = appendHistoryEntry(nextD, {
          ts: now,
          from: dStatus || d.bucket,
          to: dStatus || d.bucket,
          by: closed.by,
          note: dClosed.reason,
        });
        await writeFile(d.path, nextD);
        await appendJournal(d.agent, {
          ts: now,
          id: d.id,
          status: dStatus || d.bucket,
          transition: `closed:cancelled`,
          by: closed.by,
          note: dClosed.reason,
        });
        cascaded.push(d.id);
      } catch {
        // Skip descendants we can't read — they'll surface on the next pass.
      }
    }
  }

  return { ok: true, id: taskId, closed, cascaded };
}

interface AbortTaskInput {
  agent: string;
  taskId: string;
  reason?: string;
  by?: string;
}

export type AbortTaskResult =
  | { ok: true; id: string; mode: "signalled" | "stale" }
  | { ok: false; error: string };

// Abort a claimed task mid-flight. closeTask refuses claimed tasks because a
// worker is writing; this is the deliberate kill-the-worker path. It calls
// the runner's in-flight registry (same daemon process) to abort the
// worker's AbortController, which kills the spawned Claude process. The
// runner's runWorker then returns a failed:aborted directive and
// transitionToTerminal finalises the envelope (failed:aborted +
// closed:cancelled) — the runner stays the SOLE envelope writer, so there's
// no file-move race between us and the transition.
//
// Fallback: when no live worker is registered (stale claim — lease held but
// the process is gone, or a prior daemon owned it), we finalise the envelope
// here ourselves, mirroring the runner's terminal write so the end state is
// identical.
export async function abortTask(input: AbortTaskInput): Promise<AbortTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();
  const by = (input.by ?? "user").trim() || "user";
  const reason = (input.reason ?? "").trim();

  if (!knownAgents().includes(agent)) {
    return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  }
  if (!/^TSK-/.test(taskId)) {
    return { ok: false, error: `invalid task id: ${taskId}` };
  }

  const loc = await locateActiveEnvelope(agent, taskId);
  if (!loc) {
    return { ok: false, error: `task ${taskId} not found in agents/${agent}/tasks/{open,waiting,done,failed}/` };
  }

  let yaml: string;
  try {
    yaml = await readFile(loc.path, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read envelope: ${String(err)}` };
  }

  const runnerStatus = (/^status:\s*(.*)$/m.exec(yaml)?.[1] ?? "").trim();
  if (runnerStatus !== "claimed") {
    return {
      ok: false,
      error: `task ${taskId} is not claimed (status: ${runnerStatus || "?"}) — no live worker to abort. Use Close instead.`,
    };
  }

  // Preferred path: signal the live worker. We do NOT touch the envelope —
  // the runner's transition owns it from here.
  const signalled = abortInflightWorker(agent, taskId, reason, by);
  if (signalled) {
    return { ok: true, id: taskId, mode: "signalled" };
  }

  // Stale claim — finalise the envelope ourselves to match the runner's
  // terminal write: failed:aborted + closed:cancelled, lease released,
  // moved to failed/.
  const now = new Date().toISOString();
  let next = yaml;
  next = next.replace(/^status:[^\n]*\n/m, "status: failed:aborted\n");
  next = setClosedField(next, {
    status: "cancelled",
    at: now,
    by,
    reason: reason || "aborted via dashboard (stale claim — no live worker)",
  });
  // Release the lease so nothing treats the dead claim as live.
  next = next.replace(/^(lease:[\s\S]*?\n)( {2}holder:\s*.*)$/m, (_m, head) => `${head}  holder: null`);
  next = next.replace(/^(lease:[\s\S]*?\n[\s\S]*?\n)( {2}expires:\s*.*)$/m, (_m, head) => `${head}  expires: null`);
  next = setUpdated(next, now);
  next = appendHistoryEntry(next, {
    ts: now,
    from: "claimed",
    to: "failed:aborted",
    by,
    note: `aborted via dashboard (stale claim — no live worker)${reason ? ` — ${reason}` : ""}`,
  });

  const failedDir = join(AGENTS_DIR, agent, "tasks", "failed");
  await mkdir(failedDir, { recursive: true });
  const targetPath = join(failedDir, `${taskId}.yaml`);
  await writeFile(loc.path, next);
  if (loc.path !== targetPath) {
    try { await rename(loc.path, targetPath); } catch {}
  }
  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status: "failed:aborted",
    transition: "closed:cancelled",
    by,
    note: reason || "aborted via dashboard (stale claim)",
  });

  return { ok: true, id: taskId, mode: "stale" };
}

interface ReopenTaskInput {
  agent: string;
  taskId: string;
  by?: string;
}

export type ReopenTaskResult =
  | { ok: true; id: string; previousStatus: ClosedStatus | null }
  | { ok: false; error: string };

// Drop the `closed` block back to null. Appends a history entry referencing
// the prior closed.status so the audit trail is preserved. No file moves —
// reopen leaves the envelope in whatever bucket the runner had it in.
// The task becomes an active leaf again; if it was previously superseded by
// a Next child, Kelly can hit Next from the reopened task to spawn a fresh
// alternative line.
export async function reopenTask(input: ReopenTaskInput): Promise<ReopenTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();

  if (!knownAgents().includes(agent)) {
    return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  }
  if (!/^TSK-/.test(taskId)) {
    return { ok: false, error: `invalid task id: ${taskId}` };
  }

  const loc = await locateActiveEnvelope(agent, taskId);
  if (!loc) {
    return { ok: false, error: `task ${taskId} not found in agents/${agent}/tasks/{open,waiting,done,failed}/` };
  }

  let yaml: string;
  try {
    yaml = await readFile(loc.path, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read envelope: ${String(err)}` };
  }

  const previousStatus = extractClosedStatus(yaml);
  if (previousStatus === null) {
    return { ok: false, error: `task ${taskId} is not closed (closed.status is null)` };
  }

  const now = new Date().toISOString();
  const by = (input.by ?? "user").trim() || "user";
  const runnerStatus = (/^status:\s*(.*)$/m.exec(yaml)?.[1] ?? "").trim();

  let next = setClosedField(yaml, null);
  next = setUpdated(next, now);
  next = appendHistoryEntry(next, {
    ts: now,
    from: runnerStatus || loc.bucket,
    to: runnerStatus || loc.bucket,
    by,
    note: `reopened (previous closed.status was ${previousStatus})`,
  });
  await writeFile(loc.path, next);

  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status: runnerStatus || loc.bucket,
    transition: `reopened`,
    by,
    note: `previous closed.status was ${previousStatus}`,
  });

  return { ok: true, id: taskId, previousStatus: previousStatus as ClosedStatus };
}

// === Resume a paused task ===================================================
//
// Moves a `status: paused` envelope from tasks/paused/ back to the bucket
// recorded in `paused_from:`. If paused_from is `waiting:on:user`, it returns
// to tasks/waiting/; anything else (including `open`) returns to tasks/open/.
// The runner picks it up on the next tick.

export type ResumeTaskResult =
  | { ok: true; id: string; resumedTo: "open" | "waiting" }
  | { ok: false; error: string };

export async function resumeTask(input: {
  agent: string;
  taskId: string;
  by?: string;
}): Promise<ResumeTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();
  const by = (input.by ?? "user").trim() || "user";

  if (!knownAgents().includes(agent)) {
    return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  }
  if (!/^TSK-/.test(taskId)) {
    return { ok: false, error: `invalid task id: ${taskId}` };
  }

  const pausedPath = join(AGENTS_DIR, agent, "tasks", "paused", `${taskId}.yaml`);
  if (!existsSync(pausedPath)) {
    return { ok: false, error: `task ${taskId} not found in agents/${agent}/tasks/paused/` };
  }

  let yaml: string;
  try {
    yaml = await readFile(pausedPath, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read envelope: ${String(err)}` };
  }

  const currentStatus = (/^status:\s*(.*)$/m.exec(yaml)?.[1] ?? "").trim();
  if (currentStatus !== "paused") {
    return { ok: false, error: `task status is "${currentStatus}", not "paused"` };
  }

  // Determine the target bucket from paused_from. Default to open if absent.
  const pausedFrom = (/^paused_from:\s*(.*)$/m.exec(yaml)?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
  const resumeTo: "open" | "waiting" = pausedFrom === "waiting:on:user" ? "waiting" : "open";
  const resumeStatus = pausedFrom === "waiting:on:user" ? "waiting:on:user" : "open";

  const now = new Date().toISOString();
  const targetPath = join(AGENTS_DIR, agent, "tasks", resumeTo, `${taskId}.yaml`);

  let next = yaml;
  next = setStatus(next, resumeStatus);
  next = setUpdated(next, now);
  next = appendHistoryEntry(next, {
    ts: now,
    from: "paused",
    to: resumeStatus,
    by,
    note: `resumed from paused (paused_from: ${pausedFrom || "unknown"})`,
  });

  await mkdir(join(AGENTS_DIR, agent, "tasks", resumeTo), { recursive: true });
  await writeFile(targetPath, next);
  try {
    await unlink(pausedPath);
  } catch {}

  // Move any rendezvous .md alongside the envelope.
  const pausedMd = join(AGENTS_DIR, agent, "tasks", "paused", `${taskId}.md`);
  if (existsSync(pausedMd)) {
    try {
      await rename(pausedMd, join(AGENTS_DIR, agent, "tasks", resumeTo, `${taskId}.md`));
    } catch {}
  }

  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status: resumeStatus,
    transition: `paused→${resumeStatus}`,
    by,
    note: `resumed from paused`,
  });

  return { ok: true, id: taskId, resumedTo: resumeTo };
}

// Pull the `closed.status` value from an envelope's YAML, returning null
// when the field is absent or explicitly null. Used by reopenTask + cascade
// short-circuiting; not as strict as TaskRow parsing (no js-yaml dep).
function extractClosedStatus(yaml: string): string | null {
  const blockMatch = /^closed:\s*\n((?:[ \t]+[^\n]*\n?)+)/m.exec(yaml);
  if (blockMatch) {
    const sub = /^[ \t]+status:\s*(.*)$/m.exec(blockMatch[1] ?? "");
    if (!sub) return null;
    const v = sub[1].trim();
    if (!v || v === "null") return null;
    return v.replace(/^["']|["']$/g, "");
  }
  const inlineMatch = /^closed:[ \t]*(.*)$/m.exec(yaml);
  if (!inlineMatch) return null;
  const raw = inlineMatch[1].trim();
  if (!raw || raw === "null") return null;
  // Inline mapping form e.g. `closed: {status: closed, ...}` — pluck status.
  const mapMatch = /status:\s*([^,}\s]+)/.exec(raw);
  if (mapMatch) return mapMatch[1].replace(/^["']|["']$/g, "");
  return null;
}

function hasNonNullClosed(yaml: string): boolean {
  return extractClosedStatus(yaml) !== null;
}

// === Rename a task =========================================================
//
// Allows Kelly to edit the `headline:` of an existing envelope from the
// dashboard. Refuses while the task is `status: claimed` — same constraint
// as Close, since a worker mid-turn might have the headline in scope.
//
// Headline-only by design — the id, parent, agent, status, etc. stay
// fixed. The rename writes the new headline, bumps `updated:`, and
// appends a history entry so the prior title is recoverable from the
// audit trail.

export type RenameTaskInput = {
  agent: string;
  taskId: string;
  headline: string;
};

export type RenameTaskResult =
  | { ok: true; id: string; path: string; previous: string }
  | { ok: false; error: string };

export async function renameTask(input: RenameTaskInput): Promise<RenameTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();
  const headline = (input.headline ?? "").trim();

  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  if (!/^TSK-/.test(taskId)) return { ok: false, error: `invalid task id: ${taskId}` };
  if (!headline) return { ok: false, error: "headline is required" };
  const wordCount = headline.split(/\s+/).filter(Boolean).length;
  if (wordCount > 14) return { ok: false, error: `headline too long (${wordCount} words; soft cap 14)` };
  if (headline.length > 200) return { ok: false, error: "headline too long (200 char hard cap)" };

  // Locate envelope across all active + archived buckets so closed tasks
  // (and even archived) can be renamed.
  const buckets = GRAPH_SCAN_BUCKETS;
  let path: string | null = null;
  let bucket: (typeof buckets)[number] | null = null;
  for (const b of buckets) {
    const p = join(AGENTS_DIR, agent, "tasks", b, `${taskId}.yaml`);
    if (existsSync(p)) { path = p; bucket = b; break; }
  }
  if (!path || !bucket) {
    return { ok: false, error: `task ${taskId} not in any bucket for ${agent}` };
  }

  let yaml: string;
  try { yaml = await readFile(path, "utf-8"); }
  catch (err) { return { ok: false, error: `failed to read envelope: ${String(err)}` }; }

  const status = (/^status:\s*(.*)$/m.exec(yaml)?.[1] ?? "").trim();
  if (status === "claimed") {
    return { ok: false, error: `task is currently claimed by a worker — wait for it to land before renaming` };
  }

  // js-yaml-safe value: wrap in double quotes when it has any character
  // that would otherwise break a plain scalar. Keep it bare otherwise so
  // unmodified envelopes stay readable.
  const previousMatch = /^headline:\s*(.*)$/m.exec(yaml);
  const previous = previousMatch ? previousMatch[1].trim().replace(/^["']|["']$/g, "") : "";
  const escapedNew = /[:#&*!|>'"%@`,\[\]{}?]/.test(headline)
    ? JSON.stringify(headline)
    : headline;

  const now = new Date().toISOString();
  let next: string;
  if (previousMatch) {
    next = yaml.replace(/^headline:\s*.*$/m, `headline: ${escapedNew}`);
  } else {
    // Defensive: insert after id: if headline is somehow missing.
    next = yaml.replace(/^(id:\s.*)$/m, `$1\nheadline: ${escapedNew}`);
  }
  next = next.replace(/^updated:\s*.*$/m, `updated: ${now}`);
  next = appendHistoryEntry(next, {
    ts: now,
    from: status || bucket,
    to: status || bucket,
    by: "user",
    note: `renamed from ${JSON.stringify(previous)} to ${JSON.stringify(headline)}`,
  });

  await writeFile(path, next);
  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status,
    transition: "renamed",
    by: "user",
    note: `headline: ${previous} → ${headline}`,
  });

  return { ok: true, id: taskId, path, previous };
}

// Collect every descendant of `rootId` across all agents' active buckets.
// Iterative BFS — handles arbitrarily deep nesting but in practice the
// dispatch service flattens to one level (TSK-X.NN). Returns each match
// with agent/bucket/path so closeTask can rewrite it.
interface DescendantHit {
  id: string;
  agent: string;
  bucket: TaskBucket;
  path: string;
}

async function collectActiveDescendants(rootId: string): Promise<DescendantHit[]> {
  // Index every active envelope by id once, with its parent pointer. Cheap
  // because the active buckets are small and BFS keeps the search bounded.
  const index: Array<{ id: string; parent: string | null; agent: string; bucket: TaskBucket; path: string }> = [];
  for (const agent of knownAgents()) {
    for (const bucket of TASK_BUCKETS) {
      const dir = join(AGENTS_DIR, agent, "tasks", bucket);
      if (!existsSync(dir)) continue;
      const entries = await readdir(dir).catch(() => [] as string[]);
      for (const fname of entries) {
        if (!fname.endsWith(".yaml")) continue;
        const id = fname.replace(/\.yaml$/, "");
        const path = join(dir, fname);
        let content: string;
        try {
          content = await readFile(path, "utf-8");
        } catch {
          continue;
        }
        const parentMatch = /^parent:\s*(.*)$/m.exec(content);
        const parentRaw = parentMatch ? parentMatch[1].trim() : "";
        const parent = parentRaw && parentRaw !== "null" ? parentRaw : null;
        index.push({ id, parent, agent, bucket, path });
      }
    }
  }

  const byParent = new Map<string, typeof index>();
  for (const entry of index) {
    if (!entry.parent) continue;
    const list = byParent.get(entry.parent);
    if (list) list.push(entry);
    else byParent.set(entry.parent, [entry]);
  }

  const out: DescendantHit[] = [];
  const queue: string[] = [rootId];
  const seen = new Set<string>([rootId]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const kids = byParent.get(cur) ?? [];
    for (const kid of kids) {
      if (seen.has(kid.id)) continue;
      seen.add(kid.id);
      out.push({ id: kid.id, agent: kid.agent, bucket: kid.bucket, path: kid.path });
      queue.push(kid.id);
    }
  }
  return out;
}

// === Unblock waiting:on:user tasks ========================================
//
// When a worker emits <task-waiting on="user">, the runner parks the envelope
// in `agents/<agent>/tasks/waiting/<id>.yaml` with status `waiting:on:user`.
// Kelly resolves the block by typing a response in the dashboard task panel;
// we append it to the brief, flip status back to `open`, and move the file
// into `tasks/open/` so the runner re-claims on its next tick.

const HISTORY_RE = /^history:\s*\n((?:[ \t]+-[^\n]*\n(?:[ \t]+[^\n-][^\n]*\n)*)+)/m;
const BRIEF_BLOCK_RE = /^(brief:\s*\|[+-]?\s*\n)((?:[ \t]+.*\n?)*)/m;

function setStatus(yaml: string, status: string): string {
  return yaml.replace(/^status:\s*.*$/m, `status: ${status}`);
}

function setUpdated(yaml: string, ts: string): string {
  return yaml.replace(/^updated:\s*.*$/m, `updated: ${ts}`);
}

function appendHistoryEntry(
  yaml: string,
  entry: { ts: string; from: string; to: string; by: string; note: string }
): string {
  const block =
    `  - ts: ${entry.ts}\n` +
    `    from: ${entry.from}\n` +
    `    to: ${entry.to}\n` +
    `    by: ${entry.by}\n` +
    `    note: ${JSON.stringify(entry.note)}\n`;
  if (HISTORY_RE.test(yaml)) {
    return yaml.replace(HISTORY_RE, (match, items: string) => {
      // Insert after existing items, preserving any trailing blank line that
      // separates `history:` from the next top-level field.
      const trimmed = items.replace(/\n+$/, "\n");
      return `history:\n${trimmed}${block}`;
    });
  }
  if (/^history:.*$/m.test(yaml)) {
    return yaml.replace(/^history:.*$/m, () => `history:\n${block.trimEnd()}`);
  }
  return yaml + `\nhistory:\n${block}`;
}

function appendToBrief(yaml: string, addition: string): string {
  // Find the brief block scalar and append the addition (already indented).
  if (BRIEF_BLOCK_RE.test(yaml)) {
    return yaml.replace(BRIEF_BLOCK_RE, (match, header: string, body: string) => {
      const trimmed = body.replace(/\n+$/, "\n"); // collapse trailing blanks
      const indented = addition
        .split("\n")
        .map((l) => (l.length > 0 ? `  ${l}` : ""))
        .join("\n");
      return `${header}${trimmed}${indented}\n`;
    });
  }
  // No block-scalar brief — leave untouched (envelope is malformed).
  return yaml;
}

interface UnblockTaskInput {
  agent: string;
  taskId: string;
  response: string;
}

export type UnblockTaskResult =
  | { ok: true; id: string; path: string }
  | { ok: false; error: string };

const MAX_REVISITS = 5;

// Counts top-level entries in a `revisits:` block. Indented (4-space) lines
// belong to the previous entry's instruction body; only `  - ts:` rows count.
function countRevisits(yaml: string): number {
  const re = /^revisits:\s*\n((?:[ \t]+.*\n)+)/m;
  const m = re.exec(yaml);
  if (!m) return 0;
  const body = m[1];
  let count = 0;
  for (const line of body.split("\n")) {
    if (/^  - ts:/.test(line)) count += 1;
  }
  return count;
}

function appendRevisitEntry(yaml: string, entry: { ts: string; by: string; instruction: string }): string {
  const indented = entry.instruction
    .split("\n")
    .map((l) => (l.length > 0 ? `      ${l}` : ""))
    .join("\n");
  const block =
    `  - ts: ${entry.ts}\n` +
    `    by: ${entry.by}\n` +
    `    instruction: |\n` +
    `${indented}\n`;
  // Block-form header already present.
  if (/^revisits:[ \t]*\n/m.test(yaml) || /^revisits:[ \t]*$/m.test(yaml)) {
    return yaml.replace(/^revisits:[ \t]*\n?/m, (m) => m + block);
  }
  // Inline (`revisits: []` / `revisits: null`) — replace with block form.
  if (/^revisits:.*$/m.test(yaml)) {
    return yaml.replace(/^revisits:.*$/m, () => `revisits:\n${block.trimEnd()}`);
  }
  // Field absent — splice it just before the dispatch block (if present) or
  // append at end. Prefer "before dispatch:" so the order matches the schema.
  if (/^dispatch:/m.test(yaml)) {
    return yaml.replace(/^dispatch:/m, () => `revisits:\n${block.trimEnd()}\n\ndispatch:`);
  }
  return yaml.trimEnd() + `\n\nrevisits:\n${block}`;
}

interface RevisitTaskInput {
  agent: string;
  taskId: string;
  instruction: string;
}

export type RevisitTaskResult =
  | { ok: true; id: string; path: string; revisitCount: number }
  | { ok: false; error: string; code?: "cap" };

// Re-open a `done` or `failed` task with a follow-up instruction. Mirrors
// `unblockTask()` but the source bucket is done/ or failed/, the original
// brief is left untouched, and the new instruction is appended to a parallel
// `revisits:` array. Capped at MAX_REVISITS — past that, scope has drifted
// and the caller should use createTask({ parent: oldId, ... }) to spawn a
// child task instead.
export async function revisitTask(input: RevisitTaskInput): Promise<RevisitTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();
  const instruction = (input.instruction ?? "").trim();

  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  if (!/^TSK-/.test(taskId)) return { ok: false, error: `invalid task id: ${taskId}` };
  if (!instruction) return { ok: false, error: "instruction is required" };

  const donePath = join(AGENTS_DIR, agent, "tasks", "done", `${taskId}.yaml`);
  const failedPath = join(AGENTS_DIR, agent, "tasks", "failed", `${taskId}.yaml`);
  const openPath = join(AGENTS_DIR, agent, "tasks", "open", `${taskId}.yaml`);

  let sourcePath: string;
  let sourceBucket: "done" | "failed";
  if (existsSync(donePath)) {
    sourcePath = donePath;
    sourceBucket = "done";
  } else if (existsSync(failedPath)) {
    sourcePath = failedPath;
    sourceBucket = "failed";
  } else {
    return { ok: false, error: `task ${taskId} is not in agents/${agent}/tasks/{done,failed}/` };
  }

  let yaml: string;
  try {
    yaml = await readFile(sourcePath, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read envelope: ${String(err)}` };
  }

  const existingCount = countRevisits(yaml);
  if (existingCount >= MAX_REVISITS) {
    return {
      ok: false,
      code: "cap",
      error: `task already has ${existingCount} revisits (max ${MAX_REVISITS}); use Spawn Follow-up to create a child task instead`,
    };
  }

  const statusMatch = /^status:\s*(.*)$/m.exec(yaml);
  const currentStatus = statusMatch ? statusMatch[1].trim() : "";

  const now = new Date().toISOString();

  // Archive the prior run's `.md` rendezvous file by renaming to
  // `<id>.r{N}.md` in the same bucket (N = revisit count being created, 0-based
  // before increment). The runner only inspects `<id>.md` so this neutralises
  // any stale-signal risk while preserving Kelly's view of prior deliverables.
  // For task reports — where the `.md` body IS the deliverable — this prevents
  // the deletion bug fixed in 2026-05-06_revisit-loses-report.md.
  const sourceReportPath = join(AGENTS_DIR, agent, "tasks", sourceBucket, `${taskId}.md`);
  if (existsSync(sourceReportPath)) {
    const archivedPath = join(AGENTS_DIR, agent, "tasks", sourceBucket, `${taskId}.r${existingCount}.md`);
    try { await rename(sourceReportPath, archivedPath); } catch {}
  }

  let next = yaml;
  next = appendRevisitEntry(next, { ts: now, by: "user", instruction });
  next = setStatus(next, "open");
  next = setUpdated(next, now);
  // Clear the lease — the prior run's claim must not carry forward.
  next = next.replace(/^(lease:[\s\S]*?\n)( {2}holder:\s*.*)$/m, (_match, head, _line) => `${head}  holder: null`);
  next = next.replace(/^(lease:[\s\S]*?\n[\s\S]*?\n)( {2}expires:\s*.*)$/m, (_match, head, _line) => `${head}  expires: null`);
  next = appendHistoryEntry(next, {
    ts: now,
    from: currentStatus || sourceBucket,
    to: "open",
    by: "user",
    note: "revisit via dashboard",
  });

  await mkdir(join(AGENTS_DIR, agent, "tasks", "open"), { recursive: true });
  await writeFile(openPath, next);
  try {
    await unlink(sourcePath);
  } catch {
    // The new file is in place; the stale source copy is the only artefact.
  }

  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status: "open",
    transition: `${currentStatus || sourceBucket}→open`,
    by: "user",
    note: "revisit via dashboard",
    revisit_count: existingCount + 1,
  });

  return { ok: true, id: taskId, path: openPath, revisitCount: existingCount + 1 };
}

export async function unblockTask(input: UnblockTaskInput): Promise<UnblockTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();
  const response = (input.response ?? "").trim();

  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  if (!/^TSK-/.test(taskId)) return { ok: false, error: `invalid task id: ${taskId}` };
  if (!response) return { ok: false, error: "response is required" };

  const waitingPath = join(AGENTS_DIR, agent, "tasks", "waiting", `${taskId}.yaml`);
  const openPath = join(AGENTS_DIR, agent, "tasks", "open", `${taskId}.yaml`);

  if (!existsSync(waitingPath)) {
    return { ok: false, error: `task ${taskId} is not in agents/${agent}/tasks/waiting/` };
  }

  let yaml: string;
  try {
    yaml = await readFile(waitingPath, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read envelope: ${String(err)}` };
  }

  // Refuse to unblock anything not specifically waiting on user input.
  const statusMatch = /^status:\s*(.*)$/m.exec(yaml);
  const currentStatus = statusMatch ? statusMatch[1].trim() : "";
  if (currentStatus !== "waiting:on:user") {
    return { ok: false, error: `task status is "${currentStatus}", not "waiting:on:user"` };
  }

  const now = new Date().toISOString();

  // Also clear the worker's last waiting `.md` rendezvous file so the runner
  // doesn't re-trigger on stale signal when it claims again.
  const waitingReportPath = join(AGENTS_DIR, agent, "tasks", "waiting", `${taskId}.md`);
  if (existsSync(waitingReportPath)) {
    try { await unlink(waitingReportPath); } catch {}
  }

  let next = yaml;
  next = appendToBrief(
    next,
    `\n--- user response (${now}) ---\n${response}\n`
  );
  next = setStatus(next, "open");
  next = setUpdated(next, now);
  next = appendHistoryEntry(next, {
    ts: now,
    from: "waiting:on:user",
    to: "open",
    by: "user",
    note: "unblocked via dashboard",
  });

  // Write the modified content to the new location, then remove the old file.
  // Two-step (write + unlink) instead of rename-after-modify so a crash
  // mid-step leaves the envelope visible somewhere rather than corrupted.
  await mkdir(join(AGENTS_DIR, agent, "tasks", "open"), { recursive: true });
  await writeFile(openPath, next);
  try {
    await unlink(waitingPath);
  } catch (err) {
    // The new file is in place; the stale waiting copy is the only artefact.
    // Surface as a soft warning via the result rather than failing the call.
    return {
      ok: true,
      id: taskId,
      path: openPath,
    };
  }

  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status: "open",
    transition: "waiting:on:user→open",
    by: "user",
    note: "unblocked via dashboard",
  });

  return { ok: true, id: taskId, path: openPath };
}

// === Spawn-next child task ================================================
//
// Replaces the in-place mutation of revisitTask + unblockTask. Instead of
// re-opening the parent envelope, we leave it terminal (done/failed/waiting:
// on:user) and create a fresh child task with:
//
//   - parent: <parent id>
//   - to: same worker agent as parent (or target when re-routing)
//   - brief: a tight envelope that says "continuation of <parent>"
//     plus Kelly's instruction, with cross-links to the parent's report
//     and envelope for the agent's reference
//   - kind / budget / dispatch: copied from parent
//   - context: empty (the agent's session thread already has the full
//     prior reasoning + file reads in cache, no need to re-prime)
//
// The parent's `closed` overlay is written synchronously at dispatch
// (`closed.status: superseded`, reason: "continued as <child-id>"). If the
// parent already carries a closed block, it is left untouched.
//
// The parent envelope gets a single history entry pointing at the child;
// its runner status, brief, and report are unchanged.

export type SpawnNextTaskInput = {
  agent: string;          // parent envelope's owning agent (where to find the file)
  taskId: string;
  instruction: string;
  source: "continue";     // unified continuation source (replaces revisit/unblock)
  target?: string;        // optional destination agent for the child. Defaults to parent's
                          // agent. Allows re-routing (e.g. ray finishes research → bob takes
                          // over implementation). When target !== agent, the child starts on
                          // a fresh session thread; the brief links back to the parent's
                          // report so the new agent picks up the context.
  headline?: string;      // optional override for the child's headline.
};

export type SpawnNextTaskResult =
  | { ok: true; id: string; path: string; parentId: string }
  | { ok: false; error: string };

// Strip one layer of YAML quoting from a scalar so derived headlines don't
// accumulate escaped quotes across successive continuations.
function unquoteYamlScalar(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    return v.slice(1, -1).replace(/\\(["\\])/g, "$1").trim();
  }
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") {
    return v.slice(1, -1).replace(/''/g, "'").trim();
  }
  return v;
}

// Derived headlines are cosmetic, so strip stray leading/trailing quotes that a
// previously-compounded headline baked in. Internal quotes are left alone.
function tidyDerivedHeadline(s: string): string {
  return s.replace(/^["'\u201c\u201d\u2018\u2019\s]+|["'\u201c\u201d\u2018\u2019\s]+$/g, "");
}

export async function spawnNextTask(input: SpawnNextTaskInput): Promise<SpawnNextTaskResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();
  const instruction = (input.instruction ?? "").trim();
  const source = input.source;
  const targetRaw = (input.target ?? "").trim();
  const targetAgent = targetRaw || agent;
  const isReroute = targetAgent !== agent;

  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  if (!knownAgents().includes(targetAgent)) return { ok: false, error: `unknown target agent: ${targetAgent || "(empty)"}` };
  if (!/^TSK-/.test(taskId)) return { ok: false, error: `invalid task id: ${taskId}` };
  if (!instruction) return { ok: false, error: "instruction is required" };
  if (source !== "continue") return { ok: false, error: `source must be 'continue'` };

  // Locate parent envelope across the three terminal-ish buckets.
  const buckets = REPORT_FILE_BUCKETS;
  type Bucket = typeof buckets[number];
  let parentPath: string | null = null;
  let parentBucket: Bucket | null = null;
  for (const b of buckets) {
    const p = join(AGENTS_DIR, agent, "tasks", b, `${taskId}.yaml`);
    if (existsSync(p)) {
      parentPath = p;
      parentBucket = b;
      break;
    }
  }
  if (!parentPath || !parentBucket) {
    return { ok: false, error: `parent task ${taskId} not in waiting/done/failed bucket for ${agent}` };
  }

  let parentYaml: string;
  try {
    parentYaml = await readFile(parentPath, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read parent envelope: ${String(err)}` };
  }

  const parentStatus = (/^status:\s*(.*)$/m.exec(parentYaml)?.[1] ?? "").trim();

  const childId = await nextTaskId(taskId);
  const now = new Date().toISOString();

  // Copy across kind / budget / dispatch from parent. Priority is not propagated.
  const kind = (/^kind:\s*(.*)$/m.exec(parentYaml)?.[1] ?? "other").trim() || "other";
  // Inherit the parent's project tag so the child lands in the same workstream.
  const parentProject = (/^project:\s*(.*)$/m.exec(parentYaml)?.[1] ?? "").trim();
  const budgetBlock = parentYaml.match(/^budget:\s*\n((?:[ \t]+[^\n]+\n?)+)/m)?.[1]
    ?? "  max_turns: 30\n  max_subagents: 0\n  max_usd: null\n";
  const dispatchMatch = parentYaml.match(/^dispatch:\s*\n((?:[ \t]+[^\n]+\n?)+)/m);
  const dispatchBlock = dispatchMatch ? dispatchMatch[0].trimEnd() : "";

  // Cross-link parent's report path into the child's brief (if any).
  const reportMatch = /^report:\s*(?:"([^"]*)"|([^\n]*))/m.exec(parentYaml);
  const parentReport = ((reportMatch?.[1] ?? reportMatch?.[2] ?? "") + "").trim().replace(/^["']|["']$/g, "");
  const parentEnvelopePath = `agents/${agent}/tasks/${parentBucket}/${taskId}.yaml`;

  // The YAML value is usually quoted ("UI review"), and nesting those quotes
  // inside the derived headline compounds them on every continuation:
  //   "UI review" -> "\"UI review\" — continue" -> "\"\\"UI review\\" — continue\" — continue"
  // Unwrap one layer of surrounding quotes and unescape before deriving.
  const parentHeadline = (unquoteYamlScalar(
    (/^headline:\s*(.*)$/m.exec(parentYaml)?.[1] ?? "").trim(),
  ) || taskId).slice(0, 56);
  const parentHeadlineTidy = tidyDerivedHeadline(parentHeadline) || taskId;
  const headlineOverride = (input.headline ?? "").trim();
  const childHeadline = headlineOverride || `${parentHeadlineTidy} — continue`;

  const root = taskId.split(".")[0];
  const sessionHint = isReroute
    ? `**Re-routed to you from ${agent}.** This is a fresh session — ${agent}'s prior reasoning is in their report (link below). Read it before starting.`
    : `Same session thread \`task-${root}-${agent}\` is resumed — your prior reasoning, file reads, and context remain in cache.`;

  const continuationOpener = isReroute
    ? `**${taskId}** (was status \`${parentStatus}\`) is being continued. The user is handing this to you (re-routed from ${agent}) with new instructions below.`
    : `Continuation of **${taskId}** (was status \`${parentStatus}\`). The user has new instructions below.`;

  const briefBody = [
    continuationOpener,
    ``,
    sessionHint,
    ``,
    parentReport ? `Prior deliverable: \`${parentReport}\`` : `Parent envelope: \`${parentEnvelopePath}\``,
    ``,
    `### User's instruction`,
    ``,
    instruction,
  ].join("\n");

  const childYaml = [
    `id: ${childId}`,
    `headline: ${yamlEscape(childHeadline)}`,
    `created: ${now}`,
    `updated: ${now}`,
    ``,
    `from: user`,
    `to: ${targetAgent}`,
    `parent: ${taskId}`,
    `reply_to: user`,
    ``,
    `kind: ${kind}`,
    ...(parentProject ? [`project: ${parentProject}`] : []),
    `deadline: null`,
    ``,
    `budget:`,
    budgetBlock.trimEnd(),
    ``,
    `brief: |`,
    indent(briefBody, "  "),
    ``,
    `output_format: ""`,
    `context: []`,
    ``,
    `status: open`,
    `lease:`,
    `  holder: null`,
    `  expires: null`,
    `history:`,
    `  - ts: ${now}`,
    `    from: null`,
    `    to: open`,
    `    by: user`,
    `    note: ${yamlEscape(isReroute
      ? `spawned as continue child of ${taskId} — re-routed from ${agent} to ${targetAgent}`
      : `spawned as continue child of ${taskId}`)}`,
    ``,
    `summary:`,
    `  brief: ""`,
    `  response: ""`,
    `report: ""`,
    ...(dispatchBlock ? ["", dispatchBlock] : []),
    ``,
  ].join("\n");

  // Write into the TARGET agent's bucket. Re-route lands the child in a
  // different agent's queue while the parent stays anchored in `agent/`.
  const openDir = join(AGENTS_DIR, targetAgent, "tasks", "open");
  await mkdir(openDir, { recursive: true });
  const childPath = join(openDir, `${childId}.yaml`);
  await writeFile(childPath, childYaml);

  // Append a history entry to the parent noting the child was spawned.
  // Parent stays in its bucket; runner status unchanged.
  const updatedParentYaml = appendHistoryEntry(parentYaml, {
    ts: now,
    from: parentStatus || parentBucket,
    to: parentStatus || parentBucket,
    by: "user",
    note: isReroute
      ? `spawned continue child ${childId} → re-routed to ${targetAgent}`
      : `spawned continue child ${childId}`,
  });
  // Bump updated so the picker re-sorts the parent.
  const bumpedParentYaml = setUpdated(updatedParentYaml, now);
  // Write parent's closed overlay synchronously at dispatch — child has taken
  // over the workflow slot. No-overwrite guard: if the parent already has a
  // closed block (e.g. already-closed parent being continued), leave it untouched
  // so its existing reason and status are preserved.
  const existingClosedStatus = /^closed:\s*\n\s+status:/m.test(bumpedParentYaml);
  const finalParentYaml = existingClosedStatus
    ? bumpedParentYaml
    : setClosedField(bumpedParentYaml, {
        status: "superseded",
        at: now,
        by: "auto-on-next",
        reason: `continued as ${childId}`,
      });
  await writeFile(parentPath, finalParentYaml);

  // Journal entry lands in the TARGET agent's journal (that's whose queue
  // owns the child now). Summary names the re-route when present so the
  // dashboard widgets can show "ray → bob" hand-offs at a glance.
  await appendJournal(targetAgent, {
    ts: now,
    id: childId,
    status: "open",
    kind,
    from: "user",
    to: targetAgent,
    parent: taskId,
    summary: isReroute
      ? `continue child of ${taskId} — re-routed from ${agent}`
      : `continue child of ${taskId}`,
  });

  return { ok: true, id: childId, path: childPath, parentId: taskId };
}

// === Assign / change project on an existing task ===========================
//
// Kelly 2026-05-25: there was no way to change `project:` from the
// dashboard. Auto-infer is best-effort but often wrong (e.g. when an
// envelope's context paths span multiple project folders). This service +
// the `/api/tasks/:id/project` endpoint expose a manual override.
//
// Passing `project: null` or empty string clears the field. The runner's
// reader then falls back to auto-inferring from context: at read time.

export type SetTaskProjectInput = {
  agent: string;
  taskId: string;
  project: string | null;
};

export type SetTaskProjectResult =
  | { ok: true; id: string; previous: string }
  | { ok: false; error: string };

export async function setTaskProject(input: SetTaskProjectInput): Promise<SetTaskProjectResult> {
  const agent = (input.agent ?? "").trim();
  const taskId = (input.taskId ?? "").trim();
  const project = ((input.project ?? "") + "").trim();

  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent || "(empty)"}` };
  if (!/^TSK-/.test(taskId)) return { ok: false, error: `invalid task id: ${taskId}` };
  if (project.length > 200) return { ok: false, error: "project slug too long (200 char cap)" };
  if (project && /[^A-Za-z0-9_./-]/.test(project)) {
    return { ok: false, error: "project slug may only contain letters, digits, _, ., /, -" };
  }

  // Locate envelope across all buckets including archived (audit-rewrite is OK).
  const buckets = GRAPH_SCAN_BUCKETS;
  let path: string | null = null;
  let bucket: (typeof buckets)[number] | null = null;
  for (const b of buckets) {
    const p = join(AGENTS_DIR, agent, "tasks", b, `${taskId}.yaml`);
    if (existsSync(p)) { path = p; bucket = b; break; }
  }
  if (!path || !bucket) {
    return { ok: false, error: `task ${taskId} not in any bucket for ${agent}` };
  }

  let yaml: string;
  try { yaml = await readFile(path, "utf-8"); }
  catch (err) { return { ok: false, error: `failed to read envelope: ${String(err)}` }; }

  const previousMatch = /^project:\s*(.*)$/m.exec(yaml);
  const previous = previousMatch ? previousMatch[1].trim() : "";
  const now = new Date().toISOString();

  let next: string;
  if (project) {
    if (previousMatch) {
      next = yaml.replace(/^project:\s*.*$/m, `project: ${project}`);
    } else if (/^priority:.*$/m.test(yaml)) {
      next = yaml.replace(/^(priority:.*)$/m, `$1\nproject: ${project}`);
    } else if (/^kind:.*$/m.test(yaml)) {
      next = yaml.replace(/^(kind:.*)$/m, `$1\nproject: ${project}`);
    } else {
      next = yaml + `\nproject: ${project}\n`;
    }
  } else {
    // Clear: drop the line entirely if present.
    next = previousMatch ? yaml.replace(/^project:\s*.*\n?/m, "") : yaml;
  }

  next = next.replace(/^updated:\s*.*$/m, `updated: ${now}`);
  next = appendHistoryEntry(next, {
    ts: now,
    from: previous || "(unset)",
    to: project || "(unset)",
    by: "user",
    note: `project: ${JSON.stringify(previous || null)} → ${JSON.stringify(project || null)}`,
  });

  await writeFile(path, next);
  await appendJournal(agent, {
    ts: now,
    id: taskId,
    status: "project-assigned",
    transition: "project",
    by: "user",
    note: `project: ${previous || "(unset)"} → ${project || "(unset)"}`,
  });

  return { ok: true, id: taskId, previous };
}

// === Scheduled template management (Jobs-to-Tasks merge, Phase 2) ===========
//
// Templates live in agents/<agent>/tasks/scheduled/<id>.yaml. They carry a
// `recurrence:` block and status: scheduled. The daemon's scheduler tick
// fires createTask() on each cron/interval match, spawning a child instance
// in open/. Templates are never claimed by the runner.

export interface CreateScheduledTemplateInput {
  to?: string;
  from?: string;
  kind?: string;
  priority?: string;
  project?: string | null;
  headline: string;
  brief: string;
  budget?: { max_turns?: number; max_subagents?: number; max_usd?: number | null };
  recurrence: {
    cron?: string;
    interval?: { start: string; every_hours: number };
    enabled?: boolean;
    skip_if_active?: boolean;
  };
}

export type CreateScheduledTemplateResult =
  | { ok: true; id: string; path: string }
  | { ok: false; error: string };

export async function createScheduledTemplate(
  input: CreateScheduledTemplateInput
): Promise<CreateScheduledTemplateResult> {
  const to = (input.to ?? "").trim();
  const from = (input.from ?? "user").trim() || "user";
  const kind = (input.kind ?? "other").trim();
  const priority = (input.priority ?? "").trim();
  const headline = (input.headline ?? "").trim();
  const brief = (input.brief ?? "").trim();
  const enabled = input.recurrence.enabled !== false;
  const skipIfActive = input.recurrence.skip_if_active !== false;
  const project = input.project === null
    ? null
    : ((input.project ?? "").trim() || null);

  if (!knownAgents().includes(to)) return { ok: false, error: `unknown target agent: ${to || "(empty)"}` };
  if (!KNOWN_KINDS.includes(kind)) return { ok: false, error: `unknown kind: ${kind}` };
  if (priority && !KNOWN_PRIORITIES.includes(priority)) return { ok: false, error: `unknown priority: ${priority}` };
  if (!headline) return { ok: false, error: "headline is required (≤10 words)" };
  const headlineWords = headline.split(/\s+/).filter(Boolean).length;
  if (headlineWords > 10) return { ok: false, error: `headline too long (${headlineWords} words; max 10)` };
  if (!brief) return { ok: false, error: "brief is required" };

  const { cron, interval } = input.recurrence;
  if (!cron && !interval) return { ok: false, error: "recurrence requires either cron or interval" };
  if (cron && !/^\S+ \S+ \S+ \S+ \S+$/.test(cron.trim())) {
    return { ok: false, error: "cron must be a 5-field expression (min hour day month weekday)" };
  }
  if (interval) {
    if (!/^\d{2}:\d{2}$/.test(interval.start)) return { ok: false, error: "interval.start must be HH:MM" };
    if (!Number.isFinite(interval.every_hours) || interval.every_hours <= 0) {
      return { ok: false, error: "interval.every_hours must be a positive number" };
    }
  }

  const id = await nextTaskId(null);
  const now = new Date().toISOString();

  const budget = {
    max_turns: input.budget?.max_turns ?? (kind === "code" ? 50 : kind === "decide" ? 10 : 30),
    max_subagents: input.budget?.max_subagents ?? 0,
    max_usd: input.budget?.max_usd ?? null,
  };

  let recurrenceBlock: string;
  if (cron) {
    recurrenceBlock = [
      `recurrence:`,
      `  cron: ${yamlEscape(cron.trim())}`,
      `  enabled: ${enabled}`,
      `  count: 0`,
      `  last_fired: null`,
      `  skip_if_active: ${skipIfActive}`,
    ].join("\n");
  } else {
    recurrenceBlock = [
      `recurrence:`,
      `  interval:`,
      `    start: ${yamlEscape(interval!.start)}`,
      `    every_hours: ${interval!.every_hours}`,
      `  enabled: ${enabled}`,
      `  count: 0`,
      `  last_fired: null`,
      `  skip_if_active: ${skipIfActive}`,
    ].join("\n");
  }

  const yaml = [
    `id: ${id}`,
    `headline: ${yamlEscape(headline)}`,
    `created: ${now}`,
    `updated: ${now}`,
    ``,
    `from: ${from}`,
    `to: ${to}`,
    `parent: null`,
    `reply_to: ${from}`,
    ``,
    `kind: ${kind}`,
    ...(priority ? [`priority: ${priority}`] : []),
    ...(project ? [`project: ${project}`] : []),
    `deadline: null`,
    ``,
    `budget:`,
    `  max_turns: ${budget.max_turns}`,
    `  max_subagents: ${budget.max_subagents}`,
    `  max_usd: ${budget.max_usd ?? "null"}`,
    ``,
    `brief: |`,
    indent(brief, "  "),
    ``,
    recurrenceBlock,
    ``,
    `status: scheduled`,
    ``,
  ].join("\n");

  const scheduledDir = join(AGENTS_DIR, to, "tasks", "scheduled");
  await mkdir(scheduledDir, { recursive: true });
  const outPath = join(scheduledDir, `${id}.yaml`);
  await writeFile(outPath, yaml);

  await appendJournal(to, {
    ts: now,
    id,
    status: "scheduled",
    kind,
    from,
    to,
    parent: null,
    summary: `scheduled template: ${cron ?? `every ${interval!.every_hours}h from ${interval!.start}`}`,
  });

  return { ok: true, id, path: outPath };
}

// Pause or resume a scheduled template by toggling recurrence.enabled.
export type SetScheduledEnabledResult =
  | { ok: true; id: string; enabled: boolean }
  | { ok: false; error: string };

export async function setScheduledTemplateEnabled(
  agent: string,
  templateId: string,
  enabled: boolean
): Promise<SetScheduledEnabledResult> {
  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent}` };
  if (!/^TSK-/.test(templateId)) return { ok: false, error: `invalid template id: ${templateId}` };

  const path = join(AGENTS_DIR, agent, "tasks", "scheduled", `${templateId}.yaml`);
  if (!existsSync(path)) return { ok: false, error: `template ${templateId} not found for agent ${agent}` };

  let yaml: string;
  try { yaml = await readFile(path, "utf-8"); } catch (err) {
    return { ok: false, error: `failed to read template: ${String(err)}` };
  }

  const now = new Date().toISOString();
  yaml = yaml.replace(/^(\s+enabled:\s*).*$/m, `$1${enabled}`);
  yaml = yaml.replace(/^updated:\s*.*$/m, `updated: ${now}`);
  await writeFile(path, yaml);

  return { ok: true, id: templateId, enabled };
}

// Delete a scheduled template file.
export type DeleteScheduledTemplateResult =
  | { ok: true; id: string }
  | { ok: false; error: string };

export async function deleteScheduledTemplate(
  agent: string,
  templateId: string
): Promise<DeleteScheduledTemplateResult> {
  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent}` };
  if (!/^TSK-/.test(templateId)) return { ok: false, error: `invalid template id: ${templateId}` };

  const path = join(AGENTS_DIR, agent, "tasks", "scheduled", `${templateId}.yaml`);
  if (!existsSync(path)) return { ok: false, error: `template ${templateId} not found for agent ${agent}` };

  try { await unlink(path); } catch (err) {
    return { ok: false, error: `failed to delete template: ${String(err)}` };
  }

  return { ok: true, id: templateId };
}

// === Patch a scheduled template ==============================================
//
// Edits apply to future fires only — an in-flight instance keeps its brief
// (DEC-0017). count and last_fired are always preserved.

export interface PatchScheduledTemplateInput {
  agent: string;
  templateId: string;
  headline?: string;
  brief?: string;
  to?: string;
  project?: string | null;
  recurrence?: {
    cron?: string;
    interval?: { start: string; every_hours: number };
    enabled?: boolean;
    skip_if_active?: boolean;
  };
}

export type PatchScheduledTemplateResult =
  | { ok: true; template: Record<string, unknown>; nextFires: string[] }
  | { ok: false; error: string };

export async function patchScheduledTemplate(
  input: PatchScheduledTemplateInput
): Promise<PatchScheduledTemplateResult> {
  const { agent, templateId } = input;
  if (!knownAgents().includes(agent)) return { ok: false, error: `unknown agent: ${agent}` };
  if (!/^TSK-/.test(templateId)) return { ok: false, error: `invalid template id: ${templateId}` };

  const path = join(AGENTS_DIR, agent, "tasks", "scheduled", `${templateId}.yaml`);
  if (!existsSync(path)) return { ok: false, error: `template ${templateId} not found for agent ${agent}` };

  // Validate cron before touching the file — bad cron must leave it byte-identical.
  const newCron = input.recurrence?.cron;
  if (newCron !== undefined && !/^\S+ \S+ \S+ \S+ \S+$/.test(newCron.trim())) {
    return { ok: false, error: "cron must be a 5-field expression (min hour day month weekday)" };
  }

  if (input.to !== undefined && !knownAgents().includes(input.to)) {
    return { ok: false, error: `unknown target agent: ${input.to}` };
  }

  let doc;
  try { doc = await loadTemplate(path); } catch (err) {
    return { ok: false, error: `failed to read template: ${String(err)}` };
  }

  const now = new Date().toISOString();

  if (input.headline !== undefined) doc.set("headline", input.headline);
  if (input.brief !== undefined) doc.set("brief", input.brief);
  if (input.to !== undefined) doc.set("to", input.to);
  if ("project" in input) {
    const p = input.project === null ? null : ((input.project ?? "").trim() || null);
    if (p === null) {
      doc.delete("project");
    } else {
      doc.set("project", p);
    }
  }
  doc.set("updated", now);

  if (input.recurrence) {
    if (newCron !== undefined) doc.setIn(["recurrence", "cron"], newCron.trim());
    if (input.recurrence.interval !== undefined) doc.setIn(["recurrence", "interval"], input.recurrence.interval);
    if (input.recurrence.enabled !== undefined) doc.setIn(["recurrence", "enabled"], input.recurrence.enabled);
    if (input.recurrence.skip_if_active !== undefined) doc.setIn(["recurrence", "skip_if_active"], input.recurrence.skip_if_active);
  }

  try { await saveTemplate(path, doc); } catch (err) {
    return { ok: false, error: `failed to write template: ${String(err)}` };
  }

  // Re-read for the returned template object.
  const { load: yamlLoad2 } = await import("js-yaml");
  let template: Record<string, unknown> = {};
  try {
    const raw = await readFile(path, "utf-8");
    template = (yamlLoad2(raw, { json: true }) as Record<string, unknown>) ?? {};
  } catch {}

  // Compute next 3 fires. Cron only — interval schedules return [].
  const cronExpr = (typeof template.recurrence === "object" && template.recurrence !== null)
    ? (template.recurrence as Record<string, unknown>).cron as string | undefined
    : undefined;
  const nextFires: string[] = [];
  if (cronExpr) {
    let cursor = new Date();
    for (let i = 0; i < 3; i++) {
      cursor = nextCronMatch(cronExpr, cursor);
      nextFires.push(cursor.toISOString());
    }
  }

  return { ok: true, template, nextFires };
}
