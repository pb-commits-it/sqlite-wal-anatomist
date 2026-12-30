import { EngineSnapshot, VfsEvent } from "./types";

const FILE_NAMES = ["main.db", "-wal", "-shm", "temp"];

function formatEventLine(ev: VfsEvent): string {
  const fname = FILE_NAMES[ev.file_kind] ?? `f${ev.file_kind}`;
  const rcName = ev.rc === 0 ? "SQLITE_OK" : ev.rc === 5 ? "SQLITE_BUSY" : `rc=${ev.rc}`;
  return `#${ev.seq} [Conn ${ev.conn_slot}] ${ev.op}(${fname}) off=${ev.offset} len=${ev.length} detail=${ev.detail} -> ${rcName}`;
}

export function renderSqlAndScrubber(snap: EngineSnapshot, scrubIndex: number): number {
  const resultEl = document.getElementById("sql-result");
  const statusEl = document.getElementById("conn-status");
  const scrubber = document.getElementById("vfs-scrubber") as HTMLInputElement | null;
  const stepDetailEl = document.getElementById("vfs-step-detail");
  const eventListEl = document.getElementById("vfs-event-list");

  const exportWalBtn = document.getElementById("btn-export-wal") as HTMLButtonElement | null;
  if (exportWalBtn) {
    exportWalBtn.disabled = snap.wal_len === 0;
  }

  if (statusEl) {
    const a = snap.conn_in_tx[0] ? "in-tx" : "idle";
    const pinned = snap.isolation.readers
      .filter((r) => r.conn_slot >= 1 && r.in_tx)
      .map((r) =>
        r.read_mark_slot === 0
          ? `R${r.conn_slot}(main.db)`
          : r.snapshot_frame !== null
            ? `R${r.conn_slot}(F${r.snapshot_frame})`
            : `R${r.conn_slot}(tx)`
      );
    statusEl.textContent = `Conn A: ${a} · Pinned readers: ${pinned.length > 0 ? pinned.join(", ") : "none"}`;
  }

  if (resultEl) {
    resultEl.replaceChildren();
    if (snap.last_error) {
      const err = document.createElement("div");
      err.className = "sql-err mono";
      err.textContent = `Error: ${snap.last_error}`;
      resultEl.append(err);
    } else if (snap.last_query.columns.length === 0) {
      const ok = document.createElement("div");
      ok.className = "sql-ok mono";
      ok.textContent = "Statement executed (0 result columns).";
      resultEl.append(ok);
    } else {
      const tbl = document.createElement("table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (const col of snap.last_query.columns) {
        const th = document.createElement("th");
        th.textContent = col;
        htr.append(th);
      }
      thead.append(htr);
      const tbody = document.createElement("tbody");
      for (const row of snap.last_query.rows) {
        const tr = document.createElement("tr");
        for (const cell of row) {
          const td = document.createElement("td");
          td.className = "mono";
          td.textContent = cell === null ? "NULL" : cell;
          tr.append(td);
        }
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      resultEl.append(tbl);
    }
  }

  const events = snap.vfs_events;
  const maxIdx = Math.max(0, events.length - 1);
  const clamped = Math.min(Math.max(0, scrubIndex), maxIdx);

  if (scrubber) {
    scrubber.min = "0";
    scrubber.max = String(maxIdx);
    scrubber.value = String(clamped);
    scrubber.disabled = events.length === 0;
  }

  if (stepDetailEl) {
    if (events.length === 0) {
      stepDetailEl.textContent = "No VFS syscalls recorded yet.";
    } else {
      stepDetailEl.textContent = `Step ${clamped + 1}/${events.length}: ${formatEventLine(events[clamped])}`;
    }
  }

  if (eventListEl) {
    eventListEl.replaceChildren();
    const start = Math.max(0, clamped - 6);
    const end = Math.min(events.length, start + 12);
    for (let i = start; i < end; i++) {
      const ev = events[i];
      const li = document.createElement("li");
      li.className = "vfs-item mono" + (i === clamped ? " active" : "") + (ev.rc === 5 ? " busy" : "");
      li.textContent = formatEventLine(ev);
      eventListEl.append(li);
    }
  }
  return clamped;
}
