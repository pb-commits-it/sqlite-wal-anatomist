import { bindControls } from "./controls";
import { renderBTreeInspector } from "./render_btree";
import { renderLiveSpecCard } from "./render_drawers";
import { renderHeroWalStrip } from "./render_hero";
import { frameIndexForWalOffset, HexLoupeState, renderHexLoupe } from "./render_hex";
import { CheckpointComparisonReport, CheckpointDiffEntry, renderShmInspector } from "./render_shm";
import { renderSqlAndScrubber } from "./render_sql";
import { runScenario, ScenarioRunState } from "./scenarios";
import { ArenaFile, ScenarioId } from "./types";
import { WalEngine } from "./wasm_bridge";

function initTheme(): void {
  const root = document.documentElement;
  const params = new URLSearchParams(window.location.search);
  const urlTheme = params.get("theme");
  const saved = window.localStorage ? window.localStorage.getItem("wal-anatomist-theme") : null;
  const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const initial = urlTheme === "dark" || urlTheme === "light" ? urlTheme : saved || (sysDark ? "dark" : "light");

  const apply = (theme: string) => {
    root.setAttribute("data-theme", theme);
    const btn = document.getElementById("theme-toggle");
    if (btn) {
      btn.textContent = theme === "dark" ? "Light theme" : "Dark theme";
      btn.setAttribute("aria-pressed", String(theme === "dark"));
    }
    if (!urlTheme && window.localStorage) window.localStorage.setItem("wal-anatomist-theme", theme);
  };
  apply(initial);
  document.getElementById("theme-toggle")?.addEventListener("click", () => {
    apply(root.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });
}

function activateTabById(tabId: string): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']"));
  const panels = Array.from(document.querySelectorAll<HTMLElement>("[role='tabpanel']"));
  const targetTab = tabs.find((t) => t.id === tabId);
  if (!targetTab) return;
  const panelId = targetTab.getAttribute("aria-controls");
  tabs.forEach((t) => {
    const sel = t === targetTab;
    t.setAttribute("aria-selected", String(sel));
    t.tabIndex = sel ? 0 : -1;
  });
  panels.forEach((p) => {
    p.hidden = p.id !== panelId;
  });
}

function initTabs(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']"));
  tabs.forEach((tab, idx) => {
    tab.addEventListener("click", () => activateTabById(tab.id));
    tab.addEventListener("keydown", (ev) => {
      let nextIdx: number | null = null;
      if (ev.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (ev.key === "ArrowLeft") nextIdx = (idx + tabs.length - 1) % tabs.length;
      else if (ev.key === "Home") nextIdx = 0;
      else if (ev.key === "End") nextIdx = tabs.length - 1;
      if (nextIdx !== null) {
        ev.preventDefault();
        const next = tabs[nextIdx];
        activateTabById(next.id);
        next.focus();
      }
    });
  });
}

function initialScenarioFromUrl(): ScenarioId {
  const s = new URLSearchParams(window.location.search).get("scenario");
  if (s === "reader-pin" || s === "multi-reader" || s === "stale-salt" || s === "mid-truncate") return s;
  return "torn-frame";
}

async function boot(): Promise<void> {
  if (new URLSearchParams(window.location.search).get("still") === "1") {
    document.documentElement.setAttribute("data-still", "1");
  }
  initTheme();
  initTabs();

  const engine = await WalEngine.create();
  let state: ScenarioRunState = runScenario(engine, initialScenarioFromUrl());
  let selectedFrame: number | null = state.snapshot.wal?.first_invalid_frame ?? 1;
  let selectedPageNo = 1;
  let scrubIndex = Math.max(0, state.snapshot.vfs_events.length - 1);
  let lastDiff: CheckpointDiffEntry | null = null;
  let lastComparison: CheckpointComparisonReport | null = null;

  const initialUndoStack = (s: ScenarioRunState) =>
    s.stagedFlipOffset !== null && s.stagedFlipOrig !== null
      ? [{ file: ArenaFile.Wal, offset: s.stagedFlipOffset, prevVal: s.stagedFlipOrig, nextVal: s.stagedFlipOrig ^ 0x01 }]
      : [];

  const initialFocus = (s: ScenarioRunState) => {
    const breakIdx = s.snapshot.wal?.first_invalid_frame ?? null;
    if (s.stagedFlipOffset !== null) {
      const f4 = s.snapshot.wal?.frames[3];
      return { win: f4?.file_offset ?? 0, span: "f4.cksum" };
    }
    if (breakIdx !== null && breakIdx >= 1) {
      const bf = s.snapshot.wal?.frames.find((x) => x.index === breakIdx);
      if (bf) {
        return {
          win: bf.file_offset,
          span: bf.status === "SaltMismatch" ? `f${bf.index}.salts` : `f${bf.index}.cksum`,
        };
      }
    }
    return { win: 0, span: "wal.magic" };
  };

  const initLoc = initialFocus(state);
  const hex: HexLoupeState = {
    arena: ArenaFile.Wal,
    windowStart: initLoc.win,
    activeSpanField: initLoc.span,
    stagedWalOffset: state.stagedFlipOffset,
    dbWriteUnlocked: false,
    undoStack: initialUndoStack(state),
    note: "",
  };

  const scenarioSelect = document.getElementById("scenario-select") as HTMLSelectElement | null;
  if (scenarioSelect) scenarioSelect.value = state.id;

  const renderAll = () => {
    const snap = state.snapshot;
    const totalLen = engine.arenaLen(hex.arena);
    if (hex.windowStart >= totalLen) hex.windowStart = 0;
    hex.windowStart = Math.floor(Math.max(0, hex.windowStart) / 8) * 8;
    if (hex.arena === ArenaFile.Wal) {
      selectedFrame = frameIndexForWalOffset(snap, hex.windowStart);
    }

    document.body.dataset.wasmReady = "1";
    document.body.dataset.walBytes = String(snap.wal_len);
    document.body.dataset.syscallCount = String(snap.vfs_events.length);
    if (state.recoveredRows !== null) document.body.dataset.recoveredRows = String(state.recoveredRows);
    else delete document.body.dataset.recoveredRows;

    renderHeroWalStrip(snap, state.banner, state.bannerAlert, {
      selectedFrame,
      onSelectFrame: (idx) => focusWalFrame(idx),
    });

    renderHexLoupe(
      engine,
      snap,
      hex,
      selectedFrame,
      () => {
        const nextSnap = engine.snapshot();
        const firstBad = nextSnap.wal?.first_invalid_frame;
        state = {
          ...state,
          banner: firstBad
            ? `Live checksum break at Frame ${firstBad} · Click Simulate Power Cut to run walIndexRecover()`
            : `Live WAL valid (${nextSnap.wal?.frames.length ?? 0} frames) · mxFrame=${nextSnap.shm?.header_0.mx_frame ?? 0}`,
          bannerAlert: firstBad !== null && firstBad !== undefined,
          snapshot: nextSnap,
        };
        scrubIndex = Math.max(0, nextSnap.vfs_events.length - 1);
        renderAll();
      },
      () => renderAll()
    );

    selectedPageNo = renderBTreeInspector(snap, {
      selectedPageNo,
      onSelectPage: (pg) => { selectedPageNo = pg; renderAll(); },
      onJumpToHexOffset: (off, label) => {
        hex.arena = ArenaFile.MainDb;
        hex.windowStart = Math.floor(off / 8) * 8;
        hex.activeSpanField = null;
        hex.note = `Jumped from B-Tree map to ${label} (+0x${off.toString(16)})`;
        activateTabById("tab-hex");
        renderAll();
      },
    });
    renderShmInspector(snap, lastDiff, state.readerObservedRows, lastComparison);
    scrubIndex = renderSqlAndScrubber(snap, scrubIndex);
    renderLiveSpecCard(snap, engine.meta);
  };

  const focusWalFrame = (idx: number) => {
    const f = state.snapshot.wal?.frames.find((x) => x.index === idx);
    if (!f) return;
    selectedFrame = f.index;
    hex.arena = ArenaFile.Wal;
    hex.windowStart = f.file_offset;
    hex.activeSpanField = `f${f.index}.cksum`;
    hex.note = `Focused Frame ${f.index} header + checksum at +0x${f.file_offset.toString(16)}`;
    renderAll();
  };

  const resetToScenario = (id: ScenarioId) => {
    state = runScenario(engine, id);
    selectedFrame = state.snapshot.wal?.first_invalid_frame ?? 1;
    scrubIndex = Math.max(0, state.snapshot.vfs_events.length - 1);
    hex.arena = ArenaFile.Wal;
    const loc = initialFocus(state);
    hex.windowStart = loc.win;
    hex.activeSpanField = loc.span;
    hex.stagedWalOffset = state.stagedFlipOffset;
    hex.dbWriteUnlocked = false;
    hex.undoStack = initialUndoStack(state);
    hex.note = "";
    lastDiff = null;
    lastComparison = null;
    renderAll();
  };

  bindControls({
    engine,
    hex,
    getState: () => state,
    setState: (s) => { state = s; },
    setSelectedFrame: (i) => { selectedFrame = i; },
    focusWalFrame,
    setScrubIndex: (i) => { scrubIndex = i; },
    setLastDiff: (d) => { lastDiff = d; },
    setComparison: (c) => { lastComparison = c; },
    resetToScenario,
    renderAll,
    renderScrubOnly: (i) => { scrubIndex = renderSqlAndScrubber(state.snapshot, i); },
  });

  renderAll();
}

boot().catch((err) => {
  const pill = document.getElementById("recovery-pill");
  if (pill) {
    pill.className = "status-pill alert";
    pill.textContent = `Initialization error: ${err instanceof Error ? err.message : String(err)}`;
  }
});
