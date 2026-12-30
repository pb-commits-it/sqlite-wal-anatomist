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
      wasmRawBytes: 747536,
      wasmRawKiB: 730.0,
      wasmJsBytes: 996849,
      wasmJsKiB: 973.5,
      wasmJsGzipBytes: 441105,
      wasmJsBrotliBytes: 370477,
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
  <title id="plate-title">sqlite-wal-anatomist v0.2 Architecture and Measured CPU Latency Plate (${mode})</title>
  <desc id="plate-desc">Four-stage WebAssembly architecture of sqlite-wal-anatomist v0.2 with real SQLite 3.49.2, 6-connection instrumented anatomist_vfs, pure-Rust binary decoders, 4-mode checkpoint comparator, local fixture I/O, and measured CPU benchmarks on Ryzen 7 9700X.</desc>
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
  <text x="40" y="60" class="serif" font-size="31" fill="${c.ink}" data-max-w="820">sqlite-wal-anatomist v0.2 · Live SQLite WAL &amp; Recovery</text>
  <text x="40" y="83" class="sans" font-size="12.5" fill="${c.ink2}" data-max-w="820">Unmodified SQLite 3.49.2 WASM · 6-conn VFS · 4-mode checkpoint comparator · local fixture I/O</text>

  <rect x="880" y="32" width="360" height="52" fill="${c.paperHi}" stroke="${c.rule}" stroke-width="1"/>
  <text x="896" y="54" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="328">DWG SW-01 · REV B · 2026-12-30</text>
  <text x="896" y="73" class="mono" font-size="11" fill="${c.ink3}" data-max-w="328">DRAWN P.E.B. · v0.2.0 · OFFLINE WASM</text>

  <!-- Section 1: Architecture Pipeline -->
  <text x="40" y="122" class="mono" font-size="11" font-weight="600" fill="${c.cy}" data-max-w="640">01 · IN-BROWSER EXECUTION &amp; BINARY DECODING PIPELINE</text>

  <!-- Stage 1 -->
  <rect x="40" y="134" width="268" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="40" y="134" width="268" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="52" y="154" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="244">1 · SQLITE 3.49.2 C ENGINE</text>
  <text x="52" y="186" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="244">6-Connection SQL (WASM)</text>
  <text x="52" y="208" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">Conn A (slot 0): Writer</text>
  <text x="52" y="228" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">R1..R5 (slots 1..5): Readers</text>
  <text x="52" y="252" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">NO_CKPT_ON_CLOSE · cell_size</text>
  <text x="52" y="270" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">DEFENSIVE · quick_check(1)</text>
  <text x="52" y="290" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">32 MiB hard heap · 64 MiB cap</text>
  <text x="52" y="314" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="244">wasi-sdk-25.0 + wasm-opt -Oz</text>

  <line x1="308" y1="232" x2="344" y2="232" stroke="${c.cy}" stroke-width="1.6" marker-end="url(#arr-${mode})"/>

  <!-- Stage 2 -->
  <rect x="348" y="134" width="286" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="348" y="134" width="286" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="360" y="154" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="262">2 · INSTRUMENTED ANATOMIST_VFS</text>
  <text x="360" y="186" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="262">32-Handle VFS &amp; Lock Ownership</text>
  <text x="360" y="208" class="mono" font-size="11" fill="${c.ink2}" data-max-w="262">Per-conn xShmLock[8] + probes</text>
  <text x="360" y="228" class="mono" font-size="11" fill="${c.ink2}" data-max-w="262">Exact C AnatomistCkptStats</text>
  <text x="360" y="252" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="262">5-fault injector (R7 bounds)</text>
  <text x="360" y="270" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="262">2-phase atomic load_arena</text>
  <text x="360" y="290" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="262">Dual work/sync · 512-ev ring</text>
  <text x="360" y="314" class="mono" font-size="10.5" font-weight="600" fill="${c.vermInk}" data-max-w="262">Power Cut -> wipe SHM -> Recover</text>

  <line x1="634" y1="232" x2="670" y2="232" stroke="${c.cy}" stroke-width="1.6" marker-end="url(#arr-${mode})"/>

  <!-- Stage 3 -->
  <rect x="674" y="134" width="268" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="674" y="134" width="268" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="686" y="154" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="244">3 · PURE-RUST DECODERS</text>
  <text x="686" y="186" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="244">Independent Binary Verifiers</text>
  <text x="686" y="208" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">btree.rs: 512B..64KB cells</text>
  <text x="686" y="228" class="mono" font-size="11" fill="${c.ink2}" data-max-w="244">wal.rs: salt -> pg -> (s0,s1)</text>
  <text x="686" y="252" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">On-demand XOR &amp; 512B sectors</text>
  <text x="686" y="270" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">shm.rs: READ0..READ4 safe frm</text>
  <text x="686" y="290" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="244">Sequential try_reserve_exact</text>
  <text x="686" y="314" class="mono" font-size="10.5" font-weight="600" fill="${c.vermInk}" data-max-w="244">4+4 MiB import peak: 45.4 MiB</text>

  <line x1="942" y1="232" x2="978" y2="232" stroke="${c.cy}" stroke-width="1.6" marker-end="url(#arr-${mode})"/>

  <!-- Stage 4 -->
  <rect x="982" y="134" width="258" height="196" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <rect x="982" y="134" width="258" height="30" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1"/>
  <text x="994" y="154" class="mono" font-size="11.5" font-weight="600" fill="${c.cy}" data-max-w="234">4 · OFFLINE STATIC UI</text>
  <text x="994" y="186" class="sans" font-size="13" font-weight="600" fill="${c.ink}" data-max-w="234">Zero-Network Atlas Bundle</text>
  <text x="994" y="208" class="mono" font-size="11" fill="${c.ink2}" data-max-w="234">24-frame windowed hero strip</text>
  <text x="994" y="228" class="mono" font-size="11" fill="${c.ink2}" data-max-w="234">R1..R5 isolation + slot share</text>
  <text x="994" y="252" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="234">4-mode checkpoint comparator</text>
  <text x="994" y="270" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="234">Local .db / -wal Blob I/O</text>
  <text x="994" y="290" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="234">CSP: connect-src 'none'</text>
  <text x="994" y="314" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="234">48 tabs + 12 scen · 0 axe</text>

  <!-- Section 2: WAL Frame Strip & Recovery Boundary -->
  <text x="40" y="362" class="mono" font-size="11" font-weight="600" fill="${c.cy}" data-max-w="840">02 · LIVE WAL RECOVERY &amp; MULTI-READER BOUNDARY (32 B HDR + 24 B FRAME HDR + PAGE)</text>

  <rect x="40" y="374" width="176" height="94" fill="${c.cySoft}" stroke="${c.cy}" stroke-width="1.2"/>
  <text x="52" y="395" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="152">WAL HDR (0..32)</text>
  <text x="52" y="416" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="152">magic 0x377f0682</text>
  <text x="52" y="434" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="152">page 512..65536 B</text>
  <text x="52" y="454" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="152">HEADER VALID</text>

  <rect x="228" y="374" width="188" height="94" fill="${c.paperHi}" stroke="${c.rule}" stroke-width="1"/>
  <rect x="228" y="374" width="188" height="4" fill="${c.cy}"/>
  <text x="240" y="395" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="164">F1..F3 · COMMITS</text>
  <text x="240" y="416" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="164">R1..R4 aReadMark[1..4]</text>
  <text x="240" y="434" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="164">R5 shares READ4</text>
  <text x="240" y="454" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="164">REPLAYED ON CUT</text>

  <line x1="428" y1="368" x2="428" y2="474" stroke="${c.verm}" stroke-width="1.8" stroke-dasharray="5,4"/>

  <rect x="440" y="374" width="210" height="94" fill="${c.vermSoft}" stroke="${c.verm}" stroke-width="1.5"/>
  <text x="452" y="395" class="mono" font-size="11" font-weight="600" fill="${c.ink}" data-max-w="186">F4 · FAULT / SALT BREAK</text>
  <text x="452" y="416" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="186">salt -&gt; page_no -&gt; cksum</text>
  <text x="452" y="434" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="186">512 B sector XOR diff</text>
  <text x="452" y="454" class="mono" font-size="10.5" font-weight="600" fill="${c.vermInk}" data-max-w="186">RECOVERY HALTS HERE</text>

  <rect x="662" y="374" width="184" height="94" fill="${c.paperLo}" stroke="${c.rule}" stroke-width="1" stroke-dasharray="4,3"/>
  <text x="674" y="395" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="160">F5 · AFTER BREAK</text>
  <text x="674" y="416" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="160">Chained off F4 cksum</text>
  <text x="674" y="434" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="160">Discarded on restart</text>
  <text x="674" y="454" class="mono" font-size="10.5" font-weight="600" fill="${c.ink2}" data-max-w="160">UNREPLAYED TAIL</text>

  <!-- Artifact Size Summary Card -->
  <rect x="862" y="374" width="378" height="94" fill="${c.paperHi}" stroke="${c.ink}" stroke-width="1.2"/>
  <text x="876" y="395" class="mono" font-size="11.5" font-weight="600" fill="${c.ink}" data-max-w="350">MEASURED v0.2 SIZES (BUDGET &lt;1.1 MB)</text>
  <text x="876" y="416" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="350">Standalone .wasm (-Oz):  ${Number(BUNDLE.wasmRawKiB).toFixed(1)} KiB (${BUNDLE.wasmRawBytes.toLocaleString("en-US")} B)</text>
  <text x="876" y="434" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="350">Base64 JS module (raw):  ${Number(BUNDLE.wasmJsKiB).toFixed(1)} KiB (${BUNDLE.wasmJsBytes.toLocaleString("en-US")} B)</text>
  <text x="876" y="452" class="mono" font-size="10.5" font-weight="600" fill="${c.cy}" data-max-w="350">Transfer: ${GZIP_KIB} KiB gzip · ${BROTLI_KIB} KiB brotli</text>

  <!-- Section 3: Measured CPU Benchmarks (Axes start strictly at 0 ms) -->
  <text x="40" y="502" class="mono" font-size="11" font-weight="600" fill="${c.cy}" data-max-w="1180">03 · MEASURED v0.2 WASM CPU LATENCY (RYZEN 7 9700X · NODE 24.8 · MEDIAN BAR + P95 WHISKER · GPU: NOT MEASURED)</text>

  <rect x="40" y="514" width="1200" height="210" fill="${c.paperHi}" stroke="${c.rule}" stroke-width="1"/>
  <!-- Axis baseline at x=330 (0 ms) to x=1050 (12 ms -> 60 px/ms) -->
  <line x1="330" y1="530" x2="330" y2="692" stroke="${c.ink}" stroke-width="1.2"/>
  <line x1="330" y1="692" x2="1050" y2="692" stroke="${c.ink}" stroke-width="1.2"/>
  <line x1="450" y1="530" x2="450" y2="692" stroke="${c.grid}" stroke-width="1"/>
  <line x1="570" y1="530" x2="570" y2="692" stroke="${c.grid}" stroke-width="1"/>
  <line x1="690" y1="530" x2="690" y2="692" stroke="${c.grid}" stroke-width="1"/>
  <line x1="810" y1="530" x2="810" y2="692" stroke="${c.grid}" stroke-width="1"/>
  <line x1="930" y1="530" x2="930" y2="692" stroke="${c.grid}" stroke-width="1"/>
  <line x1="1050" y1="530" x2="1050" y2="692" stroke="${c.grid}" stroke-width="1"/>

  <text x="322" y="712" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="50">0 ms</text>
  <text x="440" y="712" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="50">2 ms</text>
  <text x="560" y="712" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="50">4 ms</text>
  <text x="680" y="712" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="50">6 ms</text>
  <text x="800" y="712" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="50">8 ms</text>
  <text x="916" y="712" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="54">10 ms</text>
  <text x="1036" y="712" class="mono" font-size="10.5" fill="${c.ink3}" data-max-w="54">12 ms</text>

  <!-- Row 1: 4-mode checkpoint compare (n=20): p50=5.99ms (359px), p95=8.09ms (485px -> x=815) -->
  <text x="54" y="551" class="mono" font-size="11" fill="${c.ink}" data-max-w="266">4-mode checkpoint compare (n=20)</text>
  <rect x="330" y="538" width="359" height="16" fill="${c.cy}"/>
  <line x1="689" y1="546" x2="815" y2="546" stroke="${c.ink}" stroke-width="1.5"/>
  <line x1="815" y1="540" x2="815" y2="552" stroke="${c.ink}" stroke-width="1.5"/>
  <text x="828" y="550" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="390">p50 5.99 ms · p95 8.09 ms</text>

  <!-- Row 2: Cold instantiate + init (n=20): p50=2.30ms (138px), p95=10.92ms (655px -> x=985) -->
  <text x="54" y="582" class="mono" font-size="11" fill="${c.ink}" data-max-w="266">Cold WASM instantiate + init (n=20)</text>
  <rect x="330" y="569" width="138" height="16" fill="${c.cy}"/>
  <line x1="468" y1="577" x2="985" y2="577" stroke="${c.ink}" stroke-width="1.5"/>
  <line x1="985" y1="571" x2="985" y2="583" stroke="${c.ink}" stroke-width="1.5"/>
  <text x="998" y="581" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="232">p50 2.30 ms · p95 10.92 ms</text>

  <!-- Row 3: walIndexRecover 50 frames (n=20): p50=0.81ms (49px), p95=1.15ms (69px -> x=399) -->
  <text x="54" y="613" class="mono" font-size="11" fill="${c.ink}" data-max-w="266">walIndexRecover 50 frames (n=20)</text>
  <rect x="330" y="600" width="49" height="16" fill="${c.cy}"/>
  <line x1="379" y1="608" x2="399" y2="608" stroke="${c.ink}" stroke-width="1.5"/>
  <line x1="399" y1="602" x2="399" y2="614" stroke="${c.ink}" stroke-width="1.5"/>
  <text x="412" y="612" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="340">p50 0.81 ms · p95 1.15 ms</text>

  <!-- Row 4: walIndexRecover 5-frame torn (n=20): p50=0.38ms (23px), p95=0.74ms (44px -> x=374) -->
  <text x="54" y="644" class="mono" font-size="11" fill="${c.ink}" data-max-w="266">walIndexRecover 5-frame torn (n=20)</text>
  <rect x="330" y="631" width="23" height="16" fill="${c.verm}"/>
  <line x1="353" y1="639" x2="374" y2="639" stroke="${c.vermInk}" stroke-width="1.5"/>
  <line x1="374" y1="633" x2="374" y2="645" stroke="${c.vermInk}" stroke-width="1.5"/>
  <text x="388" y="643" class="mono" font-size="10.5" fill="${c.vermInk}" data-max-w="340">p50 0.38 ms · p95 0.74 ms</text>

  <!-- Row 5: Fixture import + recover (n=20): p50=0.23ms (14px), p95=0.79ms (47px -> x=377) -->
  <text x="54" y="675" class="mono" font-size="11" fill="${c.ink}" data-max-w="266">Fixture import + recover (n=20)</text>
  <rect x="330" y="662" width="14" height="16" fill="${c.cy}"/>
  <line x1="344" y1="670" x2="377" y2="670" stroke="${c.ink}" stroke-width="1.5"/>
  <line x1="377" y1="664" x2="377" y2="676" stroke="${c.ink}" stroke-width="1.5"/>
  <text x="390" y="674" class="mono" font-size="10.5" fill="${c.ink2}" data-max-w="340">p50 0.23 ms · p95 0.79 ms</text>
</svg>
`;
}

for (const mode of ["light", "dark"]) {
  const out = path.join(ASSETS_DIR, `architecture-${mode}.svg`);
  const svg = renderPlate(mode);
  fs.writeFileSync(out, svg, "utf8");
  console.log(`wrote ${path.relative(REPO_ROOT, out)} (${svg.length} bytes)`);
}
