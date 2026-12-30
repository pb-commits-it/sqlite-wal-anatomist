import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchHeadlessChrome, startStaticServer } from "./cdp_helper.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.resolve(process.argv[2] || "web/dist");
assert.ok(fs.existsSync(path.join(DIST_DIR, "index.html")), `Missing web/dist at ${DIST_DIR}`);

const { server, baseUrl } = await startStaticServer(DIST_DIR);
const { page, evalJson, close } = await launchHeadlessChrome();
await page.send("Page.enable");
await page.send("Runtime.enable");
await page.send("Network.enable");
await page.send("DOM.enable");

const consoleErrors = [];
const extReqs = [];
const fetchReqs = [];
const downloads = [];
page.on("Runtime.consoleAPICalled", (p) => { if (p.type === "error") consoleErrors.push(p); });
page.on("Runtime.exceptionThrown", (p) => consoleErrors.push(p));
page.on("Network.requestWillBeSent", (p) => {
  const u = p.request.url;
  if (!u.startsWith(baseUrl) && !u.startsWith("data:") && !u.startsWith("blob:") && u !== "about:blank") extReqs.push(u);
  if (p.type === "Fetch" || p.type === "XHR") fetchReqs.push(u);
});
page.on("Page.downloadWillBegin", (p) => downloads.push(p.suggestedFilename));

const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "wal-anatomist-dl-"));
await page.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir });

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

  // 0. Bi-directional sync: Hex Loupe window, #flip-frame-select, and hero WAL frame strip must always agree
  const syncCheck = await evalJson(`(() => {
    const sel = document.getElementById("flip-frame-select");
    const win = document.getElementById("hex-window-label");
    const readSync = () => ({
      winLabel: win ? win.textContent.trim() : "",
      selectVal: sel ? sel.value : "",
      selectText: sel && sel.selectedOptions[0] ? sel.selectedOptions[0].textContent.trim() : "",
      heroSelected: document.querySelector("[data-wal-frame].selected")?.dataset?.walFrame || "",
      walArenaActive: document.getElementById("hex-arena-wal")?.getAttribute("aria-pressed") === "true",
    });

    const onLoad = readSync();

    // Selecting Frame 2 from dropdown moves the Hex Loupe and updates hero strip
    sel.value = "2";
    sel.dispatchEvent(new Event("change"));
    const afterSelectF2 = readSync();

    // Clicking Frame 3 cell in hero WAL strip updates dropdown and moves Hex Loupe
    document.querySelector("[data-wal-frame='3']").click();
    const afterClickF3 = readSync();

    // Clicking a decoded span in Frame 5 updates dropdown and hero strip
    document.querySelector("[data-span-field='f5.cksum']").click();
    const afterSpanF5 = readSync();

    // Selecting Frame 1 while viewing main.db switches back to -wal and focuses Frame 1
    document.getElementById("hex-arena-main").click();
    sel.value = "1";
    sel.dispatchEvent(new Event("change"));
    const afterMainToF1 = readSync();

    // Reset restores Frame 4 agreement
    document.getElementById("btn-reset-scenario").click();
    const afterReset = readSync();

    return { onLoad, afterSelectF2, afterClickF3, afterSpanF5, afterMainToF1, afterReset };
  })()`);
  assert.match(syncCheck.onLoad.winLabel, /^0x3068\.\.0x30e8\b/, `Initial Hex Loupe window should focus Frame 4: ${syncCheck.onLoad.winLabel}`);
  assert.equal(syncCheck.onLoad.selectVal, "4", `Initial #flip-frame-select must agree with Frame 4 window (got ${syncCheck.onLoad.selectVal}: ${syncCheck.onLoad.selectText})`);
  assert.match(syncCheck.onLoad.selectText, /^Frame 4\b/);
  assert.equal(syncCheck.onLoad.heroSelected, "4");

  assert.match(syncCheck.afterSelectF2.winLabel, /^0x1038\.\.0x10b8\b/, `Selecting Frame 2 must move loupe to 0x1038..0x10b8: ${syncCheck.afterSelectF2.winLabel}`);
  assert.equal(syncCheck.afterSelectF2.selectVal, "2");
  assert.equal(syncCheck.afterSelectF2.heroSelected, "2");

  assert.match(syncCheck.afterClickF3.winLabel, /^0x2050\.\.0x20d0\b/, `Clicking Frame 3 cell must move loupe to 0x2050..0x20d0: ${syncCheck.afterClickF3.winLabel}`);
  assert.equal(syncCheck.afterClickF3.selectVal, "3", `Clicking Frame 3 cell must update #flip-frame-select to 3 (got ${syncCheck.afterClickF3.selectVal})`);
  assert.equal(syncCheck.afterClickF3.heroSelected, "3");

  assert.match(syncCheck.afterSpanF5.winLabel, /^0x4090\.\.0x4110\b/, `Clicking f5.cksum span must move loupe to Frame 5 checksum (+0x4090): ${syncCheck.afterSpanF5.winLabel}`);
  assert.equal(syncCheck.afterSpanF5.selectVal, "5");
  assert.equal(syncCheck.afterSpanF5.heroSelected, "5");

  assert.equal(syncCheck.afterMainToF1.walArenaActive, true, "Selecting a WAL frame from main.db arena must switch to -wal");
  assert.match(syncCheck.afterMainToF1.winLabel, /^0x0020\.\.0x00a0\b/, `Selecting Frame 1 must move loupe to 0x0020..0x00a0: ${syncCheck.afterMainToF1.winLabel}`);
  assert.equal(syncCheck.afterMainToF1.selectVal, "1");
  assert.equal(syncCheck.afterMainToF1.heroSelected, "1");

  assert.match(syncCheck.afterReset.winLabel, /^0x3068\.\.0x30e8\b/);
  assert.equal(syncCheck.afterReset.selectVal, "4");
  assert.equal(syncCheck.afterReset.heroSelected, "4");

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

  // 4. Multi-reader snapshot isolation, R5 READ4 slot sharing (F2), BUSY_SNAPSHOT (517), stepped backfill & heroBottom <= 900
  const multiReaderCheck = await evalJson(`(() => {
    const sel = document.getElementById("scenario-select");
    const hasOpt = Array.from(sel.options).some((o) => o.value === "multi-reader");
    if (!hasOpt) return { missingScenario: true };
    sel.value = "multi-reader";
    sel.dispatchEvent(new Event("change"));
    document.getElementById("tab-shm").click();

    const heroBottom = Math.round(document.getElementById("hero-plate").getBoundingClientRect().bottom);
    const grid = document.getElementById("reader-sim-grid");
    const appendBtn = document.getElementById("btn-writer-append");
    if (!grid || !appendBtn) return { missingScenario: false, missingControls: true, heroBottom };

    const clickReader = (slot, action) => {
      const btn = grid.querySelector("[data-reader-slot='" + slot + "'][data-reader-action='" + action + "']");
      if (!btn) throw new Error("Missing reader button slot=" + slot + " action=" + action);
      btn.click();
    };
    const cardText = (slot) => grid.querySelector("[data-reader-card='" + slot + "']")?.textContent || "";
    const backfillNow = () => {
      const m = /nBackfill=(\\d+)/.exec(document.getElementById("isolation-summary")?.textContent || "");
      return m ? Number(m[1]) : -1;
    };

    const initialLocks = document.getElementById("shm-locks-body").textContent;
    const initialSummary = document.getElementById("isolation-summary")?.textContent || "";

    // F2: F5 is already committed in multi-reader scenario -> R4 takes READ4 at mark 5 (5 rows)
    clickReader(4, "pin");
    const r4Card = cardText(4);

    // Conn A appends F6, then R5 pins -> shares READ4 at mark 5 while reading snapshot F6 (6 rows)
    appendBtn.click();
    clickReader(5, "pin");
    const r5Card = cardText(5);
    const r5Pill = document.getElementById("recovery-pill").textContent;
    const locksAfterR5 = document.getElementById("shm-locks-body").textContent;

    // Stale R1 write upgrade -> deterministic SQLITE_BUSY_SNAPSHOT (517) while keeping R1 snapshot
    clickReader(1, "upgrade");
    const busySnapPill = document.getElementById("recovery-pill").textContent;
    clickReader(1, "query");
    const r1CardAfterUpgrade = cardText(1);

    // Release R1 -> R2 -> R3 -> R4 and run PASSIVE after each -> nBackfill steps 2 -> 3 -> 5 -> 5
    const passiveBtn = document.getElementById("btn-ckpt-passive");
    const truncBtn = document.getElementById("btn-ckpt-truncate");
    const backfillSteps = [];
    for (const slot of [1, 2, 3, 4]) {
      clickReader(slot, "release");
      passiveBtn.click();
      backfillSteps.push(backfillNow());
    }

    // TRUNCATE blocked while R5 still holds READ4
    truncBtn.click();
    const walWhileR5Pinned = Number(document.body.dataset.walBytes || 0);
    const diffWhileR5Pinned = document.getElementById("ckpt-diff-card").textContent;

    // Release R5 -> TRUNCATE shrinks -wal to 0 B
    clickReader(5, "release");
    truncBtn.click();
    const walAfterR5Release = Number(document.body.dataset.walBytes || 0);

    return {
      missingScenario: false,
      missingControls: false,
      heroBottom,
      initialLocks,
      initialSummary,
      r4Card,
      r5Card,
      r5Pill,
      locksAfterR5,
      busySnapPill,
      r1CardAfterUpgrade,
      backfillSteps,
      walWhileR5Pinned,
      diffWhileR5Pinned,
      walAfterR5Release,
    };
  })()`);
  assert.equal(multiReaderCheck.missingScenario, false, "multi-reader scenario option must exist");
  assert.equal(multiReaderCheck.missingControls, false, "Multi-reader workbench (#reader-sim-grid, #btn-writer-append) must exist");
  assert.ok(multiReaderCheck.heroBottom <= 900, `multi-reader heroBottom=${multiReaderCheck.heroBottom} > 900`);
  assert.match(multiReaderCheck.initialLocks, /R1/);
  assert.match(multiReaderCheck.initialLocks, /R2/);
  assert.match(multiReaderCheck.initialLocks, /R3/);
  assert.match(multiReaderCheck.r4Card, /READ4/);
  assert.match(multiReaderCheck.r4Card, /5 rows/);
  assert.match(multiReaderCheck.r5Card, /READ4/);
  assert.match(multiReaderCheck.r5Card, /mark F5/);
  assert.match(multiReaderCheck.r5Card, /snap F6/);
  assert.match(multiReaderCheck.r5Card, /6 rows/);
  assert.match(multiReaderCheck.locksAfterR5, /R4,\s*R5/);
  assert.match(multiReaderCheck.busySnapPill, /SQLITE_BUSY_SNAPSHOT/);
  assert.match(multiReaderCheck.busySnapPill, /517/);
  assert.match(multiReaderCheck.r1CardAfterUpgrade, /1 row/);
  assert.deepEqual(multiReaderCheck.backfillSteps, [2, 3, 5, 5], "nBackfill must step 2 -> 3 -> 5 -> 5 while R5 shares READ4");
  assert.ok(multiReaderCheck.walWhileR5Pinned > 0, "WAL stays > 0 B while R5 shares READ4");
  assert.match(multiReaderCheck.diffWhileR5Pinned, /SQLITE_BUSY/i);
  assert.equal(multiReaderCheck.walAfterR5Release, 0, "TRUNCATE resets WAL to 0 B after R5 commits");

  // 5. Fault injector (torn sector, salt mismatch) + byte-level Checksum Diff + Jump to Hex + real stale-salt scenario
  const faultDiffCheck = await evalJson(`(async () => {
    const sel = document.getElementById("scenario-select");
    sel.value = "stale-salt";
    sel.dispatchEvent(new Event("change"));
    document.getElementById("tab-hex").click();

    const staleHeroBottom = Math.round(document.getElementById("hero-plate").getBoundingClientRect().bottom);
    const staleVerdict = document.getElementById("diff-verdict")?.textContent || "";
    const staleXorHits = document.querySelectorAll("#checksum-diff-card .diff-xor-hit").length;

    // Power-cut on real checkpoint rollover recovers all 7 committed rows (ignores stale tail F3..F5)
    document.getElementById("btn-power-cut").click();
    await new Promise((r) => setTimeout(r, 60));
    const staleRecoveredRows = Number(document.body.dataset.recoveredRows || 0);

    // Switch back to torn-frame, reset, select Frame 3, inject 512 B torn sector, verify Check #3 + Jump to Hex
    sel.value = "torn-frame";
    sel.dispatchEvent(new Event("change"));
    const fSel = document.getElementById("flip-frame-select");
    fSel.value = "3";
    fSel.dispatchEvent(new Event("change"));
    document.getElementById("btn-inject-torn").click();

    const tornVerdict = document.getElementById("diff-verdict")?.textContent || "";
    const tornXorHits = document.querySelectorAll("#checksum-diff-card .diff-xor-hit").length;
    const tornSectorCount = document.querySelectorAll("#checksum-diff-card .sector-chip.changed").length;
    const jumpBtn = document.querySelector("#checksum-diff-card [data-jump-hex-offset]");
    const jumpOffset = jumpBtn ? Number(jumpBtn.dataset.jumpHexOffset) : -1;
    if (jumpBtn) jumpBtn.click();
    const winAfterJump = document.getElementById("hex-window-label")?.textContent || "";

    // Inject Salt Mismatch on Frame 2 -> Check #1 SaltMismatch, recovery preserves only 1 row
    fSel.value = "2";
    fSel.dispatchEvent(new Event("change"));
    document.getElementById("btn-inject-salt").click();
    const saltVerdict = document.getElementById("diff-verdict")?.textContent || "";
    const saltXorHits = document.querySelectorAll("#checksum-diff-card .diff-xor-hit").length;

    document.getElementById("btn-power-cut").click();
    await new Promise((r) => setTimeout(r, 60));
    const saltRecoveredRows = Number(document.body.dataset.recoveredRows || 0);

    return {
      staleHeroBottom,
      staleVerdict,
      staleXorHits,
      staleRecoveredRows,
      tornVerdict,
      tornXorHits,
      tornSectorCount,
      jumpOffset,
      winAfterJump,
      saltVerdict,
      saltXorHits,
      saltRecoveredRows,
    };
  })()`);
  assert.ok(faultDiffCheck.staleHeroBottom <= 900, `stale-salt heroBottom=${faultDiffCheck.staleHeroBottom} > 900`);
  assert.match(faultDiffCheck.staleVerdict, /Check #1.*salt/i);
  assert.ok(faultDiffCheck.staleXorHits > 0, "stale-salt Frame 3 must highlight non-zero salt XOR bytes");
  assert.equal(faultDiffCheck.staleRecoveredRows, 7, "stale-salt recovery must preserve all 7 committed rows");
  assert.match(faultDiffCheck.tornVerdict, /Check #3.*checksum/i);
  assert.ok(faultDiffCheck.tornXorHits > 0, "torn sector must highlight non-zero checksum XOR bytes");
  assert.ok(faultDiffCheck.tornSectorCount >= 1, "torn sector must flag changed 512 B sector chip");
  assert.ok(faultDiffCheck.jumpOffset >= 0, "mutated run Jump to Hex button must exist");
  assert.match(faultDiffCheck.saltVerdict, /Check #1.*salt/i);
  assert.ok(faultDiffCheck.saltXorHits > 0, "salt mismatch must highlight non-zero salt XOR bytes");
  assert.equal(faultDiffCheck.saltRecoveredRows, 1, "salt mismatch on Frame 2 must halt recovery after Frame 1 (1 row)");

  // 6. 4-Mode Checkpoint Comparator across all 4 presets (B2 active-writer, F4 mid-pin, R4 SQLITE_LOCKED "-" suppression) + heroBottom <= 900
  const ckptComparatorCheck = await evalJson(`(() => {
    document.getElementById("tab-shm").click();
    const presetSel = document.getElementById("ckpt-preset-select");
    const cmpBtn = document.getElementById("btn-compare-all-ckpt");
    if (!presetSel || !cmpBtn) return { missing: true };

    const runPreset = (id) => {
      presetSel.value = id;
      cmpBtn.click();
      const rows = Array.from(document.querySelectorAll("#ckpt-matrix-body tr")).map((tr) =>
        Array.from(tr.querySelectorAll("td")).map((td) => td.textContent.trim())
      );
      const heroBottom = Math.round(document.getElementById("hero-plate").getBoundingClientRect().bottom);
      return { rows, heroBottom, lesson: document.getElementById("ckpt-matrix-lesson")?.textContent || "" };
    };

    const midPin = runPreset("mid-pin");
    const tipPin = runPreset("tip-pin");
    const idleClean = runPreset("idle-clean");
    const activeWriter = runPreset("active-writer");

    // Trigger SQLITE_LOCKED (6) cleanly: active-writer already holds open write tx on slot 0;
    // pin R5 on slot 5 so both slot 5 & slot 0 hold open tx -> live PASSIVE hits SQLITE_LOCKED and renders "—" (never "-1").
    const r5Pin = document.querySelector("#reader-sim-grid [data-reader-slot='5'][data-reader-action='pin']");
    r5Pin.click();
    document.getElementById("btn-ckpt-passive").click();
    const lockedDiffText = document.getElementById("ckpt-diff-card").textContent;
    const lockedPill = document.getElementById("recovery-pill").textContent;

    return { missing: false, midPin, tipPin, idleClean, activeWriter, lockedDiffText, lockedPill };
  })()`);
  assert.equal(ckptComparatorCheck.missing, false, "4-mode checkpoint comparator controls must exist");
  for (const [name, p] of Object.entries({
    midPin: ckptComparatorCheck.midPin,
    tipPin: ckptComparatorCheck.tipPin,
    idleClean: ckptComparatorCheck.idleClean,
    activeWriter: ckptComparatorCheck.activeWriter,
  })) {
    assert.equal(p.rows.length, 4, `${name} must render 4 rows in #ckpt-matrix-body`);
    assert.ok(p.heroBottom <= 900, `${name} heroBottom=${p.heroBottom} > 900`);
  }
  // F4 mid-pin: 1/4 covered, 0 main.db writes
  assert.equal(ckptComparatorCheck.midPin.rows[0][2], "1 / 4");
  assert.equal(ckptComparatorCheck.midPin.rows[0][4], "0");
  // Tip-pin split: PASSIVE & FULL OK, RESTART & TRUNCATE BUSY on READ1
  assert.match(ckptComparatorCheck.tipPin.rows[0][1], /SQLITE_OK/);
  assert.match(ckptComparatorCheck.tipPin.rows[1][1], /SQLITE_OK/);
  assert.match(ckptComparatorCheck.tipPin.rows[2][1], /SQLITE_BUSY/);
  assert.equal(ckptComparatorCheck.tipPin.rows[2][7], "READ1");
  assert.match(ckptComparatorCheck.tipPin.rows[3][1], /SQLITE_BUSY/);
  assert.equal(ckptComparatorCheck.tipPin.rows[3][7], "READ1");
  // B2 active-writer: FULL/RESTART/TRUNCATE show SQLITE_BUSY on WRITE AND positive Main DB Writes + 0 -> 3 backfill
  assert.match(ckptComparatorCheck.activeWriter.rows[0][1], /SQLITE_OK/);
  for (const idx of [1, 2, 3]) {
    const row = ckptComparatorCheck.activeWriter.rows[idx];
    assert.match(row[1], /SQLITE_BUSY/, `active-writer row ${idx} must be SQLITE_BUSY`);
    assert.equal(row[3], "0 -> 3", `active-writer row ${idx} must backfill 0 -> 3`);
    assert.ok(Number(row[4]) > 0, `active-writer row ${idx} must have positive Main DB Writes, got ${row[4]}`);
    assert.equal(row[7], "WRITE", `active-writer row ${idx} must contend only WRITE`);
  }
  // Idle clean: RESTART keeps WAL non-zero, TRUNCATE shrinks to 0 B
  assert.match(ckptComparatorCheck.idleClean.rows[2][5], /16,512 B$/);
  assert.match(ckptComparatorCheck.idleClean.rows[3][5], /-> 0 B$/);
  // R4 SQLITE_LOCKED: renders "—" and NEVER "-1"
  assert.match(ckptComparatorCheck.lockedDiffText, /SQLITE_LOCKED/);
  assert.match(ckptComparatorCheck.lockedDiffText, /—/);
  assert.ok(!ckptComparatorCheck.lockedDiffText.includes("-1"), `SQLITE_LOCKED diff must never render -1: ${ckptComparatorCheck.lockedDiffText}`);

  // 7. Local-only Fixture Export/Import (R6 accept=.wal,.db-wal, Page.downloadWillBegin, DOM.setFileInputFiles, R11 >24-frame window, CR1)
  const sampleDbPath = path.join(REPO_ROOT, "crates", "wal-anatomist-wasm", "tests", "fixtures", "sample.db");
  const sampleWalPath = path.join(REPO_ROOT, "crates", "wal-anatomist-wasm", "tests", "fixtures", "sample.db-wal");
  const badFilePath = path.join(dlDir, "bad-fixture.db");
  fs.writeFileSync(badFilePath, Buffer.from("NOT_A_VALID_SQLITE_FILE_0123456789".repeat(10)));
  const damagedDbPath = path.join(dlDir, "damaged-payload-frac.db");
  const damagedBuf = Buffer.from(fs.readFileSync(sampleDbPath));
  damagedBuf[21] = 0;
  damagedBuf[22] = 0;
  damagedBuf[23] = 0;
  fs.writeFileSync(damagedDbPath, damagedBuf);

  await evalJson(`(() => {
    const sel = document.getElementById("scenario-select");
    sel.value = "torn-frame";
    sel.dispatchEvent(new Event("change"));
    document.getElementById("tab-sql").click();
    return true;
  })()`);

  const walAccept = await evalJson(`document.getElementById("input-import-wal")?.getAttribute("accept") || ""`);
  assert.ok(walAccept.includes(".wal") && walAccept.includes(".db-wal"), `R6: #input-import-wal accept must include .wal and .db-wal, got '${walAccept}'`);

  const setInputFiles = async (selector, files) => {
    const { root } = await page.send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    assert.ok(nodeId > 0, `Missing DOM node for ${selector}`);
    await page.send("DOM.setFileInputFiles", { nodeId, files });
    await new Promise((r) => setTimeout(r, 80));
  };

  // Negative test (Phase 1 pre-swap rejection): bad magic rejected without clobbering live arena
  const walBeforeBad = await evalJson(`Number(document.body.dataset.walBytes || 0)`);
  await setInputFiles("#input-import-db", [badFilePath]);
  const badImport = await evalJson(`(() => {
    document.getElementById("btn-import-recover").click();
    return {
      status: document.getElementById("fixture-io-status")?.textContent || "",
      walBytes: Number(document.body.dataset.walBytes || 0),
    };
  })()`);
  const badImportStatus = badImport.status;
  assert.match(badImportStatus, /prior arena preserved/i, `Phase 1 rejection must report prior arena preserved: ${badImportStatus}`);
  assert.equal(badImport.walBytes, walBeforeBad, "Phase 1 rejection must keep live WAL bytes intact");

  // CR1 regression test (Phase 2 post-swap recovery failure): damaged DB passes header check, swaps arena,
  // fails SQLite open -> UI MUST NOT claim "prior arena preserved" and MUST adopt the post-import snapshot!
  await setInputFiles("#input-import-db", [damagedDbPath]);
  const damagedImport = await evalJson(`(() => {
    document.getElementById("btn-import-recover").click();
    const status = document.getElementById("fixture-io-status")?.textContent || "";
    const pill = document.getElementById("recovery-pill")?.textContent || "";
    const walBytes = Number(document.body.dataset.walBytes || -1);
    const frameCount = document.querySelectorAll("[data-wal-frame]").length;
    // Also verify subsequent SQL runs against the damaged imported DB consistently with UI state.
    document.getElementById("sql-conn-select").value = "0";
    document.getElementById("sql-input").value = "SELECT count(*) FROM sqlite_master;";
    document.getElementById("btn-exec-sql").click();
    const sqlErr = document.getElementById("sql-result")?.textContent || "";
    return { status, pill, walBytes, frameCount, sqlErr };
  })()`);
  assert.ok(
    !/prior arena preserved/i.test(damagedImport.status),
    `CR1: post-swap recovery failure must NEVER claim 'prior arena preserved': ${damagedImport.status}`
  );
  assert.ok(
    !/import rejected/i.test(damagedImport.status),
    `CR1: post-swap recovery failure must NOT say 'Import rejected': ${damagedImport.status}`
  );
  assert.match(
    damagedImport.status,
    /imported.*recovery failed/i,
    `CR1: status must clearly state imported + recovery failed: ${damagedImport.status}`
  );
  assert.match(
    damagedImport.status,
    /not a database/i,
    `CR1: status must surface SQLite recovery error: ${damagedImport.status}`
  );
  assert.match(
    damagedImport.pill,
    /recovery failed/i,
    `CR1: hero banner must adopt post-import recovery-failed state: ${damagedImport.pill}`
  );
  assert.equal(
    damagedImport.walBytes,
    0,
    `CR1: UI must adopt swapped 0-byte WAL snapshot (got ${damagedImport.walBytes} B from stale prior arena)`
  );
  assert.equal(damagedImport.frameCount, 0, "CR1: hero strip must clear stale prior WAL frames after swap");
  assert.match(damagedImport.sqlErr, /not a database/i);

  // Stage real sample.db + sample.db-wal raw (pre-recovery) -> Frame 3 SaltMismatch visible in hero strip
  await setInputFiles("#input-import-db", [sampleDbPath]);
  await setInputFiles("#input-import-wal", [sampleWalPath]);
  const stagedSample = await evalJson(`(() => {
    document.getElementById("btn-import-stage").click();
    return {
      status: document.getElementById("fixture-io-status")?.textContent || "",
      pill: document.getElementById("recovery-pill")?.textContent || "",
      f3Status: document.querySelector("[data-wal-frame='3']")?.dataset?.frameStatus || "",
      frameCount: document.querySelectorAll("[data-wal-frame]").length,
    };
  })()`);
  assert.equal(stagedSample.frameCount, 3);
  assert.equal(stagedSample.f3Status, "SaltMismatch", "Raw staged sample.db-wal Frame 3 must show SaltMismatch");

  // Trigger walIndexRecover() via Simulate Power Cut -> ledger rows recover
  const recoveredSample = await evalJson(`(async () => {
    document.getElementById("btn-power-cut").click();
    await new Promise((r) => setTimeout(r, 80));
    return {
      recoveredRows: Number(document.body.dataset.recoveredRows || 0),
      pill: document.getElementById("recovery-pill")?.textContent || "",
    };
  })()`);
  assert.ok(recoveredSample.recoveredRows >= 2, `Expected >= 2 recovered ledger rows from sample fixture, got ${recoveredSample.recoveredRows}`);

  // Verify local Blob exports via CDP Page.downloadWillBegin (0 network requests!)
  await evalJson(`(() => {
    document.getElementById("btn-export-db").click();
    document.getElementById("btn-export-wal").click();
    document.getElementById("btn-export-bundle").click();
    return true;
  })()`);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(downloads.includes("sqlite-wal-anatomist.db"), `Missing .db download event: ${JSON.stringify(downloads)}`);
  assert.ok(downloads.includes("sqlite-wal-anatomist.db-wal"), `Missing -wal download event: ${JSON.stringify(downloads)}`);
  assert.ok(downloads.includes("sqlite-wal-anatomist.walbundle.json"), `Missing .walbundle.json download event: ${JSON.stringify(downloads)}`);

  // R11: Build a real 30-frame WAL via SQL console, export & re-import as bundle, assert <= 24 rendered frames & heroBottom <= 900
  const largeWalCheck = await evalJson(`(() => {
    document.getElementById("btn-reset-scenario").click();
    document.getElementById("tab-sql").click();
    const sqlInput = document.getElementById("sql-input");
    const connSel = document.getElementById("sql-conn-select");
    const execBtn = document.getElementById("btn-exec-sql");
    connSel.value = "0";
    for (let i = 10; i < 36; i++) {
      sqlInput.value = "BEGIN; INSERT INTO ledger VALUES (" + i + ", 'bulk-" + i + "', " + (i * 10) + "); COMMIT;";
      execBtn.click();
    }
    return {
      renderedFrames: document.querySelectorAll("[data-wal-frame]").length,
      metaText: document.getElementById("plate-meta-info")?.textContent || "",
      heroBottom: Math.round(document.getElementById("hero-plate").getBoundingClientRect().bottom),
      overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    };
  })()`);
  assert.ok(largeWalCheck.renderedFrames <= 24, `R11: hero must cap rendered frames to <= 24, got ${largeWalCheck.renderedFrames}`);
  assert.match(largeWalCheck.metaText, /Showing F\d+\.\.F\d+ of \d+ frames/);
  assert.ok(largeWalCheck.heroBottom <= 900, `R11: 30-frame WAL heroBottom=${largeWalCheck.heroBottom} > 900`);
  assert.equal(largeWalCheck.overflowPx, 0, `R11: 30-frame WAL overflowPx=${largeWalCheck.overflowPx}`);

  assert.equal(consoleErrors.length, 0, `Console errors during inspector scenarios: ${JSON.stringify(consoleErrors)}`);
  assert.equal(extReqs.length, 0, `External requests during inspector scenarios: ${JSON.stringify(extReqs)}`);
  assert.equal(fetchReqs.length, 0, `Fetch/XHR requests during inspector scenarios: ${JSON.stringify(fetchReqs)}`);

  const fixtureIoCheck = { walAccept, badImportStatus, damagedImport, stagedSample, recoveredSample, downloads, largeWalCheck };
  console.log(JSON.stringify({ ok: true, syncCheck, hexCheck, btreeCheck, shmCheck, multiReaderCheck, faultDiffCheck, ckptComparatorCheck, fixtureIoCheck }, null, 2));
} finally {
  await close();
  server.close();
  fs.rmSync(dlDir, { recursive: true, force: true });
}
