import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { launchHeadlessChrome, startStaticServer } from "./cdp_helper.mjs";

const DIST_DIR = path.resolve(process.argv[2] || "web/dist");
assert.ok(fs.existsSync(path.join(DIST_DIR, "index.html")), `Missing web/dist at ${DIST_DIR}`);

const { server, baseUrl } = await startStaticServer(DIST_DIR);
const { page, evalJson, close } = await launchHeadlessChrome();
await page.send("Page.enable");
await page.send("Runtime.enable");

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

  // 1. Hex Loupe: struct-span highlight + immediate 1-bit XOR + Undo + Main DB read-only guard + reset re-lock
  const hexCheck = await evalJson(`(() => {
    document.getElementById("tab-hex").click();
    const hexGrid = document.getElementById("hex-grid");
    const spanBtn = document.querySelector("[data-span-field='wal.magic']");
    if (!hexGrid || !spanBtn) return { missing: true };
    const stagedUndoEnabled = !document.getElementById("btn-hex-undo").disabled;
    spanBtn.click();
    const highlighted = document.querySelectorAll(".hex-byte.span-active").length;
    const firstWalByte = document.querySelector(".hex-byte[data-hex-offset='0']");
    const beforeHex = firstWalByte.textContent;
    firstWalByte.click();
    const afterHex = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;
    document.getElementById("btn-hex-undo").click();
    const undoneHex = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;

    document.getElementById("hex-arena-main").click();
    const dbByte0 = document.querySelector(".hex-byte[data-hex-offset='0']");
    const dbBefore = dbByte0.textContent;
    dbByte0.click();
    const dbStillLocked = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;
    document.getElementById("btn-unlock-db").click();
    document.querySelector(".hex-byte[data-hex-offset='0']").click();
    const dbAfterUnlock = document.querySelector(".hex-byte[data-hex-offset='0']").textContent;
    document.getElementById("btn-reset-scenario").click();
    const relockedAfterReset = document.getElementById("btn-unlock-db").getAttribute("aria-pressed") === "false";
    return { missing: false, stagedUndoEnabled, highlighted, beforeHex, afterHex, undoneHex, dbBefore, dbStillLocked, dbAfterUnlock, relockedAfterReset };
  })()`);
  assert.equal(hexCheck.missing, false, "Interactive Hex Loupe (#hex-grid + [data-span-field]) must exist");
  assert.equal(hexCheck.stagedUndoEnabled, true, "Staged Frame 4 flip must be undoable on load");
  assert.equal(hexCheck.highlighted, 4, "wal.magic span must highlight 4 bytes");
  assert.notEqual(hexCheck.beforeHex, hexCheck.afterHex, "Clicking WAL byte must XOR bit 0 immediately");
  assert.equal(hexCheck.undoneHex, hexCheck.beforeHex, "Undo button must restore original WAL byte");
  assert.equal(hexCheck.dbStillLocked, hexCheck.dbBefore, "Main DB bytes must stay read-only until unlocked");
  assert.notEqual(hexCheck.dbAfterUnlock, hexCheck.dbBefore, "Unlocking Main DB writes allows byte mutation");
  assert.equal(hexCheck.relockedAfterReset, true, "Resetting scenario must re-engage Main DB read-only lock");

  // 2. Main DB 4 KB B-Tree Cell Map
  const btreeCheck = await evalJson(`(() => {
    document.getElementById("tab-btree").click();
    const bar = document.getElementById("btree-byte-bar");
    const cells = document.querySelectorAll("#btree-cells-body tr").length;
    return { hasBar: Boolean(bar), cells };
  })()`);
  assert.equal(btreeCheck.hasBar, true, "B-Tree 4 KB byte layout bar must render");
  assert.ok(btreeCheck.cells >= 1, `Expected >= 1 decoded B-tree cell, got ${btreeCheck.cells}`);

  // 3. Multi-connection reader pin vs TRUNCATE checkpoint: SQLITE_BUSY -> COMMIT -> 0 B WAL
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
  await close();
  server.close();
}
