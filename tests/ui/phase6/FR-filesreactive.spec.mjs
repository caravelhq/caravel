// FR-filesreactive.spec.mjs — Phase 6 step 1: FilesPage reactive rewrite
//
// FR1: Row geometry — .files-item width ≈ #files-list width, height ≥ 28px
// FR2: Zero innerHTML writes inside #files-panel (the phase's headline claim)
// FR3: Branch selector — option count, box ≥120×24, HEAD option ends " (current)"
// FR4: Breadcrumb — 3 segment buttons ≥44×44 on agents/alice, clicking segment 1 → agents/
// FR5: Loading, empty, error states each render as one .files-loading with non-zero box
// FR6: .files-list is the scroll container with >30 entries
// FR7: Cold load < 4000ms; /api/files/list issued before /api/git/branches responds
//
// Mutation proof (MUTATION=1):
//   Replace v-for with one hard-coded row → FR1 red (single row, wrong width).
//   Restore an innerHTML write in the empty-state branch → FR2 red.
//
// Harness: test server at :4634, /api/* proxied to fixture daemon at :4636 (fixture-ws).
//
// Run:
//   UI_TEST_SKILL=/home/walter/workspace/.claude/skills/ui-test \
//   CARAVEL_BASE=http://127.0.0.1:4634 \
//   node tests/ui/phase6/FR-filesreactive.spec.mjs
//
// Prerequisite: fixture daemon and test server running:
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
const MUTATION = process.env.MUTATION === "1";
const SHOTS_DIR = join(__dirname, `.runs/fr-filesreactive${MUTATION ? "-mut" : ""}`);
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

async function filesStoreAction(page, fn) {
  return page.evaluate((fnStr) => {
    try {
      const vueApp = document.querySelector("#app")?.__vue_app__;
      const pinia = vueApp?.config?.globalProperties?.$pinia ?? window.__pinia;
      const files = pinia?._s?.get("files");
      if (!files) return { error: "no files store" };
      return new Function("files", `return (${fnStr})(files)`)(files);
    } catch (e) { return { error: String(e) }; }
  }, fn.toString());
}

async function resetFilesPage(page) {
  await page.evaluate(() => {
    Object.keys(localStorage)
      .filter((k) => k.startsWith("workspace.") || k.startsWith("files."))
      .forEach((k) => localStorage.removeItem(k));
  });
  await page.reload({ waitUntil: "load" });
  await page.waitForTimeout(500);
}

async function navigateToFiles(page) {
  await page.goto(`${BASE}/#/files`, { waitUntil: "load" });
  await page.waitForFunction(
    () => document.querySelectorAll(".files-item").length > 0,
    { timeout: 10000 }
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
  // ── FR2: Zero innerHTML writes (instrument once, all viewports) ───────────
  // Run at 1440 only — the assertion is about the template, not the viewport.
  {
    const VP = VIEWPORTS[0];
    console.log(`\n── FR2 innerHTML gate [${VP.label}] ──────────────────────────────────`);
    const ctx = await browser.newContext({ viewport: VP });
    const page = await ctx.newPage();

    // Inject the innerHTML setter hook BEFORE the app boots.
    await page.addInitScript(() => {
      window.__innerHTMLWrites = [];
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
      Object.defineProperty(Element.prototype, "innerHTML", {
        set(v) {
          let el = this;
          while (el) {
            if (el.id === "files-panel") {
              window.__innerHTMLWrites.push({
                tag: this.tagName,
                id: this.id || "",
                cls: this.className || "",
                val: String(v).slice(0, 60),
              });
              break;
            }
            el = el.parentElement;
          }
          return desc.set.call(this, v);
        },
        get: desc.get,
        configurable: true,
      });
    });

    await page.goto(BASE, { waitUntil: "load" });
    await resetFilesPage(page);
    await navigateToFiles(page);

    // Also navigate into Notes/ to exercise branch-select and breadcrumb rendering.
    await filesStoreAction(page, `async files => { await files.loadDirectory("Notes"); }`);
    await page.waitForTimeout(500);

    const writes = await page.evaluate(() => window.__innerHTMLWrites || []);
    if (writes.length === 0) {
      pass(`FR2 zero innerHTML setter calls inside #files-panel [${VP.label}]`);
    } else {
      fail(`FR2 zero innerHTML setter calls inside #files-panel [${VP.label}]`,
        `${writes.length} write(s): ${JSON.stringify(writes[0])}`);
    }

    await page.screenshot({ path: join(SHOTS_DIR, `FR2-no-innerhtml-${VP.label}.png`) });
    await ctx.close();
  }

  for (const VP of VIEWPORTS) {
    console.log(`\n── ${VP.label} ──────────────────────────────────────────────`);

    // ── FR1: Row geometry ─────────────────────────────────────────────────────
    {
      const ctx = await browser.newContext({ viewport: VP });
      const page = await ctx.newPage();
      await page.goto(BASE, { waitUntil: "load" });
      await resetFilesPage(page);
      await navigateToFiles(page);

      const geo = await page.evaluate(() => {
        const list = document.getElementById("files-list");
        const items = Array.from(document.querySelectorAll(".files-item"));
        if (!list || items.length === 0) return null;
        const listRect = list.getBoundingClientRect();
        const itemRects = items.slice(0, 5).map((el) => el.getBoundingClientRect());
        return {
          listW: listRect.width,
          count: items.length,
          rows: itemRects.map((r) => ({ w: Math.round(r.width), h: Math.round(r.height) }),),
        };
      });

      if (!geo) {
        fail(`FR1 row geometry [${VP.label}]`, "no #files-list or .files-item");
      } else {
        const tooNarrow = geo.rows.filter((r) => Math.abs(r.w - geo.listW) > 12);
        const tooShort  = geo.rows.filter((r) => r.h < 28);
        if (tooNarrow.length === 0) {
          pass(`FR1 each row width ≈ list width (${Math.round(geo.listW)}px, ${geo.count} rows) [${VP.label}]`);
        } else {
          fail(`FR1 row width ≈ list width [${VP.label}]`,
            `${tooNarrow.length} rows too narrow: ${JSON.stringify(tooNarrow[0])}, list=${Math.round(geo.listW)}`);
        }
        if (tooShort.length === 0) {
          pass(`FR1 each row height ≥ 28px [${VP.label}]`);
        } else {
          fail(`FR1 row height ≥ 28px [${VP.label}]`,
            `${tooShort.length} rows too short: ${JSON.stringify(tooShort[0])}`);
        }
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR1-row-geometry-${VP.label}.png`) });
      await ctx.close();
    }

    // ── FR3: Branch selector ──────────────────────────────────────────────────
    {
      const ctx = await browser.newContext({ viewport: VP });
      const page = await ctx.newPage();
      await page.goto(BASE, { waitUntil: "load" });
      await resetFilesPage(page);
      await navigateToFiles(page);

      // Wait for branches to load (refreshBranches runs in parallel with loadDirectory).
      await page.waitForFunction(
        () => {
          const sel = document.getElementById("files-branch-select");
          return sel && sel.options.length > 0;
        },
        { timeout: 5000 }
      ).catch(() => {});

      const branchGeo = await page.evaluate(() => {
        const sel = document.getElementById("files-branch-select");
        if (!sel) return null;
        const r = sel.getBoundingClientRect();
        const opts = Array.from(sel.options).map((o) => o.text);
        const pinia = document.querySelector("#app")?.__vue_app__?.config?.globalProperties?.$pinia ?? window.__pinia;
        const files = pinia?._s?.get("files");
        return {
          optCount: sel.options.length,
          branches: files?.branches?.length ?? -1,
          headOpt: opts.find((t) => t.endsWith(" (current)")) ?? null,
          hidden: sel.hidden,
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      });

      if (!branchGeo) {
        fail(`FR3 branch selector present [${VP.label}]`, "#files-branch-select not found");
      } else {
        // option count matches branches (allow +1 for absent-branch synthetic option)
        const expectedMin = branchGeo.branches;
        if (branchGeo.optCount >= expectedMin) {
          pass(`FR3 branch selector has ${branchGeo.optCount} option(s) (branches=${branchGeo.branches}) [${VP.label}]`);
        } else {
          fail(`FR3 branch selector option count [${VP.label}]`,
            `options=${branchGeo.optCount} branches=${branchGeo.branches}`);
        }
        // geometry when visible
        if (!branchGeo.hidden) {
          if (branchGeo.w >= 120 && branchGeo.h >= 24) {
            pass(`FR3 branch selector box ≥120×24 (${branchGeo.w}×${branchGeo.h}) [${VP.label}]`);
          } else {
            fail(`FR3 branch selector box ≥120×24 [${VP.label}]`, `${branchGeo.w}×${branchGeo.h}`);
          }
        } else {
          pass(`FR3 branch selector hidden (no git repo in root) [${VP.label}]`);
        }
        if (branchGeo.headOpt !== null) {
          pass(`FR3 HEAD option ends " (current)": "${branchGeo.headOpt}" [${VP.label}]`);
        } else {
          fail(`FR3 HEAD option ends " (current)" [${VP.label}]`, `options: ${JSON.stringify(branchGeo.optCount)}`);
        }
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR3-branch-selector-${VP.label}.png`) });
      await ctx.close();
    }

    // ── FR4: Breadcrumb ───────────────────────────────────────────────────────
    {
      const ctx = await browser.newContext({ viewport: VP });
      const page = await ctx.newPage();
      await page.goto(BASE, { waitUntil: "load" });
      await resetFilesPage(page);
      await navigateToFiles(page);

      // Navigate to agents/alice via store.
      await filesStoreAction(page, `async files => { await files.loadDirectory("agents/alice"); }`);
      await page.waitForFunction(
        () => {
          const crumb = document.getElementById("files-breadcrumb");
          return crumb && crumb.querySelectorAll("button").length >= 3;
        },
        { timeout: 5000 }
      ).catch(() => {});

      const crumbGeo = await page.evaluate(() => {
        const crumb = document.getElementById("files-breadcrumb");
        if (!crumb) return null;
        const btns = Array.from(crumb.querySelectorAll("button"));
        return {
          count: btns.length,
          boxes: btns.map((b) => {
            const r = b.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height), text: b.textContent?.trim() };
          }),
        };
      });

      if (!crumbGeo) {
        fail(`FR4 breadcrumb rendered for agents/alice [${VP.label}]`, "#files-breadcrumb not found");
      } else {
        // ~ / agents / alice = 3 buttons
        if (crumbGeo.count === 3) {
          pass(`FR4 breadcrumb has 3 segment buttons for agents/alice [${VP.label}]`);
        } else {
          fail(`FR4 breadcrumb segment count [${VP.label}]`,
            `expected 3, got ${crumbGeo.count}: ${JSON.stringify(crumbGeo.boxes.map((b) => b.text))}`);
        }
        const tooSmall = crumbGeo.boxes.filter((b) => b.w < 44 || b.h < 44);
        if (tooSmall.length === 0) {
          pass(`FR4 all breadcrumb buttons ≥44×44 [${VP.label}]`);
        } else {
          fail(`FR4 breadcrumb buttons ≥44×44 [${VP.label}]`,
            `${tooSmall.length} too small: ${JSON.stringify(tooSmall[0])}`);
        }
      }

      // Click segment 1 (index 1 = "agents") and verify navigation.
      await page.evaluate(() => {
        const crumb = document.getElementById("files-breadcrumb");
        const btns = crumb ? Array.from(crumb.querySelectorAll("button")) : [];
        if (btns[1]) btns[1].click();
      });
      await page.waitForTimeout(400);

      const afterDir = await filesStoreAction(page, `files => files.currentDir`);
      if (afterDir === "agents") {
        pass(`FR4 clicking segment 1 navigates to agents/ [${VP.label}]`);
      } else {
        fail(`FR4 clicking segment 1 navigates to agents/ [${VP.label}]`,
          `currentDir=${JSON.stringify(afterDir)}`);
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR4-breadcrumb-${VP.label}.png`) });
      await ctx.close();
    }

    // ── FR5: Loading / empty / error states ───────────────────────────────────
    {
      const ctx = await browser.newContext({ viewport: VP });
      const page = await ctx.newPage();
      await page.goto(BASE, { waitUntil: "load" });
      await resetFilesPage(page);

      // 5a: Loading state — intercept and delay only the FIRST /api/files/list.
      // Use a handled flag so subsequent requests pass through immediately.
      let releaseFirst;
      let firstHandled = false;
      await page.route("**/api/files/list**", async (route) => {
        if (firstHandled) {
          await route.continue();
          return;
        }
        firstHandled = true;
        await new Promise((r) => { releaseFirst = r; });
        await route.continue();
      });

      await page.goto(`${BASE}/#/files`, { waitUntil: "load" });
      await page.waitForTimeout(200);

      const loadingGeo = await page.evaluate(() => {
        const el = document.querySelector(".files-loading");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), text: el.textContent?.trim() };
      });

      if (loadingGeo && loadingGeo.h > 0 && loadingGeo.w > 0) {
        pass(`FR5 loading state renders with non-zero box (${loadingGeo.w}×${loadingGeo.h}) [${VP.label}]`);
      } else {
        fail(`FR5 loading state renders with non-zero box [${VP.label}]`,
          loadingGeo ? `${loadingGeo.w}×${loadingGeo.h}` : ".files-loading not found");
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR5a-loading-${VP.label}.png`) });
      // Release the held request and wait for files to finish loading.
      releaseFirst?.();
      await page.waitForFunction(
        () => !document.querySelector(".files-loading") || document.querySelectorAll(".files-item").length > 0,
        { timeout: 5000 }
      ).catch(() => {});
      await page.waitForTimeout(300);

      // 5b: Empty state — navigate to .fr-empty (empty dir in fixture-ws).
      await filesStoreAction(page, `async files => { await files.loadDirectory(".fr-empty"); }`);
      await page.waitForFunction(
        () => {
          const loading = document.querySelector(".files-loading");
          const items = document.querySelectorAll(".files-item");
          return loading || items.length > 0;
        },
        { timeout: 5000 }
      ).catch(() => {});
      await page.waitForTimeout(200);

      const emptyGeo = await page.evaluate(() => {
        const el = document.querySelector(".files-loading");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), text: el.textContent?.trim() };
      });

      if (emptyGeo && emptyGeo.h > 0 && emptyGeo.w > 0) {
        pass(`FR5 empty state renders with non-zero box (${emptyGeo.w}×${emptyGeo.h}) [${VP.label}]`);
      } else {
        fail(`FR5 empty state renders with non-zero box [${VP.label}]`,
          emptyGeo ? `${emptyGeo.w}×${emptyGeo.h}` : ".files-loading not in DOM (entries rendered instead?)");
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR5b-empty-${VP.label}.png`) });

      // 5c: Error state — navigate to a path that does not exist.
      await filesStoreAction(page, `async files => { await files.loadDirectory("nonexistent-path-xyzzy"); }`);
      await page.waitForFunction(
        () => {
          const loading = document.querySelector(".files-loading");
          return loading && loading.textContent?.includes("Error");
        },
        { timeout: 5000 }
      ).catch(() => {});
      await page.waitForTimeout(200);

      const errorGeo = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll(".files-loading"));
        const errEl = els.find((e) => e.textContent?.includes("Error"));
        if (!errEl) return null;
        const r = errEl.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), text: errEl.textContent?.trim().slice(0, 80) };
      });

      if (errorGeo && errorGeo.h > 0 && errorGeo.w > 0) {
        pass(`FR5 error state renders with non-zero box (${errorGeo.w}×${errorGeo.h}) [${VP.label}]`);
      } else {
        fail(`FR5 error state renders with non-zero box [${VP.label}]`,
          errorGeo ? `${errorGeo.w}×${errorGeo.h}` : `.files-loading[text*=Error] not found`);
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR5c-error-${VP.label}.png`) });
      await ctx.close();
    }

    // ── FR6: .files-list is the scroll container ──────────────────────────────
    {
      const ctx = await browser.newContext({ viewport: VP });
      const page = await ctx.newPage();
      await page.goto(BASE, { waitUntil: "load" });
      await resetFilesPage(page);
      await navigateToFiles(page);

      // Seed 30+ entries.
      const scrollGeo = await page.evaluate(() => {
        const list = document.querySelector(".files-list");
        const proto = document.querySelector(".files-item");
        if (!list || !proto) return null;
        for (let i = 0; i < 35; i++) {
          const clone = proto.cloneNode(true);
          clone.dataset.seeded = String(i);
          list.appendChild(clone);
        }
        return {
          overflowY: getComputedStyle(list).overflowY,
          scrollH: list.scrollHeight,
          clientH: list.clientHeight,
        };
      });

      if (!scrollGeo) {
        fail(`FR6 scroll container [${VP.label}]`, "no .files-list or .files-item");
      } else {
        if (scrollGeo.overflowY === "auto" || scrollGeo.overflowY === "scroll") {
          pass(`FR6 .files-list overflow-y: ${scrollGeo.overflowY} [${VP.label}]`);
        } else {
          fail(`FR6 .files-list overflow-y [${VP.label}]`, `overflow-y: ${scrollGeo.overflowY}`);
        }
        if (scrollGeo.scrollH > scrollGeo.clientH) {
          pass(`FR6 scrollHeight (${scrollGeo.scrollH}) > clientHeight (${scrollGeo.clientH}) [${VP.label}]`);
        } else {
          fail(`FR6 scroll engages [${VP.label}]`, `scrollH ${scrollGeo.scrollH} <= clientH ${scrollGeo.clientH}`);
        }
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR6-scroll-${VP.label}.png`) });
      await ctx.close();
    }

    // ── FR7: Cold load timing + parallel request ordering ─────────────────────
    // Run at 1440 only (timing is not viewport-dependent).
    if (VP.width === 1440) {
      const ctx = await browser.newContext({ viewport: VP });
      const page = await ctx.newPage();

      // Track FIRST request start and FIRST response end times.
      // Only record the first occurrence — the re-issue in onMounted would overwrite
      // the parallel-fetch timing if we used =, turning a parallel green into a serial red.
      const requests = { filesList: null, gitBranches: null };
      const responses = { filesList: null, gitBranches: null };

      page.on("request", (req) => {
        const url = req.url();
        if (url.includes("/api/files/list") && requests.filesList === null) requests.filesList = Date.now();
        if (url.includes("/api/git/branches") && requests.gitBranches === null) requests.gitBranches = Date.now();
      });
      page.on("response", (res) => {
        const url = res.url();
        if (url.includes("/api/files/list") && responses.filesList === null) responses.filesList = Date.now();
        if (url.includes("/api/git/branches") && responses.gitBranches === null) responses.gitBranches = Date.now();
      });

      // Clear any persisted files.* state so this is a genuine cold load.
      await page.goto(BASE, { waitUntil: "load" });
      await page.evaluate(() => {
        Object.keys(localStorage)
          .filter((k) => k.startsWith("files.") || k.startsWith("workspace."))
          .forEach((k) => localStorage.removeItem(k));
      });

      const t0 = Date.now();
      await page.goto(`${BASE}/#/files`, { waitUntil: "load" });
      await page.waitForFunction(
        () => document.querySelectorAll(".files-item").length > 0,
        { timeout: 8000 }
      );
      const elapsed = Date.now() - t0;

      if (elapsed < 4000) {
        pass(`FR7 cold load < 4000ms (${elapsed}ms) [${VP.label}]`);
      } else {
        fail(`FR7 cold load < 4000ms [${VP.label}]`, `took ${elapsed}ms`);
      }

      // files/list must have been issued before git/branches responded.
      const flStart = requests.filesList;
      const gbEnd   = responses.gitBranches;

      if (flStart !== null && gbEnd !== null && flStart < gbEnd) {
        pass(`FR7 /api/files/list issued (t+${flStart - t0}ms) before /api/git/branches responded (t+${gbEnd - t0}ms) [${VP.label}]`);
      } else if (flStart === null) {
        fail(`FR7 request ordering [${VP.label}]`, "/api/files/list request not observed");
      } else if (gbEnd === null) {
        fail(`FR7 request ordering [${VP.label}]`, "/api/git/branches response not observed");
      } else {
        fail(`FR7 request ordering [${VP.label}]`,
          `files/list started at t+${flStart - t0}ms, branches responded at t+${gbEnd - t0}ms (not parallel)`);
      }

      // Also assert both requests started within 200ms of each other (genuine parallelism).
      if (flStart !== null && requests.gitBranches !== null) {
        const skew = Math.abs(flStart - requests.gitBranches);
        if (skew < 200) {
          pass(`FR7 both fetches started within 200ms of each other (skew ${skew}ms) [${VP.label}]`);
        } else {
          fail(`FR7 parallel fetch skew [${VP.label}]`,
            `files/list at t+${flStart - t0}ms, branches at t+${requests.gitBranches - t0}ms (skew ${skew}ms)`);
        }
      }

      await page.screenshot({ path: join(SHOTS_DIR, `FR7-cold-load-${VP.label}.png`) });
      await ctx.close();
    }
  }
} finally {
  await browser.close();
}

const total = passed + failed;
console.log(`\n${passed}/${total} passed${failed ? `, ${failed} failed` : ""}.`);
process.exit(failed > 0 ? 1 : 0);
