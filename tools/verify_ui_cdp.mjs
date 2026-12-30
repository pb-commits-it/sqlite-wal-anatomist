import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchHeadlessChrome, startStaticServer } from "./cdp_helper.mjs";

const args = process.argv.slice(2);
let DIST_DIR = path.resolve("web/dist");
let SHOTS_DIR = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--shots-dir" && args[i + 1]) SHOTS_DIR = path.resolve(args[++i]);
  else if (!args[i].startsWith("--")) DIST_DIR = path.resolve(args[i]);
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AXE_PATH = path.join(REPO_ROOT, "web", "node_modules", "axe-core", "axe.min.js");
const PLATE_LIGHT = path.join(REPO_ROOT, "assets", "architecture-light.svg");
const PLATE_DARK = path.join(REPO_ROOT, "assets", "architecture-dark.svg");

assert.ok(fs.existsSync(path.join(DIST_DIR, "index.html")), `Missing web/dist at ${DIST_DIR}`);
assert.ok(fs.existsSync(AXE_PATH), `Missing local axe-core at ${AXE_PATH}`);
assert.ok(fs.existsSync(PLATE_LIGHT), `Missing light architecture SVG plate at ${PLATE_LIGHT}`);
assert.ok(fs.existsSync(PLATE_DARK), `Missing dark architecture SVG plate at ${PLATE_DARK}`);

for (const plate of [PLATE_LIGHT, PLATE_DARK]) {
  const txt = fs.readFileSync(plate, "utf8");
  assert.ok(txt.includes("data:font/woff2;base64,"), `SVG plate must embed bundled WOFF2 fonts: ${plate}`);
  assert.ok(txt.includes('<metadata id="font-license">'), `SVG plate missing <metadata id="font-license">: ${plate}`);
  assert.ok(txt.includes("SIL OPEN FONT LICENSE Version 1.1"), `SVG plate missing SIL OFL 1.1 notice: ${plate}`);
  assert.ok(txt.includes('Reserved Font Name "Plex"'), `SVG plate missing IBM Plex RFN notice: ${plate}`);
}

const axeSrc = fs.readFileSync(AXE_PATH, "utf8");
if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

const { server, baseUrl } = await startStaticServer(DIST_DIR, {
  "/plate-light.svg": PLATE_LIGHT,
  "/plate-dark.svg": PLATE_DARK,
});
const { page, evalJson, close } = await launchHeadlessChrome();

await page.send("Page.enable");
await page.send("Runtime.enable");
await page.send("Network.enable");

let consoleErrors = [];
let extReqs = [];
let fetchReqs = [];
page.on("Runtime.consoleAPICalled", (p) => { if (p.type === "error") consoleErrors.push(p); });
page.on("Runtime.exceptionThrown", (p) => consoleErrors.push(p));
page.on("Network.requestWillBeSent", (p) => {
  const u = p.request.url;
  if (!u.startsWith(baseUrl) && !u.startsWith("data:") && !u.startsWith("blob:") && u !== "about:blank") extReqs.push(u);
  if (p.type === "Fetch" || p.type === "XHR") fetchReqs.push(u);
});

const VIEWPORTS = [
  [1024, 768],
  [1170, 800],
  [1280, 720],
  [1440, 900],
  [1920, 1080],
  [390, 844],
];
const THEMES = ["light", "dark"];
const TABS = ["tab-hex", "tab-btree", "tab-shm", "tab-sql"];

async function navigateAndReady(w, h, url) {
  consoleErrors = [];
  extReqs = [];
  fetchReqs = [];
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: w, height: h, deviceScaleFactor: 2, mobile: w <= 480,
  });
  await page.send("Page.navigate", { url });
  await evalJson(`new Promise((resolve, reject) => {
    const end = Date.now() + 10000;
    const poll = () => {
      if (document.body?.dataset?.wasmReady === "1") return resolve(true);
      if (Date.now() > end) return reject(new Error("WASM ready timeout"));
      setTimeout(poll, 25);
    };
    poll();
  })`);
  await evalJson("document.fonts.ready");
  await new Promise((r) => setTimeout(r, 80));
  await evalJson(`(() => { ${axeSrc}; return true; })()`);
}

async function auditCurrentState(label, w, h) {
  await evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const metrics = await evalJson(`(() => {
    const controls = Array.from(document.querySelectorAll("button, a[href], select, input, [role='tab']"))
      .filter((el) => {
        if (el.classList.contains("skip")) return false;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
      });
    const undersized = controls
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { tag: el.tagName, id: el.id || el.className, w: Math.round(r.width), h: Math.round(r.height) };
      })
      .filter((c) => c.h < 44 || c.w < 44);
    return {
      overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      heroBottom: Math.round(document.getElementById("hero-plate").getBoundingClientRect().bottom),
      fontsLoaded: Array.from(document.fonts).filter((f) => f.status === "loaded").length,
      walBytes: Number(document.body.dataset.walBytes || 0),
      undersized,
    };
  })()`);

  const axe = await evalJson(`axe.run(document).then((r) => ({
    violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help }))
  }))`);

  assert.equal(metrics.overflowPx, 0, `${label}: overflowPx=${metrics.overflowPx}`);
  assert.equal(consoleErrors.length, 0, `${label}: consoleErrors=${JSON.stringify(consoleErrors)}`);
  assert.equal(extReqs.length, 0, `${label}: extReqs=${JSON.stringify(extReqs)}`);
  assert.equal(fetchReqs.length, 0, `${label}: fetchReqs=${JSON.stringify(fetchReqs)}`);
  assert.equal(axe.violations.length, 0, `${label}: axe=${JSON.stringify(axe.violations)}`);
  assert.equal(metrics.undersized.length, 0, `${label}: <44px=${JSON.stringify(metrics.undersized)}`);
  if (w === 1440 && h === 900) {
    assert.ok(metrics.heroBottom <= 900, `${label}: heroBottom=${metrics.heroBottom} > 900`);
  }
  return metrics;
}

try {
  // 1. 12 viewport×theme × 4 inspection tabs = 48 UI states
  const report = [];
  let tabStatesVerified = 0;
  const heroHeadroom1440 = {};

  for (const [w, h] of VIEWPORTS) {
    for (const theme of THEMES) {
      await navigateAndReady(w, h, `${baseUrl}/?theme=${theme}&still=1&scenario=torn-frame`);
      let worstHeroBottom = 0;
      let fontsLoaded = 0;
      const tabResults = [];

      for (const tabId of TABS) {
        await evalJson(`(() => { document.getElementById(${JSON.stringify(tabId)}).click(); return true; })()`);
        const m = await auditCurrentState(`${w}x${h} ${theme} ${tabId}`, w, h);
        tabStatesVerified++;
        worstHeroBottom = Math.max(worstHeroBottom, m.heroBottom);
        fontsLoaded = m.fontsLoaded;
        tabResults.push({ tab: tabId, overflowPx: m.overflowPx, heroBottom: m.heroBottom, axe: 0 });
      }

      if (w === 1440 && h === 900) {
        heroHeadroom1440[`torn-frame:${theme}`] = {
          heroBottom: worstHeroBottom,
          heroHeadroomPx: 900 - worstHeroBottom,
        };
      }

      if (SHOTS_DIR) {
        await evalJson(`(() => { document.getElementById("tab-hex").click(); return true; })()`);
        const shot = await page.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(SHOTS_DIR, `app-${theme}-${w}x${h}.png`), Buffer.from(shot.data, "base64"));
      }
      report.push({
        viewport: `${w}x${h}`,
        theme,
        tabsVerified: tabResults.length,
        overflowPx: 0,
        heroBottom: worstHeroBottom,
        ...(w === 1440 && h === 900 ? { heroHeadroomPx: 900 - worstHeroBottom } : {}),
        fontsLoaded,
        axe: 0,
        consoleErrors: 0,
        extReqs: 0,
        fetchReqs: 0,
      });
    }
  }
  assert.equal(report.length, 12);
  assert.equal(tabStatesVerified, 48);

  // 2. 12 interactive v0.2 scenario states (desktop 1440x900 + mobile 390x844 × light/dark × 3 active v0.2 states)
  const scenarioReport = [];
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    for (const theme of THEMES) {
      // (a) multi-reader with active R1..R4 + shared R5 card
      await navigateAndReady(w, h, `${baseUrl}/?theme=${theme}&still=1&scenario=multi-reader`);
      await evalJson(`(() => {
        document.getElementById("tab-shm").click();
        document.querySelector("#reader-sim-grid [data-reader-slot='4'][data-reader-action='pin']").click();
        document.getElementById("btn-writer-append").click();
        document.querySelector("#reader-sim-grid [data-reader-slot='5'][data-reader-action='pin']").click();
        return true;
      })()`);
      const mMulti = await auditCurrentState(`${w}x${h} ${theme} multi-reader+R5`, w, h);
      if (w === 1440 && h === 900) {
        heroHeadroom1440[`multi-reader:${theme}`] = {
          heroBottom: mMulti.heroBottom,
          heroHeadroomPx: 900 - mMulti.heroBottom,
        };
      }
      scenarioReport.push({
        viewport: `${w}x${h}`,
        theme,
        state: "multi-reader-shared-R5",
        heroBottom: mMulti.heroBottom,
        overflowPx: 0,
        axe: 0,
      });

      // (b) stale-salt with #checksum-diff-card salt XOR grid
      await navigateAndReady(w, h, `${baseUrl}/?theme=${theme}&still=1&scenario=stale-salt`);
      const staleHits = await evalJson(`(() => {
        document.getElementById("tab-hex").click();
        return document.querySelectorAll("#checksum-diff-card .diff-xor-hit").length;
      })()`);
      assert.ok(staleHits > 0, `${w}x${h} ${theme} stale-salt: expected non-zero salt XOR hits`);
      const mStale = await auditCurrentState(`${w}x${h} ${theme} stale-salt`, w, h);
      if (w === 1440 && h === 900) {
        heroHeadroom1440[`stale-salt:${theme}`] = {
          heroBottom: mStale.heroBottom,
          heroHeadroomPx: 900 - mStale.heroBottom,
        };
      }
      scenarioReport.push({
        viewport: `${w}x${h}`,
        theme,
        state: "stale-salt-diff-card",
        heroBottom: mStale.heroBottom,
        overflowPx: 0,
        axe: 0,
      });

      // (c) Active 4-mode comparator (active-writer preset)
      const matrixRows = await evalJson(`(() => {
        document.getElementById("tab-shm").click();
        const sel = document.getElementById("ckpt-preset-select");
        sel.value = "active-writer";
        document.getElementById("btn-compare-all-ckpt").click();
        return document.querySelectorAll("#ckpt-matrix-body tr").length;
      })()`);
      assert.equal(matrixRows, 4, `${w}x${h} ${theme} active-writer comparator must render 4 rows`);
      const mCmp = await auditCurrentState(`${w}x${h} ${theme} comparator-active-writer`, w, h);
      if (w === 1440 && h === 900) {
        heroHeadroom1440[`comparator-active-writer:${theme}`] = {
          heroBottom: mCmp.heroBottom,
          heroHeadroomPx: 900 - mCmp.heroBottom,
        };
      }
      scenarioReport.push({
        viewport: `${w}x${h}`,
        theme,
        state: "comparator-active-writer",
        heroBottom: mCmp.heroBottom,
        overflowPx: 0,
        axe: 0,
      });
    }
  }
  assert.equal(scenarioReport.length, 12);

  // 3. Keyboard navigation audit across [role="tab"] (ArrowRight, ArrowLeft, Home, End)
  await navigateAndReady(1440, 900, `${baseUrl}/?theme=light&still=1&scenario=torn-frame`);
  const keyNav = await evalJson(`(() => {
    const readTabState = () => {
      const tabs = Array.from(document.querySelectorAll("[role='tab']"));
      const active = tabs.find((t) => t.getAttribute("aria-selected") === "true");
      return {
        activeId: active ? active.id : "",
        tabIndices: tabs.map((t) => t.tabIndex),
        focusedId: document.activeElement ? document.activeElement.id : "",
        visiblePanelId: Array.from(document.querySelectorAll("[role='tabpanel']")).find((p) => !p.hidden)?.id || "",
      };
    };
    const sendKey = (key) => {
      const cur = document.activeElement;
      cur.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      return readTabState();
    };
    document.getElementById("tab-hex").focus();
    const afterRight1 = sendKey("ArrowRight");
    const afterRight2 = sendKey("ArrowRight");
    const afterEnd = sendKey("End");
    const afterLeft = sendKey("ArrowLeft");
    const afterHome = sendKey("Home");
    return { afterRight1, afterRight2, afterEnd, afterLeft, afterHome };
  })()`);
  assert.equal(keyNav.afterRight1.activeId, "tab-btree");
  assert.equal(keyNav.afterRight1.focusedId, "tab-btree");
  assert.equal(keyNav.afterRight1.visiblePanelId, "panel-btree");
  assert.deepEqual(keyNav.afterRight1.tabIndices, [-1, 0, -1, -1]);
  assert.equal(keyNav.afterRight2.activeId, "tab-shm");
  assert.equal(keyNav.afterEnd.activeId, "tab-sql");
  assert.equal(keyNav.afterEnd.visiblePanelId, "panel-sql");
  assert.equal(keyNav.afterLeft.activeId, "tab-shm");
  assert.equal(keyNav.afterHome.activeId, "tab-hex");
  assert.deepEqual(keyNav.afterHome.tabIndices, [0, -1, -1, -1]);

  // 4. Architecture SVG plates check (light & dark)
  const plateChecks = [];
  for (const [name, route] of [["light", "/plate-light.svg"], ["dark", "/plate-dark.svg"]]) {
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 760, deviceScaleFactor: 2, mobile: false });
    await page.send("Page.navigate", { url: `${baseUrl}${route}` });
    await evalJson("document.fonts.ready");
    await new Promise((r) => setTimeout(r, 120));
    const check = await evalJson(`(() => {
      const rootTag = document.documentElement?.tagName || "";
      const hasParserError = document.querySelector("parsererror") !== null;
      const metaEl = document.getElementById("font-license");
      const metaText = metaEl ? (metaEl.textContent || "") : "";
      const texts = Array.from(document.querySelectorAll("text[data-max-w]"));
      const tight = [];
      for (const t of texts) {
        const maxW = Number(t.getAttribute("data-max-w"));
        const actualW = t.getComputedTextLength();
        const headroom = (maxW - actualW) / maxW;
        if (headroom < 0.08) tight.push({ text: t.textContent, actualW: Math.round(actualW), maxW, headroom: Number(headroom.toFixed(3)) });
      }
      return {
        rootTag,
        hasParserError,
        hasLicenseMeta: metaEl !== null,
        hasOfl11: metaText.includes("SIL OPEN FONT LICENSE Version 1.1"),
        hasPlexRfn: metaText.includes('Reserved Font Name "Plex"'),
        checked: texts.length,
        tight,
      };
    })()`);
    assert.equal(check.rootTag, "svg", `${name} SVG plate root tag must be 'svg', got '${check.rootTag}'`);
    assert.equal(check.hasParserError, false, `${name} SVG plate triggered XML parsererror`);
    assert.equal(check.hasLicenseMeta, true, `${name} SVG plate missing #font-license metadata node`);
    assert.equal(check.hasOfl11, true, `${name} SVG plate #font-license missing SIL OFL 1.1 text`);
    assert.equal(check.hasPlexRfn, true, `${name} SVG plate #font-license missing IBM Plex RFN notice`);
    assert.ok(check.checked > 0, `${name} SVG plate must annotate data-max-w bounds`);
    assert.equal(check.tight.length, 0, `${name} SVG plate headroom <8%: ${JSON.stringify(check.tight)}`);
    if (SHOTS_DIR) {
      const shot = await page.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(SHOTS_DIR, `plate-${name}.png`), Buffer.from(shot.data, "base64"));
    }
    plateChecks.push({ plate: name, ...check });
  }

  console.log(JSON.stringify({
    ok: true,
    viewportThemeStates: report.length,
    tabStatesVerified,
    scenarioStatesVerified: scenarioReport.length,
    keyboardNavVerified: true,
    heroHeadroom1440,
    report,
    scenarioReport,
    plateChecks,
  }, null, 2));
} finally {
  await close();
  server.close();
}
