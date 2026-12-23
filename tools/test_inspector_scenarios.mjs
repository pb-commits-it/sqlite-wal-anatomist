import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";

const DIST_DIR = path.resolve(process.argv[2] || "web/dist");
assert.ok(fs.existsSync(path.join(DIST_DIR, "index.html")), `Missing web/dist at ${DIST_DIR}`);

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
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Content-Encoding": "gzip" });
    res.end(zlib.gzipSync(raw));
  } else {
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(raw);
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const userData = fs.mkdtempSync("/tmp/wal-insp-chrome-");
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
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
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
    close() { ws.close(); },
  };
}

const browser = await cdp(wsUrl);
const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
const page = await cdp(wsUrl.replace(/\/devtools\/browser\/.*/, `/devtools/page/${targetId}`));
await page.send("Page.enable");
await page.send("Runtime.enable");

async function evalJson(expr) {
  const r = await page.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "JS exception");
  return r.result.value;
}

try {
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  await page.send("Page.navigate", { url: `${baseUrl}/?theme=light&still=1&scenario=torn-frame` });

  await evalJson(`new Promise((resolve, reject) => {
    const end = Date.now() + 10000;
    const poll = () => {
      if (document.body?.dataset?.wasmReady === "1") return resolve(true);
      if (Date.now() > end) return reject(new Error("WASM timeout"));
      setTimeout(poll, 30);
    };
    poll();
  })`);

  // 1. Hex Loupe: synchronized struct-span highlight + immediate 1-bit XOR toggle + Undo + Main DB read-only lock
  const hexCheck = await evalJson(`(() => {
    document.getElementById("tab-hex").click();
    const hexGrid = document.getElementById("hex-grid");
    const spanBtn = document.querySelector("[data-span-field='wal.magic']");
    if (!hexGrid || !spanBtn) return { missing: true };
    spanBtn.click();
    const highlighted = document.querySelectorAll(".hex-byte.span-active").length;
    const firstWalByte = document.querySelector(".hex-byte[data-hex-offset='0']");
    const beforeHex = firstWalByte.textContent;
    firstWalByte.click();
    const afterHex = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;
    document.getElementById("btn-hex-undo").click();
    const undoneHex = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;

    // Switch to Main DB arena and confirm read-only guard blocks byte edit until unlocked
    document.getElementById("hex-arena-main").click();
    const dbByte0 = document.querySelector(".hex-byte[data-hex-offset='0']");
    const dbBefore = dbByte0.textContent;
    dbByte0.click();
    const dbStillLocked = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;
    document.getElementById("btn-unlock-db").click();
    document.querySelector(".hex-byte[data-hex-offset='0']").click();
    const dbAfterUnlock = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;
    document.getElementById("btn-hex-undo").click();
    return { missing: false, highlighted, beforeHex, afterHex, undoneHex, dbBefore, dbStillLocked, dbAfterUnlock };
  })()`);
  assert.equal(hexCheck.missing, false, "Interactive Hex Loupe (#hex-grid + [data-span-field]) must exist");
  assert.equal(hexCheck.highlighted, 4, "wal.magic span must highlight 4 bytes");
  assert.notEqual(hexCheck.beforeHex, hexCheck.afterHex, "Clicking WAL byte must XOR bit 0 immediately");
  assert.equal(hexCheck.undoneHex, hexCheck.beforeHex, "Undo button must restore original WAL byte");
  assert.equal(hexCheck.dbStillLocked, hexCheck.dbBefore, "Main DB bytes must stay read-only until unlocked");
  assert.notEqual(hexCheck.dbAfterUnlock, hexCheck.dbBefore, "Unlocking Main DB writes allows byte mutation");

  // 2. Main DB 4 KB B-Tree Cell Map
  const btreeCheck = await evalJson(`(() => {
    document.getElementById("tab-btree").click();
    const bar = document.getElementById("btree-byte-bar");
    const cells = document.querySelectorAll("#btree-cells-body tr").length;
    return { hasBar: Boolean(bar), cells };
  })()`);
  assert.equal(btreeCheck.hasBar, true, "B-Tree 4 KB byte layout bar must render");
  assert.ok(btreeCheck.cells >= 1, `Expected >= 1 decoded B-tree cell, got ${btreeCheck.cells}`);

  // 3. Flagship Slice 4 test: PASSIVE vs TRUNCATE while Conn B holds aReadMark[1] -> COMMIT -> 0 B WAL
  const shmCheck = await evalJson(`(() => {
    const sel = document.getElementById("scenario-select");
    sel.value = "reader-pin";
    sel.dispatchEvent(new Event("change"));
    document.getElementById("tab-shm").click();

    const passiveBtn = document.getElementById("btn-ckpt-passive");
    const truncBtn = document.getElementById("btn-ckpt-truncate");
    const relBtn = document.getElementById("btn-release-reader");
    if (!passiveBtn || !truncBtn || !relBtn) return { missing: true };

    passiveBtn.click();
    const afterPassiveWal = Number(document.body.dataset.walBytes || 0);
    truncBtn.click();
    const busyText = document.getElementById("ckpt-diff-card").textContent;
    const walWhilePinned = Number(document.body.dataset.walBytes || 0);

    relBtn.click();
    truncBtn.click();
    const walAfterRelease = Number(document.body.dataset.walBytes || 0);
    const finalText = document.getElementById("ckpt-diff-card").textContent;
    return { missing: false, afterPassiveWal, busyText, walWhilePinned, walAfterRelease, finalText };
  })()`);
  assert.equal(shmCheck.missing, false, "Interactive SHM checkpoint controls must exist");
  assert.match(shmCheck.busyText, /SQLITE_BUSY|partial/i, `TRUNCATE while pinned must report SQLITE_BUSY: ${shmCheck.busyText}`);
  assert.ok(shmCheck.walWhilePinned > 0, `WAL must remain > 0 B while Conn B holds aReadMark[1], got ${shmCheck.walWhilePinned}`);
  assert.equal(shmCheck.walAfterRelease, 0, `WAL must shrink to 0 B once Conn B commits and TRUNCATE runs, got ${shmCheck.walAfterRelease}`);

  console.log(JSON.stringify({ ok: true, hexCheck, btreeCheck, shmCheck }, null, 2));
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
