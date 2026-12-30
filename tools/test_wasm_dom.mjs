import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { launchHeadlessChrome, startStaticServer } from "./cdp_helper.mjs";

const DIST_DIR = path.resolve(process.argv[2] || "web/dist");
assert.ok(fs.existsSync(path.join(DIST_DIR, "index.html")), `Missing built web/dist/index.html at ${DIST_DIR}`);

const { server, baseUrl } = await startStaticServer(DIST_DIR);
const { page, evalJson, close } = await launchHeadlessChrome();

const consoleErrors = [];
const extReqs = [];
const fetchReqs = [];
await page.send("Page.enable");
await page.send("Runtime.enable");
await page.send("Network.enable");
page.on("Runtime.consoleAPICalled", (p) => { if (p.type === "error") consoleErrors.push(p); });
page.on("Runtime.exceptionThrown", (p) => consoleErrors.push(p));
page.on("Network.requestWillBeSent", (p) => {
  const u = p.request.url;
  if (!u.startsWith(baseUrl) && !u.startsWith("data:") && u !== "about:blank") extReqs.push(u);
  if (p.type === "Fetch" || p.type === "XHR") fetchReqs.push(u);
});

try {
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  await page.send("Page.navigate", { url: `${baseUrl}/?theme=light&still=1&scenario=torn-frame` });

  await evalJson(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 10000;
    const poll = () => {
      if (document.body?.dataset?.wasmReady === "1") return resolve(true);
      if (Date.now() > deadline) return reject(new Error("WASM ready timeout"));
      setTimeout(poll, 30);
    };
    poll();
  })`);

  const initial = await evalJson(`({
    theme: document.documentElement.getAttribute("data-theme"),
    overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    heroBottom: Math.round(document.getElementById("hero-plate").getBoundingClientRect().bottom),
    walBytes: Number(document.body.dataset.walBytes || 0),
    frameCount: document.querySelectorAll("[data-wal-frame]").length,
    corruptCount: document.querySelectorAll("[data-frame-status='ChecksumMismatch']").length,
    pillText: document.getElementById("recovery-pill").textContent.trim(),
    syscallCount: Number(document.body.dataset.syscallCount || 0)
  })`);

  assert.equal(initial.theme, "light");
  assert.equal(initial.overflowPx, 0, `Desktop overflow: ${initial.overflowPx}px`);
  assert.ok(initial.heroBottom <= 900, `Hero plate bottom (${initial.heroBottom}px) must fit in first 1440x900 viewport`);
  assert.ok(initial.walBytes > 12000, `Expected real WAL bytes > 12000, got ${initial.walBytes}`);
  assert.ok(initial.frameCount >= 4, `Expected >= 4 WAL frames, got ${initial.frameCount}`);
  assert.equal(initial.corruptCount, 1, "Frame 4 must show a staged ChecksumMismatch on load");
  assert.ok(initial.syscallCount > 10, `Expected live VFS syscalls, got ${initial.syscallCount}`);

  const afterCut = await evalJson(`(async () => {
    document.getElementById("btn-power-cut").click();
    await new Promise((r) => setTimeout(r, 80));
    return {
      pillText: document.getElementById("recovery-pill").textContent.trim(),
      recoveredRows: Number(document.body.dataset.recoveredRows || 0),
      syscallCount: Number(document.body.dataset.syscallCount || 0)
    };
  })()`);
  assert.match(afterCut.pillText, /walIndexRecover|recovered/i);
  assert.equal(afterCut.recoveredRows, 3, "SQLite recovery must preserve 3 committed rows and drop torn tx4");
  assert.ok(afterCut.syscallCount > initial.syscallCount, "Recovery must append real VFS syscalls");

  const afterSql = await evalJson(`(async () => {
    document.getElementById("tab-sql").click();
    document.getElementById("sql-input").value = "INSERT INTO ledger VALUES (99, 'live-web', 777);";
    document.getElementById("sql-conn-select").value = "0";
    document.getElementById("btn-exec-sql").click();
    document.getElementById("sql-input").value = "BEGIN; SELECT count(*) AS n FROM ledger;";
    document.getElementById("sql-conn-select").value = "1";
    document.getElementById("btn-exec-sql").click();
    await new Promise((r) => setTimeout(r, 50));
    const scrubber = document.getElementById("vfs-scrubber");
    scrubber.value = "0";
    scrubber.dispatchEvent(new Event("input"));
    return {
      queryText: document.getElementById("sql-result").textContent,
      scrubberMax: Number(scrubber.max),
      scrubberDetail: document.getElementById("vfs-step-detail").textContent,
      walBytes: Number(document.body.dataset.walBytes || 0)
    };
  })()`);
  assert.match(afterSql.queryText, /4/, "Conn B query must observe 4 rows after live Conn A insert");
  assert.ok(afterSql.scrubberMax >= 15, `Syscall scrubber should span >= 15 VFS events, got ${afterSql.scrubberMax}`);
  assert.match(afterSql.scrubberDetail, /xOpen|xRead|xWrite|xSync|xShm/);

  // Verify v0.2 URL-addressable scenarios (?scenario=multi-reader & ?scenario=stale-salt) boot cleanly in dark mode
  const extraScenarios = {};
  for (const scen of ["multi-reader", "stale-salt"]) {
    await page.send("Page.navigate", { url: `${baseUrl}/?theme=dark&still=1&scenario=${scen}` });
    await evalJson(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const poll = () => {
        if (document.body?.dataset?.wasmReady === "1") return resolve(true);
        if (Date.now() > deadline) return reject(new Error("WASM ready timeout for ${scen}"));
        setTimeout(poll, 30);
      };
      poll();
    })`);
    const s = await evalJson(`({
      theme: document.documentElement.getAttribute("data-theme"),
      selectedScenario: document.getElementById("scenario-select")?.value || "",
      overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      heroBottom: Math.round(document.getElementById("hero-plate").getBoundingClientRect().bottom),
      frameCount: document.querySelectorAll("[data-wal-frame]").length,
    })`);
    assert.equal(s.theme, "dark");
    assert.equal(s.selectedScenario, scen);
    assert.equal(s.overflowPx, 0, `${scen} dark overflow: ${s.overflowPx}px`);
    assert.ok(s.heroBottom <= 900, `${scen} dark heroBottom=${s.heroBottom} > 900`);
    assert.ok(s.frameCount >= 3, `${scen} expected >= 3 frames, got ${s.frameCount}`);
    extraScenarios[scen] = s;
  }

  assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(extReqs.length, 0, `External requests: ${JSON.stringify(extReqs)}`);
  assert.equal(fetchReqs.length, 0, `connect-src 'none' expects 0 fetch/XHR, saw ${JSON.stringify(fetchReqs)}`);

  console.log(JSON.stringify({ ok: true, initial, afterCut, afterSql, extraScenarios, consoleErrors: 0, extReqs: 0, fetchReqs: 0 }, null, 2));
} finally {
  await close();
  server.close();
}
