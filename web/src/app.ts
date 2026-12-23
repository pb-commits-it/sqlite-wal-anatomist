import { renderSummaryDrawers } from "./render_drawers";
import { renderHeroWalStrip } from "./render_hero";
import { renderSqlAndScrubber } from "./render_sql";
import { executePowerCutRecovery, runScenario, ScenarioRunState } from "./scenarios";
import { ScenarioId } from "./types";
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
    if (!urlTheme && window.localStorage) {
      window.localStorage.setItem("wal-anatomist-theme", theme);
    }
  };
  apply(initial);

  document.getElementById("theme-toggle")?.addEventListener("click", () => {
    apply(root.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });
}

function initTabs(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']"));
  const panels = Array.from(document.querySelectorAll<HTMLElement>("[role='tabpanel']"));

  const activate = (tab: HTMLButtonElement) => {
    const target = tab.getAttribute("aria-controls");
    tabs.forEach((t) => {
      const sel = t === tab;
      t.setAttribute("aria-selected", String(sel));
      t.tabIndex = sel ? 0 : -1;
    });
    panels.forEach((p) => {
      p.hidden = p.id !== target;
    });
  };

  tabs.forEach((tab, idx) => {
    tab.addEventListener("click", () => activate(tab));
    tab.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        const next = tabs[(idx + 1) % tabs.length];
        activate(next);
        next.focus();
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        const prev = tabs[(idx - 1 + tabs.length) % tabs.length];
        activate(prev);
        prev.focus();
      }
    });
  });
}

function initialScenarioFromUrl(): ScenarioId {
  const s = new URLSearchParams(window.location.search).get("scenario");
  if (s === "reader-pin" || s === "mid-truncate") return s;
  return "torn-frame";
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  if (params.get("still") === "1") {
    document.documentElement.setAttribute("data-still", "1");
  }
  initTheme();
  initTabs();

  const engine = await WalEngine.create();
  let state: ScenarioRunState = runScenario(engine, initialScenarioFromUrl());
  let selectedFrame: number | null = state.snapshot.wal?.first_invalid_frame ?? 1;
  let scrubIndex = Math.max(0, state.snapshot.vfs_events.length - 1);

  const scenarioSelect = document.getElementById("scenario-select") as HTMLSelectElement | null;
  if (scenarioSelect) scenarioSelect.value = state.id;

  const renderAll = () => {
    const snap = state.snapshot;
    document.body.dataset.wasmReady = "1";
    document.body.dataset.walBytes = String(snap.wal_len);
    document.body.dataset.syscallCount = String(snap.vfs_events.length);
    if (state.recoveredRows !== null) {
      document.body.dataset.recoveredRows = String(state.recoveredRows);
    } else {
      delete document.body.dataset.recoveredRows;
    }

    renderHeroWalStrip(snap, state.banner, state.bannerAlert, {
      selectedFrame,
      onSelectFrame: (idx) => {
        selectedFrame = idx;
        renderAll();
      },
    });
    scrubIndex = renderSqlAndScrubber(snap, scrubIndex);
    renderSummaryDrawers(snap, selectedFrame, engine.meta);
  };

  renderAll();

  document.getElementById("btn-power-cut")?.addEventListener("click", () => {
    state = executePowerCutRecovery(engine, state);
    selectedFrame = state.snapshot.wal?.first_invalid_frame ?? state.snapshot.wal?.last_valid_commit_frame ?? 1;
    scrubIndex = Math.max(0, state.snapshot.vfs_events.length - 1);
    renderAll();
  });

  document.getElementById("btn-reset-scenario")?.addEventListener("click", () => {
    state = runScenario(engine, state.id);
    selectedFrame = state.snapshot.wal?.first_invalid_frame ?? 1;
    scrubIndex = Math.max(0, state.snapshot.vfs_events.length - 1);
    renderAll();
  });

  scenarioSelect?.addEventListener("change", () => {
    const nextId = (scenarioSelect.value as ScenarioId) || "torn-frame";
    state = runScenario(engine, nextId);
    selectedFrame = state.snapshot.wal?.first_invalid_frame ?? 1;
    scrubIndex = Math.max(0, state.snapshot.vfs_events.length - 1);
    renderAll();
  });

  document.getElementById("btn-exec-sql")?.addEventListener("click", () => {
    const input = document.getElementById("sql-input") as HTMLTextAreaElement | null;
    const connSel = document.getElementById("sql-conn-select") as HTMLSelectElement | null;
    if (!input || !connSel) return;
    const sql = input.value.trim();
    if (!sql) return;
    const slot = Number(connSel.value) || 0;
    const rc = engine.execSql(slot, sql);
    const snap = engine.snapshot();
    state = {
      ...state,
      banner:
        rc === 0
          ? `Conn ${slot === 0 ? "A" : "B"} executed SQL · WAL=${snap.wal_len.toLocaleString()} B · ${snap.vfs_events.length} VFS syscalls`
          : `Conn ${slot === 0 ? "A" : "B"} error: ${snap.last_error ?? `rc=${rc}`}`,
      bannerAlert: rc !== 0 || snap.wal?.first_invalid_frame !== null,
      snapshot: snap,
    };
    scrubIndex = Math.max(0, snap.vfs_events.length - 1);
    renderAll();
  });

  const scrubber = document.getElementById("vfs-scrubber") as HTMLInputElement | null;
  scrubber?.addEventListener("input", () => {
    scrubIndex = Number(scrubber.value) || 0;
    scrubIndex = renderSqlAndScrubber(state.snapshot, scrubIndex);
  });
}

boot().catch((err) => {
  const pill = document.getElementById("recovery-pill");
  if (pill) {
    pill.className = "status-pill alert";
    pill.textContent = `Initialization error: ${err instanceof Error ? err.message : String(err)}`;
  }
});
