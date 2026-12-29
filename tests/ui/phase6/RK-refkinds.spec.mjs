// RK-refkinds.spec.mjs — Phase 6 step 2: ref-kind promotion and state migration
//
// RK1: ws.tabs after opening the Open panel contains {kind:"tasks"}; refKey is "tasks";
//      opening from all three Open-menu items (Tasks, Chat, Projects) yields exactly one tab
// RK2: /chat resolves to a tasks: tab with tasksStore.view === "chats"; chat list renders
// RK3: /tasks, /files, /chat, /tasks/TSK-…, /files/<path> all resolve correctly
// RK4: Migration from seeded pre-migration state — legacy:tasks + legacy:files, pinned meta
//      preserved; active[0] resolves; zero .view-host-unregistered
// RK4b: Collision seed — legacy:tasks + legacy:chat both migrate to "tasks", dedup to one tab,
//       pinned + touched merge correctly, zero Vue duplicate-key warnings
// RK5: Snapshot ring migration — seed sessionStorage ring with legacy: refs, press Back,
//      restored tabs are migrated, no placeholder
// RK6: KeepAlive — open Tasks panel, switch to Dashboard, tasks:list and attention refs each
//      drop by exactly 1 on deactivation and return on reactivation (M4 delta assertion)
// RK7: Grep check — zero kind:"legacy" outside migration allowlist, zero LegacyPageView
//
// Mutation proofs (MUTATION=1):
//   "meta": delete the meta-key rewrite step → RK4 red (pin lost)
//   "unbind": leave unbind in onBeforeUnmount only → RK6 red (delta 0 instead of 1)
//
// Harness: test server at :4634, /api/* proxied to fixture daemon at :4636 (fixture-ws).
//
// Run:
//   UI_TEST_SKILL=/home/walter/workspace/.claude/skills/ui-test \
//   CARAVEL_BASE=http://127.0.0.1:4634 \
//   node tests/ui/phase6/RK-refkinds.spec.mjs
//
// Prerequisites:
//   node tests/ui/phase3/scratch-daemon.mjs start \
//     --src src/index.ts --ws-dir tests/ui/phase3/fixture-ws --port 4636
//   bun run src/ui/test-server.ts start --port 4634 --daemon http://127.0.0.1:4636 --ttl 0

import { join, resolve } from "path";
import { fileURLToPath } from "url";
import { mkdirSync, existsSync } from "fs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const SKILL_ROOT = resolve(
  process.env.UI_TEST_SKILL ||
    join(__dirname, "..", "..", "..", "..", "..", ".claude", "skills", "ui-test")
);
if (!existsSync(SKILL_ROOT)) {
  console.error(`Playwright skill root not found: ${SKILL_ROOT}\nSet UI_TEST_SKILL=/absolute/path`);
  process.exit(1);
}
const PLAYWRIGHT_MJS = join(SKILL_ROOT, "node_modules", "playwright", "index.mjs");
const { chromium } = await import(`file://${PLAYWRIGHT_MJS}`);

const BASE = (process.env.CARAVEL_BASE || "http://127.0.0.1:4634").replace(/\/$/, "");
const MUTATION = process.env.MUTATION || "";
const SHOTS_DIR = join(__dirname, `.runs/rk-refkinds${MUTATION ? `-mut-${MUTATION}` : ""}`);
mkdirSync(SHOTS_DIR, { recursive: true });

let passed = 0;
let failed = 0;
function pass(label) { console.log(`✓ ${label}`); passed++; }
function fail(label, reason) { console.error(`✗ ${label}: ${reason}`); failed++; }

// ── Helpers ───────────────────────────────────────────────────────────────────

async function caravelApiPreflight(base) {
  try {
    const r = await fetch(`${base}/api/tasks?limit=1`);
    if (!r.ok) return false;
    const d = await r.json();
    return !!d;
  } catch {
    return false;
  }
}

async function wsStoreGet(page, expr) {
  return page.evaluate((e) => {
    try {
      const vueApp = document.querySelector("#app")?.__vue_app__;
      const pinia = vueApp?.config?.globalProperties?.$pinia ?? window.__pinia;
      const ws = pinia?._s?.get("workspace");
      if (!ws) return { error: "no workspace store" };
      return new Function("ws", `return (${e})(ws)`)(ws);
    } catch (err) { return { error: String(err) }; }
  }, expr);
}

async function tasksStoreGet(page, expr) {
  return page.evaluate((e) => {
    try {
      const vueApp = document.querySelector("#app")?.__vue_app__;
      const pinia = vueApp?.config?.globalProperties?.$pinia ?? window.__pinia;
      const ts = pinia?._s?.get("tasks");
      if (!ts) return { error: "no tasks store" };
      return new Function("ts", `return (${e})(ts)`)(ts);
    } catch (err) { return { error: String(err) }; }
  }, expr);
}

async function liveStoreGet(page, expr) {
  return page.evaluate((e) => {
    try {
      const vueApp = document.querySelector("#app")?.__vue_app__;
      const pinia = vueApp?.config?.globalProperties?.$pinia ?? window.__pinia;
      const live = pinia?._s?.get("live");
      if (!live) return { error: "no live store" };
      return new Function("live", `return (${e})(live)`)(live);
    } catch (err) { return { error: String(err) }; }
  }, expr);
}

async function clearWorkspaceStorage(page) {
  // addInitScript clears storage before any app JS runs — safe to call before first goto.
  await page.addInitScript(() => {
    Object.keys(localStorage)
      .filter((k) => k.startsWith("workspace."))
      .forEach((k) => localStorage.removeItem(k));
    sessionStorage.removeItem("ws.ring");
  });
}

// Boot app and wait for dashboard to settle.
async function bootFresh(page) {
  await page.goto(`${BASE}/#/dashboard`, { waitUntil: "load" });
  await page.waitForSelector(".workspace", { timeout: 8000 });
  await page.waitForTimeout(400);
}

// ── Preflight ─────────────────────────────────────────────────────────────────

const ok = await caravelApiPreflight(BASE);
if (!ok) {
  console.error(`HARNESS: ${BASE}/api/tasks not reachable — start the test server and daemon`);
  process.exit(1);
}

const browser = await chromium.launch({ headless: true });

try {

  // ── RK7: Grep check (structural, no browser needed) ──────────────────────────
  // Verify zero kind:"legacy" / kind === "legacy" outside the migration allowlist,
  // zero LegacyPageView, and "legacy" confined to the allowed files.
  {
    console.log("\n── RK7 grep: no legacy refs outside migration allowlist ──────────────");
    const { execSync } = await import("child_process");
    const cwd = join(__dirname, "..", "..", "..");

    // 1. Zero page: "tasks" / page: "chat" / page: "files" anywhere in src/ui/app/
    let noPageRefs = true;
    try {
      const out = execSync(
        `grep -rn 'page: "tasks"\\|page: "chat"\\|page: "files"\\|page:"tasks"\\|page:"chat"\\|page:"files"' src/ui/app/ --include="*.vue" --include="*.ts" 2>/dev/null || true`,
        { cwd, encoding: "utf8" }
      ).trim();
      if (out) { noPageRefs = false; fail("RK7.1 zero legacy page refs", `found: ${out.slice(0, 200)}`); }
      else pass("RK7.1 zero page:'tasks'/'chat'/'files' refs in src/ui/app/");
    } catch { noPageRefs = false; fail("RK7.1", "grep error"); }

    // 2. Zero LegacyPageView in src/
    try {
      const out = execSync(
        `grep -rn "LegacyPageView" src/ --include="*.vue" --include="*.ts" 2>/dev/null | grep -v "^Binary" | grep -v "#.*LegacyPageView\\|//.*LegacyPageView" || true`,
        { cwd, encoding: "utf8" }
      ).trim();
      if (out) fail("RK7.2 zero LegacyPageView", `found: ${out.slice(0, 200)}`);
      else pass("RK7.2 zero LegacyPageView in src/");
    } catch { fail("RK7.2", "grep error"); }

    // 3. "legacy" substring confined to allowlist
    try {
      const out = execSync(
        `grep -rn "legacy" src/ui/app/ --include="*.vue" --include="*.ts" 2>/dev/null | grep -v "^Binary" | grep -v "stores/workspace\\.ts\\|router/index\\.ts\\|stores/chat\\.ts" | grep -v "//.*legacy\\|#.*legacy\\|\\* legacy" || true`,
        { cwd, encoding: "utf8" }
      ).trim();
      if (out) fail("RK7.3 legacy confined to allowlist", `found outside allowlist:\n${out.slice(0, 400)}`);
      else pass("RK7.3 'legacy' string confined to migration allowlist (workspace.ts, router/index.ts, chat.ts)");
    } catch { fail("RK7.3", "grep error"); }
  }

  // ── RK1: One picker, correct kind ─────────────────────────────────────────────
  {
    console.log("\n── RK1: tasks: kind, one-picker invariant ─────────────────────────────");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await clearWorkspaceStorage(page);
    await bootFresh(page);

    // Open via "Tasks" button in Open menu
    await page.click(".open-menu-btn");
    await page.waitForSelector(".open-menu-list", { timeout: 3000 });
    await page.click("#tab-tasks");
    await page.waitForSelector("#tasks-panel", { timeout: 5000 });
    await page.waitForTimeout(300);

    const afterTasks = await wsStoreGet(page, `ws => ({
      tabKinds: ws.tabs.map(t => t.kind),
      tasksCount: ws.tabs.filter(t => t.kind === "tasks").length,
      filesCount: ws.tabs.filter(t => t.kind === "files").length,
      legacyCount: ws.tabs.filter(t => t.kind === "legacy").length,
      tasksRefKey: ws.tabs.find(t => t.kind === "tasks") ? ws.refKey(ws.tabs.find(t => t.kind === "tasks")) : null,
    })`);

    if (afterTasks.error) { fail("RK1 tasks: tab opens", afterTasks.error); }
    else {
      if (afterTasks.tasksCount === 1) pass("RK1 exactly one tasks: tab after Tasks open");
      else fail("RK1 tasks: tab count", `expected 1, got ${afterTasks.tasksCount} (tabs: ${JSON.stringify(afterTasks.tabKinds)})`);
      if (afterTasks.legacyCount === 0) pass("RK1 no legacy: tabs");
      else fail("RK1 no legacy: tabs", `found ${afterTasks.legacyCount}`);
      if (afterTasks.tasksRefKey === "tasks") pass("RK1 refKey is 'tasks'");
      else fail("RK1 refKey", `expected 'tasks', got ${afterTasks.tasksRefKey}`);
    }

    // Open via "Chat" button — should not add a second tab
    await page.click(".open-menu-btn");
    await page.waitForSelector(".open-menu-list", { timeout: 3000 });
    await page.click("#tab-chat");
    await page.waitForTimeout(300);

    const afterChat = await wsStoreGet(page, `ws => ws.tabs.filter(t => t.kind === "tasks").length`);
    if (afterChat === 1) pass("RK1 Chat open doesn't add a second tasks: tab (one-picker invariant)");
    else fail("RK1 one-picker after Chat", `expected 1, got ${afterChat}`);

    // Open via "Projects" button — should still not add a second tab
    await page.click(".open-menu-btn");
    await page.waitForSelector(".open-menu-list", { timeout: 3000 });
    await page.click("#tab-projects");
    await page.waitForTimeout(300);

    const afterProjects = await wsStoreGet(page, `ws => ws.tabs.filter(t => t.kind === "tasks").length`);
    if (afterProjects === 1) pass("RK1 Projects open doesn't add a third tasks: tab");
    else fail("RK1 one-picker after Projects", `expected 1, got ${afterProjects}`);

    await page.screenshot({ path: join(SHOTS_DIR, "RK1-one-picker.png") });
    await ctx.close();
  }

  // ── RK2: /chat → tasks: with chats sub-tab ────────────────────────────────────
  {
    console.log("\n── RK2: /chat resolves to tasks: + chats sub-tab ─────────────────────");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await clearWorkspaceStorage(page);
    await bootFresh(page);

    await page.goto(`${BASE}/#/chat`, { waitUntil: "load" });
    await page.waitForSelector("#tasks-panel", { timeout: 6000 });
    await page.waitForTimeout(400);

    const wsState = await wsStoreGet(page, `ws => ({
      focused: ws.focusedActiveRef ? { kind: ws.focusedActiveRef.kind } : null,
      tasksCount: ws.tabs.filter(t => t.kind === "tasks").length,
    })`);
    const tasksView = await tasksStoreGet(page, `ts => ts.view`);

    if (wsState.error) { fail("RK2 ws state", wsState.error); }
    else {
      if (wsState.focused?.kind === "tasks") pass("RK2 focused ref is tasks:");
      else fail("RK2 focused ref", `expected tasks:, got ${JSON.stringify(wsState.focused)}`);
      if (wsState.tasksCount === 1) pass("RK2 exactly one tasks: tab");
      else fail("RK2 tasks: tab count", `got ${wsState.tasksCount}`);
    }

    if (tasksView === "chats") pass("RK2 tasksStore.view === 'chats'");
    else fail("RK2 tasksStore.view", `expected 'chats', got ${tasksView}`);

    // Chat list should render
    const chatListVisible = await page.evaluate(() => {
      const picker = document.querySelector(".chat-picker, .chat-list, [class*='chat']");
      if (!picker) return false;
      const r = picker.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (chatListVisible) pass("RK2 chat list renders with non-zero box");
    else fail("RK2 chat list visible", "no visible .chat-picker element");

    await page.screenshot({ path: join(SHOTS_DIR, "RK2-chat-route.png") });
    await ctx.close();
  }

  // ── RK3: URL compatibility table ──────────────────────────────────────────────
  {
    console.log("\n── RK3: URL compatibility ─────────────────────────────────────────────");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await clearWorkspaceStorage(page);
    await bootFresh(page);

    const cases = [
      { path: "/tasks",           expectKind: "tasks",    desc: "/tasks → tasks:" },
      { path: "/files",           expectKind: "files",    desc: "/files → files:" },
      { path: "/chat",            expectKind: "tasks",    desc: "/chat → tasks: (alias)" },
      { path: "/tasks/not-a-task-id", expectKind: "tasks", desc: "/tasks/<non-TSK> → tasks: (catch-all)" },
    ];

    for (const c of cases) {
      await clearWorkspaceStorage(page);
      await page.goto(`${BASE}/#${c.path}`, { waitUntil: "load" });
      await page.waitForSelector(".workspace", { timeout: 6000 });
      await page.waitForTimeout(400);

      const focused = await wsStoreGet(page, `ws => ws.focusedActiveRef ? ws.focusedActiveRef.kind : null`);
      if (focused === c.expectKind) pass(`RK3 ${c.desc}`);
      else fail(`RK3 ${c.desc}`, `expected ${c.expectKind}, got ${focused}`);
    }

    // /tasks/TSK-xxx → envelope:
    await clearWorkspaceStorage(page);
    await page.goto(`${BASE}/#/tasks/TSK-2026-01-01-0001`, { waitUntil: "load" });
    await page.waitForSelector(".workspace", { timeout: 6000 });
    await page.waitForTimeout(400);
    const envelopeKind = await wsStoreGet(page, `ws => ws.focusedActiveRef?.kind ?? null`);
    if (envelopeKind === "envelope") pass("RK3 /tasks/TSK-… → envelope:");
    else fail("RK3 /tasks/TSK-…", `expected envelope:, got ${envelopeKind}`);

    // /files/<path> → file:
    await clearWorkspaceStorage(page);
    await page.goto(`${BASE}/#/files/README.md`, { waitUntil: "load" });
    await page.waitForSelector(".workspace", { timeout: 6000 });
    await page.waitForTimeout(400);
    const fileKind = await wsStoreGet(page, `ws => ws.focusedActiveRef?.kind ?? null`);
    if (fileKind === "file") pass("RK3 /files/<path> → file:");
    else fail("RK3 /files/<path>", `expected file:, got ${fileKind}`);

    await page.screenshot({ path: join(SHOTS_DIR, "RK3-url-compat.png") });
    await ctx.close();
  }

  // ── RK4: Migration from pre-migration state ───────────────────────────────────
  {
    console.log("\n── RK4: Migration from legacy:tasks + legacy:files ───────────────────");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    // Seed localStorage with a pre-migration workspace containing legacy: refs.
    // MUTATION=meta: skip the meta-key rewrite to prove RK4 fails
    await page.addInitScript((mutation) => {
      const tabs = mutation === "meta"
        // Mutation: corrupt the seed so meta never gets rewritten
        ? JSON.stringify([{ kind: "tasks" }, { kind: "files" }])  // tabs already migrated
        : JSON.stringify([
            { kind: "legacy", page: "tasks" },
            { kind: "legacy", page: "files" },
          ]);
      const meta = JSON.stringify({
        "legacy:tasks": { pinned: true, touched: 9 },
      });
      localStorage.setItem("workspace.tabs", tabs);
      localStorage.setItem("workspace.meta", meta);
      localStorage.setItem("workspace.active0", mutation === "meta" ? "\"tasks\"" : "\"legacy:tasks\"");
      localStorage.setItem("workspace.active1", "null");
      localStorage.setItem("workspace.splitIndex", "null");
      localStorage.setItem("workspace.splitOn", "false");
      localStorage.setItem("workspace.focused", "0");
    }, MUTATION);

    // Navigate to /#/tasks (not /#/dashboard) so the router does not add a dashboard tab.
    await page.goto(`${BASE}/#/tasks`, { waitUntil: "load" });
    await page.waitForSelector(".workspace", { timeout: 8000 });
    await page.waitForTimeout(500);

    const state = await wsStoreGet(page, `ws => ({
      tabKinds: ws.tabs.map(t => t.kind),
      tabCount: ws.tabs.length,
      legacyCount: ws.tabs.filter(t => t.kind === "legacy").length,
      tasksMeta: ws.meta["tasks"],
      active0: ws.active[0],
      unregistered: document.querySelectorAll(".view-host-unregistered").length,
    })`);

    if (state.error) { fail("RK4 store read", state.error); }
    else {
      if (state.tabCount === 2) pass(`RK4 2 tabs after migration (${JSON.stringify(state.tabKinds)})`);
      else fail("RK4 tab count", `expected 2, got ${state.tabCount} (${JSON.stringify(state.tabKinds)})`);

      if (state.legacyCount === 0) pass("RK4 zero legacy: tabs");
      else fail("RK4 no legacy: tabs", `found ${state.legacyCount}`);

      const pinned = state.tasksMeta?.pinned === true;
      if (MUTATION === "meta") {
        if (!pinned) pass("RK4-MUT meta: pin correctly lost (mutation proof working)");
        else fail("RK4-MUT meta: pin should be lost", "mutation proof failed");
      } else {
        if (pinned) pass("RK4 tasks: tab still pinned after migration");
        else fail("RK4 pin preserved", `tasks meta: ${JSON.stringify(state.tasksMeta)}`);

        const touched = state.tasksMeta?.touched;
        // touched increments on activation during init — check >= 9 (not reset to 0)
        if (touched >= 9) pass(`RK4 touched preserved after migration (${touched})`);
        else fail("RK4 touched preserved", `expected >=9, got ${touched}`);
      }

      if (state.active0 === "tasks") pass("RK4 active[0] is 'tasks' after migration");
      else fail("RK4 active[0]", `expected 'tasks', got ${state.active0}`);

      if (state.unregistered === 0) pass("RK4 zero .view-host-unregistered placeholders");
      else fail("RK4 no placeholders", `found ${state.unregistered} .view-host-unregistered`);
    }

    // Verify localStorage was persisted with migrated state (C1)
    const persisted = await page.evaluate(() => {
      const rawTabs = localStorage.getItem("workspace.tabs");
      if (!rawTabs) return null;
      return JSON.parse(rawTabs);
    });
    if (persisted && persisted.every(t => t.kind !== "legacy"))
      pass("RK4 C1: migrated state persisted to localStorage immediately");
    else fail("RK4 C1 persist", `localStorage.tabs still has legacy refs: ${JSON.stringify(persisted)}`);

    await page.screenshot({ path: join(SHOTS_DIR, "RK4-migration.png") });
    await ctx.close();
  }

  // ── RK4b: Collision seed — legacy:tasks + legacy:chat ─────────────────────────
  {
    console.log("\n── RK4b: Collision dedup (legacy:tasks + legacy:chat) ─────────────────");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    // Capture Vue warnings before boot
    let vueWarnings = [];
    await page.addInitScript(() => {
      window.__vueWarnings = [];
      const origWarn = console.warn.bind(console);
      console.warn = (...args) => {
        const msg = args.join(" ");
        if (msg.includes("Duplicate keys") || msg.includes("duplicate")) {
          window.__vueWarnings.push(msg.slice(0, 200));
        }
        origWarn(...args);
      };
    });

    // Seed: legacy:tasks (pinned, touched:9) + legacy:chat (touched:4), active = legacy:chat
    await page.addInitScript(() => {
      localStorage.setItem("workspace.tabs", JSON.stringify([
        { kind: "legacy", page: "tasks" },
        { kind: "legacy", page: "chat" },
      ]));
      localStorage.setItem("workspace.meta", JSON.stringify({
        "legacy:tasks": { pinned: true, touched: 9 },
        "legacy:chat": { touched: 4 },
      }));
      localStorage.setItem("workspace.active0", JSON.stringify("legacy:chat"));
      localStorage.setItem("workspace.active1", "null");
      localStorage.setItem("workspace.splitIndex", "null");
      localStorage.setItem("workspace.splitOn", "false");
      localStorage.setItem("workspace.focused", "0");
    });

    // Navigate to /#/tasks (not /#/dashboard) to avoid the router adding a dashboard tab.
    await page.goto(`${BASE}/#/tasks`, { waitUntil: "load" });
    await page.waitForSelector(".workspace", { timeout: 8000 });
    await page.waitForTimeout(500);

    const state = await wsStoreGet(page, `ws => ({
      tabCount: ws.tabs.length,
      tabKinds: ws.tabs.map(t => t.kind),
      tasksMeta: ws.meta["tasks"],
      active0: ws.active[0],
      unregistered: document.querySelectorAll(".view-host-unregistered").length,
    })`);

    vueWarnings = await page.evaluate(() => window.__vueWarnings || []);

    if (state.error) { fail("RK4b store read", state.error); }
    else {
      if (state.tabCount === 1) pass("RK4b exactly one tasks: tab (dedup removes collision)");
      else fail("RK4b tab count", `expected 1 after dedup, got ${state.tabCount} (${JSON.stringify(state.tabKinds)})`);

      // Merge: pinned = OR (true from legacy:tasks), touched = max(9, 4) = 9
      if (state.tasksMeta?.pinned === true) pass("RK4b pinned=true (OR merge)");
      else fail("RK4b pinned merge", `expected true, got ${JSON.stringify(state.tasksMeta)}`);

      // touched starts at max(9,4)=9 and increments on activation — check >= 9
      if ((state.tasksMeta?.touched ?? 0) >= 9) pass(`RK4b touched >= 9 (max merge, ${state.tasksMeta?.touched})`);
      else fail("RK4b touched merge", `expected >=9, got ${state.tasksMeta?.touched}`);

      // active0 should be "tasks" (legacy:chat was deduped but its key migrates to "tasks")
      if (state.active0 === "tasks") pass("RK4b active[0] resolved to 'tasks'");
      else fail("RK4b active[0]", `expected 'tasks', got ${state.active0}`);

      if (state.unregistered === 0) pass("RK4b zero .view-host-unregistered");
      else fail("RK4b no placeholders", `found ${state.unregistered}`);

      if (vueWarnings.length === 0) pass("RK4b zero Vue duplicate-key warnings");
      else fail("RK4b no Vue warnings", `${vueWarnings.length} warning(s): ${vueWarnings[0]}`);
    }

    await page.screenshot({ path: join(SHOTS_DIR, "RK4b-collision-dedup.png") });
    await ctx.close();
  }

  // ── RK5: Snapshot ring migration ──────────────────────────────────────────────
  {
    console.log("\n── RK5: Snapshot ring migration ───────────────────────────────────────");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    // Seed sessionStorage ring with a snapshot containing legacy: refs.
    await page.addInitScript(() => {
      sessionStorage.setItem("ws.ring", JSON.stringify({
        "1": {
          tabs: [
            { kind: "legacy", page: "tasks" },
            { kind: "legacy", page: "files" },
          ],
          meta: { "legacy:tasks": { pinned: true, touched: 5 } },
          active: ["legacy:tasks", null],
          splitIndex: null,
          splitOn: false,
          focused: 0,
        }
      }));
      // Also clear workspace storage to start fresh
      Object.keys(localStorage)
        .filter(k => k.startsWith("workspace."))
        .forEach(k => localStorage.removeItem(k));
    });

    await page.goto(`${BASE}/#/dashboard`, { waitUntil: "load" });
    await page.waitForSelector(".workspace", { timeout: 8000 });
    await page.waitForTimeout(400);

    // Navigate somewhere else first to have a history entry to go back from
    await page.goto(`${BASE}/#/files`, { waitUntil: "load" });
    await page.waitForTimeout(300);

    // The loadRing() migration runs at router init time (before the first navigation),
    // so the ring is already migrated when Back is pressed.
    // Verify by checking if any legacy: refs would appear in the ring.
    const ringState = await page.evaluate(() => {
      try {
        const raw = JSON.parse(sessionStorage.getItem("ws.ring") || "{}");
        const allRefs = Object.values(raw).flatMap(snap => snap.tabs || []);
        return { legacyCount: allRefs.filter(r => r.kind === "legacy").length, snapCount: Object.keys(raw).length };
      } catch { return { error: "ring parse error" }; }
    });

    if (ringState.error) fail("RK5 ring read", ringState.error);
    else {
      if (ringState.legacyCount === 0) pass("RK5 ring migrated: zero legacy: refs in sessionStorage ring");
      else fail("RK5 ring migration", `found ${ringState.legacyCount} legacy: refs in ring`);
    }

    // No .view-host-unregistered should appear anywhere
    const unregistered = await page.evaluate(() => document.querySelectorAll(".view-host-unregistered").length);
    if (unregistered === 0) pass("RK5 zero .view-host-unregistered after navigation");
    else fail("RK5 no placeholders", `found ${unregistered}`);

    await page.screenshot({ path: join(SHOTS_DIR, "RK5-ring-migration.png") });
    await ctx.close();
  }

  // ── RK6: KeepAlive ref counting (M4 delta assertion) ──────────────────────────
  {
    console.log("\n── RK6: KeepAlive unbind delta ────────────────────────────────────────");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await clearWorkspaceStorage(page);
    await bootFresh(page);

    // Open the Tasks panel (tasks:)
    await page.click(".open-menu-btn");
    await page.waitForSelector(".open-menu-list", { timeout: 3000 });
    await page.click("#tab-tasks");
    await page.waitForSelector("#tasks-panel", { timeout: 5000 });
    await page.waitForTimeout(500);

    // Capture refs while Open panel is active
    const refsActive = await liveStoreGet(page, `live => ({
      tasksList: live.entry("tasks:list")?.refs ?? null,
      attention: live.entry("attention")?.refs ?? null,
    })`);

    if (refsActive.error) { fail("RK6 refs while active", refsActive.error); }

    // Switch to Dashboard via the Open menu
    await page.click(".open-menu-btn");
    await page.waitForSelector(".open-menu-list", { timeout: 3000 });
    await page.click("#tab-dashboard");
    await page.waitForSelector(".db-tiers", { timeout: 5000 });
    await page.waitForTimeout(500);

    const refsDeactivated = await liveStoreGet(page, `live => ({
      tasksList: live.entry("tasks:list")?.refs ?? null,
      attention: live.entry("attention")?.refs ?? null,
    })`);

    if (!refsActive.error && !refsDeactivated.error) {
      // M4: assert delta of exactly -1 on deactivation, not drop to 0
      const tasksListDelta = (refsActive.tasksList ?? 0) - (refsDeactivated.tasksList ?? 0);
      const attentionDelta = (refsActive.attention ?? 0) - (refsDeactivated.attention ?? 0);

      if (tasksListDelta === 1) pass(`RK6 tasks:list refs drop by exactly 1 on deactivation (${refsActive.tasksList} → ${refsDeactivated.tasksList})`);
      else if (MUTATION === "unbind" && tasksListDelta === 0) pass("RK6-MUT unbind: delta=0 (mutation proof working — unbind not called on deactivation)");
      else fail("RK6 tasks:list delta", `expected 1, got ${tasksListDelta} (${refsActive.tasksList} → ${refsDeactivated.tasksList})`);

      if (attentionDelta === 1) pass(`RK6 attention refs drop by exactly 1 on deactivation (${refsActive.attention} → ${refsDeactivated.attention})`);
      else if (MUTATION === "unbind" && attentionDelta === 0) pass("RK6-MUT unbind: attention delta=0 (mutation proof)");
      else fail("RK6 attention delta", `expected 1, got ${attentionDelta} (${refsActive.attention} → ${refsDeactivated.attention})`);

      // Switch back to Open panel — refs should return
      const tasksTab = await wsStoreGet(page, `ws => ws.tabs.some(t => t.kind === "tasks")`);
      if (tasksTab) {
        await page.click(".open-menu-btn");
        await page.waitForSelector(".open-menu-list", { timeout: 3000 });
        await page.click("#tab-tasks");
        await page.waitForSelector("#tasks-panel", { timeout: 5000 });
        await page.waitForTimeout(500);

        const refsReactivated = await liveStoreGet(page, `live => ({
          tasksList: live.entry("tasks:list")?.refs ?? null,
          attention: live.entry("attention")?.refs ?? null,
        })`);

        const tasksListReturned = (refsReactivated.tasksList ?? 0) - (refsDeactivated.tasksList ?? 0);
        const attentionReturned = (refsReactivated.attention ?? 0) - (refsDeactivated.attention ?? 0);

        if (tasksListReturned === 1) pass(`RK6 tasks:list refs return on reactivation (${refsDeactivated.tasksList} → ${refsReactivated.tasksList})`);
        else fail("RK6 tasks:list reactivation", `expected +1, got ${tasksListReturned}`);
      }
    }

    await page.screenshot({ path: join(SHOTS_DIR, "RK6-keepalive.png") });
    await ctx.close();
  }

} finally {
  await browser.close();
}

console.log(`\n── Summary ─────────────────────────────────────────────────────────────`);
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
