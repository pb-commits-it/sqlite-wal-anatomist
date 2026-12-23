import { BTreePageDecoded, EngineSnapshot } from "./types";

export interface BTreeCallbacks {
  selectedPageNo: number;
  onSelectPage: (pageNo: number) => void;
  onJumpToHexOffset: (mainDbOffset: number, label: string) => void;
}

function addRegion(
  bar: HTMLElement,
  legend: HTMLElement,
  label: string,
  bytes: number,
  total: number,
  cls: string
): void {
  if (bytes <= 0 || total <= 0) return;
  const pct = Math.max(1.5, (bytes / total) * 100);
  const seg = document.createElement("div");
  seg.className = `btree-seg ${cls}`;
  seg.style.width = `${pct.toFixed(2)}%`;
  seg.title = `${label}: ${bytes} B (${((bytes / total) * 100).toFixed(1)}%)`;
  bar.append(seg);

  const item = document.createElement("span");
  item.className = `btree-leg-item mono ${cls}`;
  item.textContent = `${label}: ${bytes} B`;
  legend.append(item);
}

export function renderBTreeInspector(snap: EngineSnapshot, cb: BTreeCallbacks): number {
  const pageNav = document.getElementById("btree-page-nav");
  const metaEl = document.getElementById("btree-page-meta");
  const bar = document.getElementById("btree-byte-bar");
  const legend = document.getElementById("btree-bar-legend");
  const tbody = document.getElementById("btree-cells-body");
  if (!pageNav || !metaEl || !bar || !legend || !tbody) return cb.selectedPageNo;

  const pages = snap.btree_pages;
  pageNav.replaceChildren();
  bar.replaceChildren();
  legend.replaceChildren();
  tbody.replaceChildren();

  if (pages.length === 0) {
    metaEl.textContent = "No main.db B-tree pages decoded yet.";
    return 1;
  }

  const active: BTreePageDecoded =
    pages.find((p) => p.page_no === cb.selectedPageNo) ?? pages[0];

  for (const pg of pages) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-sm";
    btn.setAttribute("aria-pressed", String(pg.page_no === active.page_no));
    btn.textContent = `Page ${pg.page_no} (${pg.kind})`;
    btn.addEventListener("click", () => cb.onSelectPage(pg.page_no));
    pageNav.append(btn);
  }

  const hdrBytes = active.kind === "TableInterior" || active.kind === "IndexInterior" ? 12 : 8;
  const ptrBytes = active.cell_count * 2;
  const ptrEnd = active.header_offset + hdrBytes + ptrBytes;
  const contentStart = Math.min(active.page_size, active.cell_content_start);
  const freeGap = Math.max(0, contentStart - ptrEnd);
  const contentBytes = Math.max(0, active.page_size - contentStart);

  metaEl.textContent =
    `Page ${active.page_no} · ${active.kind} · ${active.page_size} B · ${active.cell_count} cells · ` +
    `cell_content_start=0x${contentStart.toString(16)} · free_gap=${freeGap} B`;

  if (active.header_offset > 0) {
    addRegion(bar, legend, "DB Header", active.header_offset, active.page_size, "seg-dbhdr");
  }
  addRegion(bar, legend, "B-Tree Hdr", hdrBytes, active.page_size, "seg-bthdr");
  addRegion(bar, legend, "Cell Ptrs", ptrBytes, active.page_size, "seg-ptrs");
  addRegion(bar, legend, "Unallocated Gap", freeGap, active.page_size, "seg-free");
  addRegion(bar, legend, "Cell Content", contentBytes, active.page_size, "seg-cells");

  const pageFileBase = (active.page_no - 1) * active.page_size;
  if (active.cells.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "mono small-muted";
    td.textContent = "Page has 0 cells (empty leaf).";
    tr.append(td);
    tbody.append(tr);
  } else {
    for (const c of active.cells) {
      const tr = document.createElement("tr");
      const vals = [
        `#${c.cell_index}`,
        `0x${c.offset.toString(16)} (${c.byte_len} B)`,
        c.rowid !== null ? String(c.rowid) : c.left_child_page !== null ? `child pg ${c.left_child_page}` : "—",
        c.overflow_page !== null
          ? `${c.payload_size ?? 0} B (ov pg ${c.overflow_page})`
          : `${c.payload_size ?? c.byte_len} B local`,
        c.preview,
      ];
      for (const v of vals) {
        const td = document.createElement("td");
        td.className = "mono";
        td.textContent = v;
        tr.append(td);
      }
      const actionTd = document.createElement("td");
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "btn btn-sm";
      jump.textContent = "Inspect Hex";
      jump.addEventListener("click", () => {
        cb.onJumpToHexOffset(pageFileBase + c.offset, `Page ${active.page_no} Cell #${c.cell_index}`);
      });
      actionTd.append(jump);
      tr.append(actionTd);
      tbody.append(tr);
    }
  }
  return active.page_no;
}
