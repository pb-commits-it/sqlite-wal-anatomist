import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(WEB_DIR, "..");
const DIST_DIR = path.join(WEB_DIR, "dist");
const WASM_PATH = path.join(REPO_ROOT, "dist", "wal_anatomist.wasm");

if (!fs.existsSync(WASM_PATH)) {
  throw new Error(`Missing WASM binary at ${WASM_PATH}; run ./scripts/build_wasm.sh first`);
}

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(path.join(DIST_DIR, "fonts"), { recursive: true });

// 1. Bundle TypeScript application (zero external runtime deps)
await esbuild.build({
  entryPoints: [path.join(WEB_DIR, "src", "app.ts")],
  outfile: path.join(DIST_DIR, "app.js"),
  bundle: true,
  minify: true,
  sourcemap: true,
  format: "iife",
  target: ["es2022"],
  legalComments: "none",
});

// 2. Embed standalone .wasm into a same-origin static JS module so CSP connect-src 'none' stays strictly enforced
const wasmBuf = fs.readFileSync(WASM_PATH);
const wasmB64 = wasmBuf.toString("base64");
const provisionalJs = Buffer.from(`window.__WAL_WASM_B64__="${wasmB64}";\n`, "utf8");
const wasmJsGzipEst = zlib.gzipSync(provisionalJs, { level: 9 }).length;
const wasmJsBrotliEst = zlib.brotliCompressSync(provisionalJs, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
}).length;
const wasmMeta = {
  rawBytes: wasmBuf.length,
  b64JsBytes: wasmB64.length + 140,
  gzipBytes: wasmJsGzipEst,
  brotliBytes: wasmJsBrotliEst,
};
const wasmJs = `window.__WAL_WASM_META__=${JSON.stringify(wasmMeta)};window.__WAL_WASM_B64__="${wasmB64}";\n`;
const wasmJsPath = path.join(DIST_DIR, "wal-wasm.js");
fs.writeFileSync(wasmJsPath, wasmJs, "utf8");
const finalWasmJsBuf = Buffer.from(wasmJs, "utf8");
const exactMeta = {
  rawBytes: wasmBuf.length,
  b64JsBytes: finalWasmJsBuf.length,
  gzipBytes: zlib.gzipSync(finalWasmJsBuf, { level: 9 }).length,
  brotliBytes: zlib.brotliCompressSync(finalWasmJsBuf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  }).length,
};
const finalWasmJs = `window.__WAL_WASM_META__=${JSON.stringify(exactMeta)};window.__WAL_WASM_B64__="${wasmB64}";\n`;
fs.writeFileSync(wasmJsPath, finalWasmJs, "utf8");

// 3. Copy static HTML, CSS, favicon, and local WOFF2 fonts
fs.copyFileSync(path.join(WEB_DIR, "index.html"), path.join(DIST_DIR, "index.html"));
fs.copyFileSync(path.join(WEB_DIR, "styles.css"), path.join(DIST_DIR, "styles.css"));
fs.copyFileSync(path.join(WEB_DIR, "favicon.svg"), path.join(DIST_DIR, "favicon.svg"));
for (const f of fs.readdirSync(path.join(WEB_DIR, "fonts"))) {
  if (f.endsWith(".woff2") || f.endsWith(".txt")) {
    fs.copyFileSync(path.join(WEB_DIR, "fonts", f), path.join(DIST_DIR, "fonts", f));
  }
}

// 4. Measure and write honest bundle telemetry (raw .wasm, base64 JS module, gzip, brotli)
const wasmJsBuf = Buffer.from(finalWasmJs, "utf8");
const appJsBuf = fs.readFileSync(path.join(DIST_DIR, "app.js"));
const cssBuf = fs.readFileSync(path.join(DIST_DIR, "styles.css"));
const htmlBuf = fs.readFileSync(path.join(DIST_DIR, "index.html"));
const distFontsDir = path.join(DIST_DIR, "fonts");
const woff2Files = fs.readdirSync(distFontsDir).filter((f) => f.endsWith(".woff2"));
const fontsWoff2Bytes = woff2Files.reduce(
  (sum, f) => sum + fs.statSync(path.join(distFontsDir, f)).size,
  0
);

const metrics = {
  wasmRawBytes: wasmBuf.length,
  wasmRawKiB: Number((wasmBuf.length / 1024).toFixed(1)),
  wasmJsBytes: wasmJsBuf.length,
  wasmJsKiB: Number((wasmJsBuf.length / 1024).toFixed(1)),
  wasmJsGzipBytes: zlib.gzipSync(wasmJsBuf, { level: 9 }).length,
  wasmJsBrotliBytes: zlib.brotliCompressSync(wasmJsBuf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  }).length,
  appJsBytes: appJsBuf.length,
  appJsGzipBytes: zlib.gzipSync(appJsBuf, { level: 9 }).length,
  cssBytes: cssBuf.length,
  htmlBytes: htmlBuf.length,
  fontsWoff2Bytes,
  fontsWoff2Count: woff2Files.length,
};
fs.writeFileSync(path.join(DIST_DIR, "bundle-metrics.json"), JSON.stringify(metrics, null, 2) + "\n");
console.log("web build complete:", JSON.stringify(metrics, null, 2));
