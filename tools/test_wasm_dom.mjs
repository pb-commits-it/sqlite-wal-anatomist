import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";

const DIST_DIR = path.resolve(process.argv[2] || "web/dist");
assert.ok(fs.existsSync(path.join(DIST_DIR, "index.html")), `Missing built web/dist/index.html at ${DIST_DIR}`);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

const CHROME_BIN =
  process.env.CHROME_BIN ||
  ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) =>
    fs.existsSync(p)
  );
assert.ok(CHROME_BIN, "No headless Chrome binary found");

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const full = path.resolve(DIST_DIR, rel);
  if (!full.startsWith(DIST_DIR + path.sep) || !fs.existsSync(full)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const ext = path.extname(full);
  const raw = fs.readFileSync(full);
  const accept = req.headers["accept-encoding"] || "";
  if (accept.includes("gzip") && [".html", ".css", ".js", ".svg", ".json"].includes(ext)) {
    const gz = zlib.gzipSync(raw);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Content-Encoding": "gzip" });
    res.end(gz);
  } else {
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(raw);
  }
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const userData = fs.mkdtempSync("/tmp/wal-dom-chrome-");
const chrome = spawn(
  CHROME_BIN,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--remote-debugging-port=0",
    `--user-data-dir=${userData}`,
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TMPDIR: "/tmp" } }
);

const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  const t = setTimeout(() => reject(new Error("Chrome CDP timeout")), 15000);
  chrome.stderr.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { clearTimeout(t); resolve(m[1]); }
  });
  chrome.on("exit", (code) => { clearTimeout(t); reject(new Error(`Chrome exited ${code}: ${buf}`)); });
});

async function cdp(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  };
  return {
    send(method, params = {}) {
      return new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { res, rej });
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    close() { ws.close(); },
  };
}

const browser = await cdp(wsUrl);
const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
const page = await cdp(wsUrl.replace(/\/devtools\/browser\/.*/, `/devtools/page/${targetId}`));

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

async function evalJson(expr) {
  const r = await page.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "JS exception");
  return r.result.value;
}

try {
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  await page.send("Page.navigate", { url: `${baseUrl}/?theme=light&still=1&scenario=torn-frame` });

  // Wait for live WASM hydration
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
  assert.equal(initial.corruptCount, 1, "Q1: Frame 4 must be staged with 1-bit ChecksumMismatch on load");
  assert.ok(initial.syscallCount > 10, `Expected live VFS syscalls, got ${initial.syscallCount}`);

  // Click primary "Simulate Power Cut & Recover" -> real SQLite walIndexRecover()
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

  // Open SQL & VFS Scrubber tab and execute live Conn A write + Conn B pinned read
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

  assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(extReqs.length, 0, `External requests: ${JSON.stringify(extReqs)}`);
  assert.equal(fetchReqs.length, 0, `Q4 violation: connect-src 'none' expects 0 fetch/XHR, saw ${JSON.stringify(fetchReqs)}`);

  console.log(JSON.stringify({ ok: true, initial, afterCut, afterSql, consoleErrors: 0, extReqs: 0, fetchReqs: 0 }, null, 2));
} finally {
  page.close();
  browser.close();
  chrome.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => { chrome.kill("SIGKILL"); resolve(); }, 2000);
    chrome.once("exit", () => { clearTimeout(t); resolve(); });
  });
  server.close();
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
