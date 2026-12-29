// HT-hittargets.spec.mjs — Phase 6 step 3: hit targets (F5/D5)
//
// HT1: .files-throw-btn box ≥44×44 at 1440 (glyph may stay 18px — assert the button box)
// HT2: .files-breadcrumb button ≥44×44 at 1440 and 360
// HT3: .files-item height:
//       at 1440 (>600px viewport): height ≥28px (desktop rows stay compact)
//       at 360 (≤600px viewport): height ≥36px (thumb-tappable)
//       at 360: ≥10 rows visible in #files-list viewport (the density trade)
// HT4: Screenshots at both viewports, looked at before gate is called passed
//
// Mutation proof (MUTATION=1):
//   Remove min-height:44px from .files-throw-btn → HT1 red.
//   Remove @media (max-width:600px) min-height:36px → HT3 (360) red.
//
// Harness: dev test server at :4634, /api/* proxied to live daemon at :4632.
// HT is corpus-independent — it just needs some directory entries to render.
//
// Run:
//   UI_TEST_SKILL=/home/walter/workspace/.claude/skills/ui-test \
//   CARAVEL_BASE=http://127.0.0.1:4634 \
//   node tests/ui/phase6/HT-hittargets.spec.mjs
//
// Prerequisite: test server running:
//   bun run src/ui/test-server.ts start --port 4634 --ttl 0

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
const MUTATION = process.env.MUTATION === "1";
const SHOTS_DIR = join(__dirname, `.runs/ht-hittargets${MUTATION ? "-mut" : ""}`);
mkdirSync(SHOTS_DIR, { recursive: true });

let passed = 0;
let failed = 0;
function pass(label) { console.log(`✓ ${label}`); passed++; }
function fail(label, reason) { console.error(`✗ ${label}: ${reason}`); failed++; }

// ── Helpers ───────────────────────────────────────────────────────────────────

async function caravelApiPreflight(base) {
  try {
    const r = await fetch(`${base}/api/files/list?path=.`);
    if (!r.ok) return false;
    const d = await r.json();
    return !!d;
  } catch {
    return false;
  }
}

async function navigateToFiles(page) {
  await page.goto(`${BASE}/#/files`, { waitUntil: "load" });
  await page.waitForFunction(
    () => document.querySelectorAll(".files-item").length > 0,
    { timeout: 10000 }
  );
  await page.waitForTimeout(300);
}

// Navigate to agents/alice/memory — has file rows (for throw button) and 3 breadcrumb segments
async function navigateToAliceMemory(page) {
  await navigateToFiles(page);
  // Use the files store to load the directory directly (avoids chained directory clicks)
  await page.evaluate(() => {
    const vueApp = document.querySelector("#app")?.__vue_app__;
    const pinia = vueApp?.config?.globalProperties?.$pinia ?? window.__pinia;
    const files = pinia?._s?.get("files");
    if (files) files.loadDirectory("agents/alice/memory");
  });
  await page.waitForFunction(
    () => document.querySelectorAll(".files-item").length > 0 &&
          document.querySelector(".files-item")?.dataset.path?.startsWith("agents/alice/memory/"),
    { timeout: 8000 }
  );
  await page.waitForTimeout(200);
}

// Navigate to agents/alice — has 2 breadcrumb segments (for HT2 at desktop/mobile)
async function navigateToAlice(page) {
  await navigateToFiles(page);
  await page.evaluate(() => {
    const vueApp = document.querySelector("#app")?.__vue_app__;
    const pinia = vueApp?.config?.globalProperties?.$pinia ?? window.__pinia;
    const files = pinia?._s?.get("files");
    if (files) files.loadDirectory("agents/alice");
  });
  await page.waitForFunction(
    () => document.querySelectorAll(".files-item").length > 0 &&
          document.querySelector(".files-item")?.dataset.path?.startsWith("agents/alice/"),
    { timeout: 8000 }
  );
  await page.waitForTimeout(200);
}

// ── Preflight ─────────────────────────────────────────────────────────────────

const ok = await caravelApiPreflight(BASE);
if (!ok) {
  console.error(`HARNESS: ${BASE}/api/files/list not reachable — start the test server`);
  process.exit(1);
}

const browser = await chromium.launch({ headless: true });

const VIEWPORTS = [
  { width: 1440, height: 900, label: "1440×900" },
  { width: 360, height: 800, label: "360×800" },
];

try {
  for (const VP of VIEWPORTS) {
    console.log(`\n── HT specs [${VP.label}] ──────────────────────────────────────────`);
    const ctx = await browser.newContext({ viewport: VP });
    const page = await ctx.newPage();

    // HT1 and HT2 need a directory with file rows + breadcrumb segments
    await navigateToAliceMemory(page);

    // ── HT1: .files-throw-btn box ≥44×44 (at 1440 only — desktop assertion) ──
    if (VP.width >= 1440) {
      const throwBtns = await page.locator(".files-throw-btn").all();
      if (throwBtns.length === 0) {
        fail(`HT1 throw-btn [${VP.label}]`, "no throw buttons found (no file rows in agents/alice/memory?)");
      } else {
        const throwBox = await throwBtns[0].boundingBox();
        if (!throwBox) {
          fail(`HT1 throw-btn box [${VP.label}]`, "no bounding box — not rendered");
        } else if (throwBox.width >= 44 && throwBox.height >= 44) {
          pass(`HT1 throw-btn ≥44×44 [${VP.label}]: ${Math.round(throwBox.width)}×${Math.round(throwBox.height)}`);
        } else {
          fail(`HT1 throw-btn [${VP.label}]`, `${Math.round(throwBox.width)}×${Math.round(throwBox.height)} — want ≥44×44`);
        }
      }
    }

    // ── HT2: .files-breadcrumb button ≥44×44 ─────────────────────────────────
    // agents/alice/memory gives segments: ~ / agents / alice / memory
    const crumbBtns = await page.locator(".files-breadcrumb button").all();
    if (crumbBtns.length === 0) {
      fail(`HT2 breadcrumb buttons [${VP.label}]`, "no breadcrumb buttons found");
    } else {
      let allOk = true;
      for (const btn of crumbBtns) {
        const box = await btn.boundingBox();
        if (!box || box.width < 44 || box.height < 44) {
          allOk = false;
          fail(`HT2 breadcrumb btn [${VP.label}]`, `${box ? Math.round(box.width) + "×" + Math.round(box.height) : "no box"} — want ≥44×44`);
          break;
        }
      }
      if (allOk) {
        const firstBox = await crumbBtns[0].boundingBox();
        pass(`HT2 breadcrumb ≥44×44 (${crumbBtns.length} btns) [${VP.label}]: first ${Math.round(firstBox.width)}×${Math.round(firstBox.height)}`);
      }
    }

    // ── HT3a: .files-item row height ≥ expected value ────────────────────────
    const rows = await page.locator(".files-item").all();
    if (rows.length === 0) {
      fail(`HT3 row height [${VP.label}]`, "no .files-item rows found");
    } else {
      const rowBox = await rows[0].boundingBox();
      if (!rowBox) {
        fail(`HT3 row height [${VP.label}]`, "row has no bounding box");
      } else {
        const h = rowBox.height;
        const minExpected = VP.width <= 600 ? 36 : 28;
        const label = VP.width <= 600 ? "36px mobile" : "28px desktop";
        if (h >= minExpected) {
          pass(`HT3 row height ≥${label} [${VP.label}]: ${Math.round(h)}px`);
        } else {
          fail(`HT3 row height [${VP.label}]`, `${Math.round(h)}px — want ≥${minExpected}px (${label})`);
        }
      }
    }

    // ── HT3b (360 only): ≥10 rows visible in #files-list viewport ────────────
    if (VP.width <= 600) {
      // Navigate to root to get more rows (workspace root has many entries)
      await navigateToFiles(page);
      // Use clientHeight / row height ratio to count rows that fit in one screenful
      const densityResult = await page.evaluate(() => {
        const list = document.getElementById("files-list");
        const rows = Array.from(document.querySelectorAll(".files-item"));
        if (!list || rows.length === 0) return { error: "no list or rows", clientH: 0, rowH: 0, count: 0 };
        const clientH = list.clientHeight;
        const rowH = rows[0].getBoundingClientRect().height;
        // Count rows whose bounding rect intersects the list's clientHeight region
        const listRect = list.getBoundingClientRect();
        let count = 0;
        for (const row of rows) {
          const rr = row.getBoundingClientRect();
          if (rr.top < listRect.top + clientH && rr.bottom > listRect.top) count++;
        }
        return { clientH: Math.round(clientH), rowH: Math.round(rowH), count, totalRows: rows.length };
      });

      if (densityResult.error) {
        fail(`HT3 density [${VP.label}]`, densityResult.error);
      } else if (densityResult.count >= 10) {
        pass(`HT3 density ≥10 rows visible [${VP.label}]: ${densityResult.count} rows (clientH=${densityResult.clientH}, rowH=${densityResult.rowH})`);
      } else {
        fail(`HT3 density [${VP.label}]`, `only ${densityResult.count} rows visible (clientH=${densityResult.clientH}, rowH=${densityResult.rowH}, total=${densityResult.totalRows}) — want ≥10`);
      }
    }

    // ── HT4: Screenshot ───────────────────────────────────────────────────────
    await navigateToAliceMemory(page);
    const shotPath = join(SHOTS_DIR, `HT-${VP.width}x${VP.height}.png`);
    await page.screenshot({ path: shotPath, fullPage: false });
    pass(`HT4 screenshot [${VP.label}]: ${shotPath}`);

    await ctx.close();
  }
} finally {
  await browser.close();
}

console.log(`\n── Summary ──────────────────────────────────────────────────────────`);
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
