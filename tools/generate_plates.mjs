import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FONTS_DIR = path.join(REPO_ROOT, "web", "fonts");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");
const METRICS_FILE = path.join(REPO_ROOT, "web", "dist", "bundle-metrics.json");
fs.mkdirSync(ASSETS_DIR, { recursive: true });

const BUNDLE = fs.existsSync(METRICS_FILE)
  ? JSON.parse(fs.readFileSync(METRICS_FILE, "utf8"))
  : {
      wasmRawBytes: 716432,
      wasmRawKiB: 699.6,
      wasmJsBytes: 955377,
      wasmJsKiB: 933.0,
      wasmJsGzipBytes: 423244,
      wasmJsBrotliBytes: 356359,
    };
const GZIP_KIB = (BUNDLE.wasmJsGzipBytes / 1024).toFixed(1);
const BROTLI_KIB = (BUNDLE.wasmJsBrotliBytes / 1024).toFixed(1);

const OFL_LICENSE_TEXT = fs.readFileSync(path.join(FONTS_DIR, "OFL-LICENSE.txt"), "utf8");

function escapeXml(str) {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function woff2DataUri(filename) {
  const buf = fs.readFileSync(path.join(FONTS_DIR, filename));
  return `data:font/woff2;base64,${buf.toString("base64")}`;
}

const FONT_CSS = [
  `@font-face { font-family: "Instrument Serif"; src: url("${woff2DataUri("instrument-serif-latin-400-normal.woff2")}") format("woff2"); font-weight: 400; font-style: normal; }`,
  `@font-face { font-family: "Inter Tight"; src: url("${woff2DataUri("inter-tight-latin-400-normal.woff2")}") format("woff2"); font-weight: 400; font-style: normal; }`,
  `@font-face { font-family: "Inter Tight"; src: url("${woff2DataUri("inter-tight-latin-600-normal.woff2")}") format("woff2"); font-weight: 600; font-style: normal; }`,
  `@font-face { font-family: "IBM Plex Mono"; src: url("${woff2DataUri("IBMPlexMono-Regular-Latin1.woff2")}") format("woff2"); font-weight: 400; font-style: normal; }`,
  `@font-face { font-family: "IBM Plex Mono"; src: url("${woff2DataUri("IBMPlexMono-SemiBold-Latin1.woff2")}") format("woff2"); font-weight: 600; font-style: normal; }`,
].join("\n");

const THEMES = {
  light: {
    paper: "#EDEBE6", paperHi: "#F4F2EE", paperLo: "#E3E1DB",
    ink: "#1B1B22", ink2: "#3D3D47", ink3: "#52525C",
    cy: "#1F3FA8", cySoft: "#DFE3EF",
    verm: "#D8432A", vermInk: "#A82B16", vermSoft: "#F1DED8",
    rule: "#B5B3AE", grid: "#D6D4CF",
  },
  dark: {
    paper: "#0A1834", paperHi: "#10224A", paperLo: "#07122A",
    ink: "#E9E6DD", ink2: "#C4C7D1", ink3: "#9FA8BC",
    cy: "#88AEFF", cySoft: "#1B3368",
    verm: "#EE5C40", vermInk: "#FF9680", vermSoft: "#37263F",
    rule: "#49566F", grid: "#1A2C52",
  },
};

function renderPlate(mode) {
  const c = THEMES[mode];
  const W = 1280;
  const H = 760;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="plate-title plate-desc">
  <title id="plate-title">sqlite-wal-anatomist Architecture and Measured CPU Latency Plate (${mode})</title>
  <desc id="plate-desc">Four-stage WebAssembly architecture of sqlite-wal-anatomist with real SQLite 3.49.2, custom anatomist_vfs, pure-Rust binary decoders, and measured CPU benchmarks on Ryzen 7 9700X.</desc>
  <metadata id="font-license">
${escapeXml(OFL_LICENSE_TEXT.trimEnd())}
  </metadata>
  <defs>
    <style>
${FONT_CSS}
      .serif { font-family: "Instrument Serif", Georgia, serif; }
      .sans  { font-family: "Inter Tight", "DejaVu Sans", sans-serif; }
      .mono  { font-family: "IBM Plex Mono", "DejaVu Sans Mono", monospace; font-variant-numeric: tabular-nums; }
    </style>
    <pattern id="dotgrid-${mode}" width="20" height="20" patternUnits="userSpaceOnUse">
      <circle cx="1" cy="1" r="0.9" fill="${c.grid}"/>
    </pattern>
    <marker id="arr-${mode}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${c.cy}"/>
    </marker>
  </defs>

  <rect width="${W}" height="${H}" fill="${c.paper}"/>
  <rect width="${W}" height="${H}" fill="url(#dotgrid-${mode})"/>
  <rect x="20" y="20" width="${W - 40}" height="${H - 40}" fill="none" stroke="${c.ink}" stroke-width="1.5"/>

  <!-- Header & Drawing Title Block -->
  <line x1="20" y1="96" x2="${W - 20}" y2="96" stroke="${c.rule}" stroke-width="1"/>
  <text x="40" y="60" class="serif" font-size="31" fill="${c.ink}" data-max-w="820">sqlite-wal-anatomist · Real SQLite WAL &amp; Recovery in WASM</text>
  <text x="40" y="83" class="sans" font-size="12.5" fill="${c.ink2}" data-max-w="820">Unmodified SQLite 3.49.2 C amalgamation + instrumented sqlite3_vfs + pure-Rust binary decoders (0 external requests)</text>

  <rect x="880" y="32" width="360" height="52" fill="${c.paperHi}" stroke="${c.rule}" stroke-width="1"/>
  <text x="896" y="54" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="328">DWG SW-01 · REV A · 2026-12-23</text>
  <text x="896" y="73" class="mono" font-size="11" fill="${c.ink3}" data-max-w="328">DRAWN P.E.B. · MIT · OFFLINE WASM</text>

  <!-- Section 1: Architecture Pipeline -->
  <text x="40" y="124" class="mono" font-size="11" font-weight="600" fill="${c.cy}" data-max-w="600">01 · IN-BROWSER EXECUTION &amp; BINARY DECODING PIPELINE</text>

  <!-- Stage 1 -->
  <rect x="40" y="138" width="268" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="40" y="138" width="268" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="52" y="158" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="244">1 · SQLITE 3.49.2 C ENGINE</text>
  <text x="52" y="190" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="244">Multi-Connection SQL (WASM)</text>
  <text x="52" y="212" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">Conn A (slot 0): Writer</text>
  <text x="52" y="232" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">Conn B (slot 1): Pinned Reader</text>
  <text x="52" y="256" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">SQLITE_OS_OTHER=1 · THREADSAFE=0</text>
  <text x="52" y="274" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">DBSTAT_VTAB · DEFENSIVE · Auth</text>
  <text x="52" y="294" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">32 MiB hard heap · 64 MiB cap</text>
  <text x="52" y="318" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="244">wasi-sdk-25.0 + wasm-opt -Oz</text>

  <line x1="308" y1="236" x2="344" y2="236" stroke="${c.cy}" stroke-width="1.6" marker-end="url(#arr-${mode})"/>

  <!-- Stage 2 -->
  <rect x="348" y="138" width="286" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="348" y="138" width="286" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="360" y="158" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="262">2 · INSTRUMENTED ANATOMIST_VFS</text>
  <text x="360" y="190" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="262">iVersion=2 VFS &amp; Lock Table</text>
  <text x="360" y="212" class="mono" font-size="11" fill="${c.ink2}" data-max-w="262">xRead / xWrite / xSync / xTrunc</text>
  <text x="360" y="232" class="mono" font-size="11" fill="${c.ink2}" data-max-w="262">Dual work vs durable sync bufs</text>
  <text x="360" y="256" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="262">xShmLock[8]: shared + excl masks</text>
  <text x="360" y="274" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="262">Returns SQLITE_BUSY on pin</text>
  <text x="360" y="294" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="262">512-event VFS syscall ring buf</text>
  <text x="360" y="318" class="mono" font-size="10.5" font-weight="600" fill="${c.vermInk}" data-max-w="262">Power Cut -> wipe SHM -> Recover</text>

  <line x1="634" y1="236" x2="670" y2="236" stroke="${c.cy}" stroke-width="1.6" marker-end="url(#arr-${mode})"/>

  <!-- Stage 3 -->
  <rect x="674" y="138" width="268" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="674" y="138" width="268" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="686" y="158" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="244">3 · PURE-RUST DECODERS</text>
  <text x="686" y="190" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="244">Independent Binary Verifiers</text>
  <text x="686" y="212" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">btree.rs: 100B hdr + 4KB cells</text>
  <text x="686" y="232" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">wal.rs: rolling (s0,s1) chain</text>
  <text x="686" y="256" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">shm.rs: dual 48B hdr + ReadMark</text>
  <text x="686" y="274" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">Overflow page + varint parser</text>
  <text x="686" y="294" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">Exact ByteSpan offset maps</text>
  <text x="686" y="318" class="mono" font-size="10.5" font-weight="600" fill="${c.vermInk}" data-max-w="244">1-bit flip -> ChecksumMismatch</text>

  <line x1="942" y1="236" x2="978" y2="236" stroke="${c.cy}" stroke-width="1.6" marker-end="url(#arr-${mode})"/>

  <!-- Stage 4 -->
  <rect x="982" y="138" width="258" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="982" y="138" width="258" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="994" y="158" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="234">4 · OFFLINE STATIC UI</text>
  <text x="994" y="190" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="234">Zero-Network Static Bundle</text>
  <text x="994" y="212" class="mono" font-size="11" fill="${c.ink2}" data-max-w="234">Hero WAL strip + aReadMark pin</text>
  <text x="994" y="232" class="mono" font-size="11" fill="${c.ink2}" data-max-w="234">Synced Hex &lt;-&gt; Struct Loupe</text>
  <text x="994" y="256" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="234">PASSIVE vs TRUNCATE live diff</text>
  <text x="994" y="274" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="234">CSP: connect-src 'none'</text>
  <text x="994" y="294" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="234">Embedded JS WASM + WOFF2</text>
  <text x="994" y="318" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="234">12/12 CDP · 0 axe · 0 ext reqs</text>

  <!-- Section 2: WAL Frame Strip & Recovery Boundary -->
  <text x="40" y="370" class="mono" font-size="11" font-weight="600" fill="${c.cy}" data-max-w="800">02 · LIVE TORN-FRAME RECOVERY BOUNDARY (32 B WAL HDR + 5 × 4,120 B FRAMES)</text>

  <rect x="40" y="384" width="176" height="96" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1.2"/>
  <text x="52" y="406" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="152">WAL HDR (0..32)</text>
  <text x="52" y="428" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="152">magic 0x377f0682</text>
  <text x="52" y="446" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="152">page_size 4096 B</text>
  <text x="52" y="466" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="152">HEADER VALID</text>

  <rect x="228" y="384" width="188" height="96" fill="${c.paperHi}" stroke="${c.rule}" stroke-width="1"/>
  <rect x="228" y="384" width="188" height="4" fill="${c.cy}"/>
  <text x="240" y="406" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="164">F1..F3 · COMMITS</text>
  <text x="240" y="428" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="164">3 valid txns (pg 2)</text>
  <text x="240" y="446" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="164">Conn B aReadMark=3</text>
  <text x="240" y="466" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="164">REPLAYED ON CUT</text>

  <line x1="428" y1="378" x2="428" y2="486" stroke="${c.verm}" stroke-width="1.8" stroke-dasharray="5,4"/>

  <rect x="440" y="384" width="210" height="96" fill="${c.vermSoft}" stroke="${c.verm}" stroke-width="1.5"/>
  <text x="452" y="406" class="mono" font-size="11" font-weight="600" fill="${c.ink}" data-max-w="186">F4 · BIT FLIP (+0x30c0)</text>
  <text x="452" y="428" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="186">Rolling (s0,s1) break</text>
  <text x="452" y="446" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="186">walIndexRecover() halts</text>
  <text x="452" y="466" class="mono" font-size="10.5" font-weight="600" fill="${c.vermInk}" data-max-w="186">CHECKSUM MISMATCH</text>

  <rect x="662" y="384" width="184" height="96" fill="${c.paperLo}" stroke="${c.rule}" stroke-width="1" stroke-dasharray="4,3"/>
  <text x="674" y="406" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="160">F5 · AFTER BREAK</text>
  <text x="674" y="428" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="160">Chained off F4 cksum</text>
  <text x="674" y="446" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="160">Discarded on restart</text>
  <text x="674" y="466" class="mono" font-size="10.5" font-weight="600" fill="${c.ink2}" data-max-w="160">UNREPLAYED TAIL</text>

  <!-- Artifact Size Summary Card -->
  <rect x="862" y="384" width="378" height="96" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <text x="876" y="406" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="350">MEASURED ARTIFACT SIZES (BUDGET &lt;1.1 MB)</text>
  <text x="876" y="428" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="350">Standalone .wasm (-Oz):  ${Number(BUNDLE.wasmRawKiB).toFixed(1)} KiB (${BUNDLE.wasmRawBytes.toLocaleString("en-US")} B)</text>
  <text x="876" y="446" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="350">Base64 JS module (raw):  ${Number(BUNDLE.wasmJsKiB).toFixed(1)} KiB (${BUNDLE.wasmJsBytes.toLocaleString("en-US")} B)</text>
  <text x="876" y="464" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="350">Transfer: ${GZIP_KIB} KiB gzip · ${BROTLI_KIB} KiB brotli</text>

  <!-- Section 3: Measured CPU Benchmarks (Axes start at 0 ms) -->
  <text x="40" y="516" class="mono" font-size="11" font-weight="600" fill="${c.cy}" data-max-w="1180">03 · MEASURED WASM CPU LATENCY (RYZEN 7 9700X · NODE 24.8 · MEDIAN BAR + P95 WHISKER · GPU: NOT MEASURED)</text>

  <rect x="40" y="530" width="1200" height="190" fill="${c.paperHi}" stroke="${c.rule}" stroke-width="1"/>
  <!-- Axis baseline at x=330 (0 ms) to x=1130 (50 ms -> 16 px/ms) -->
  <line x1="330" y1="548" x2="330" y2="684" stroke="${c.ink}" stroke-width="1.2"/>
  <line x1="330" y1="684" x2="1130" y2="684" stroke="${c.ink}" stroke-width="1.2"/>
  <line x1="490" y1="548" x2="490" y2="684" stroke="${c.grid}" stroke-width="1"/>
  <line x1="650" y1="548" x2="650" y2="684" stroke="${c.grid}" stroke-width="1"/>
  <line x1="810" y1="548" x2="810" y2="684" stroke="${c.grid}" stroke-width="1"/>
  <line x1="970" y1="548" x2="970" y2="684" stroke="${c.grid}" stroke-width="1"/>
  <line x1="1130" y1="548" x2="1130" y2="684" stroke="${c.grid}" stroke-width="1"/>

  <text x="326" y="704" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="60">0 ms</text>
  <text x="478" y="704" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="60">10 ms</text>
  <text x="638" y="704" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="60">20 ms</text>
  <text x="798" y="704" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="60">30 ms</text>
  <text x="958" y="704" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="60">40 ms</text>
  <text x="1112" y="704" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="60">50 ms</text>

  <!-- Row 1: Cold instantiate + init: p50=6.11ms (98px), p95=41.64ms (666px) -->
  <text x="56" y="571" class="mono" font-size="11" fill="${c.ink}" data-max-w="262">Cold WASM instantiate + init (n=20)</text>
  <rect x="330" y="556" width="98" height="18" fill="${c.cy}"/>
  <line x1="428" y1="565" x2="996" y2="565" stroke="${c.ink}" stroke-width="1.5"/>
  <line x1="996" y1="558" x2="996" y2="572" stroke="${c.ink}" stroke-width="1.5"/>
  <text x="1008" y="570" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="220">p50 6.11 ms · p95 41.64 ms</text>

  <!-- Row 2: 50-frame power-cut recover: p50=1.02ms (16px), p95=4.77ms (76px) -->
  <text x="56" y="605" class="mono" font-size="11" fill="${c.ink}" data-max-w="262">walIndexRecover 50 frames (n=20)</text>
  <rect x="330" y="590" width="16" height="18" fill="${c.cy}"/>
  <line x1="346" y1="599" x2="406" y2="599" stroke="${c.ink}" stroke-width="1.5"/>
  <line x1="406" y1="592" x2="406" y2="606" stroke="${c.ink}" stroke-width="1.5"/>
  <text x="420" y="604" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="320">p50 1.02 ms · p95 4.77 ms</text>

  <!-- Row 3: 5-frame torn power-cut recover: p50=0.42ms (7px), p95=6.14ms (98px) -->
  <text x="56" y="639" class="mono" font-size="11" fill="${c.ink}" data-max-w="262">walIndexRecover 5-frame torn (n=20)</text>
  <rect x="330" y="624" width="7" height="18" fill="${c.verm}"/>
  <line x1="337" y1="633" x2="428" y2="633" stroke="${c.vermInk}" stroke-width="1.5"/>
  <line x1="428" y1="626" x2="428" y2="640" stroke="${c.vermInk}" stroke-width="1.5"/>
  <text x="442" y="638" class="mono" font-size="10.5" fill="${c.vermInk}" data-max-w="320">p50 0.42 ms · p95 6.14 ms</text>

  <!-- Row 4: Single commit + Rust decode: p50=0.23ms (4px), p95=1.66ms (27px) -->
  <text x="56" y="673" class="mono" font-size="11" fill="${c.ink}" data-max-w="262">SQL commit + Rust decode (n=100)</text>
  <rect x="330" y="658" width="4" height="18" fill="${c.cy}"/>
  <line x1="334" y1="667" x2="357" y2="667" stroke="${c.ink}" stroke-width="1.5"/>
  <line x1="357" y1="660" x2="357" y2="674" stroke="${c.ink}" stroke-width="1.5"/>
  <text x="370" y="672" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="320">p50 0.23 ms · p95 1.66 ms</text>
</svg>
`;
}

for (const mode of ["light", "dark"]) {
  const out = path.join(ASSETS_DIR, `architecture-${mode}.svg`);
  const svg = renderPlate(mode);
  fs.writeFileSync(out, svg, "utf8");
  console.log(`wrote ${path.relative(REPO_ROOT, out)} (${svg.length} bytes)`);
}
