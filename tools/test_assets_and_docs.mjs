import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FONTS_DIR = path.join(REPO_ROOT, "web", "fonts");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");
const README_PATH = path.join(REPO_ROOT, "README.md");

const BANNED_SUBSET_SHA256 = new Set([
  "7ced53420784c93cecccb7c27237594f0e41e5a7990581565f0aef8eda9e9d2f",
  "6e618344335cc436ffd25deba4f4cb5a60ca6c3a4832e67f236ca43922f74eea",
  "cecb8f0bc58b996a828bc0a23e2814e4acec33f0f531adf565c0248e242061e1",
]);

const WOFF2_KNOWN_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post",
  "cvt ", "fpgm", "loca", "glyf", "prep", "CFF ", "VORG", "EBDT",
  "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea",
  "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH",
  "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar",
  "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar",
  "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop",
  "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function readUIntBase128(buf, state) {
  let accum = 0;
  for (let i = 0; i < 5; i++) {
    const b = buf[state.off++];
    if (i === 0 && b === 0x80) throw new Error("Invalid UIntBase128 leading zero");
    if ((accum & 0xfe000000) !== 0) throw new Error("UIntBase128 overflow");
    accum = (accum << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return accum >>> 0;
  }
  throw new Error("UIntBase128 exceeds 5 bytes");
}

function parseWoff2Metadata(buf) {
  assert.equal(buf.toString("ascii", 0, 4), "wOF2", "Expected WOFF2 signature");
  const numTables = buf.readUInt16BE(12);
  const totalCompressedSize = buf.readUInt32BE(20);
  const state = { off: 48 };
  const tables = [];
  for (let i = 0; i < numTables; i++) {
    const flags = buf[state.off++];
    const tagIdx = flags & 0x3f;
    const xformVer = (flags >> 6) & 0x03;
    const tag = tagIdx === 63
      ? buf.toString("ascii", state.off, (state.off += 4))
      : WOFF2_KNOWN_TAGS[tagIdx];
    const origLength = readUIntBase128(buf, state);
    const hasTransform = (tag === "glyf" || tag === "loca") ? (xformVer !== 3) : (xformVer !== 0);
    const transformLength = hasTransform ? readUIntBase128(buf, state) : origLength;
    tables.push({ tag, transformLength });
  }

  const stream = zlib.brotliDecompressSync(buf.subarray(state.off, state.off + totalCompressedSize));
  let offset = 0;
  const tableMap = {};
  for (const t of tables) {
    tableMap[t.tag] = stream.subarray(offset, offset + t.transformLength);
    offset += t.transformLength;
  }

  const maxp = tableMap.maxp;
  assert.ok(maxp && maxp.length >= 6, "Missing OpenType maxp table");
  const numGlyphs = maxp.readUInt16BE(4);

  const nameBuf = tableMap.name;
  assert.ok(nameBuf && nameBuf.length >= 6, "Missing OpenType name table");
  const nameCount = nameBuf.readUInt16BE(2);
  const stringOffset = nameBuf.readUInt16BE(4);
  const names = {};
  for (let i = 0; i < nameCount; i++) {
    const rec = 6 + i * 12;
    const platformID = nameBuf.readUInt16BE(rec);
    const encodingID = nameBuf.readUInt16BE(rec + 2);
    const langID = nameBuf.readUInt16BE(rec + 4);
    const nameID = nameBuf.readUInt16BE(rec + 6);
    const len = nameBuf.readUInt16BE(rec + 8);
    const off = nameBuf.readUInt16BE(rec + 10);
    if (![1, 4, 5, 6].includes(nameID)) continue;
    const raw = nameBuf.subarray(stringOffset + off, stringOffset + off + len);
    let text = null;
    if (platformID === 3 && (encodingID === 1 || encodingID === 10)) {
      const swapped = Buffer.alloc(raw.length);
      for (let j = 0; j + 1 < raw.length; j += 2) {
        swapped[j] = raw[j + 1];
        swapped[j + 1] = raw[j];
      }
      text = swapped.toString("utf16le");
    } else if (platformID === 1 && encodingID === 0 && !(nameID in names)) {
      text = raw.toString("latin1");
    }
    if (text !== null && ((platformID === 3 && langID === 0x0409) || !(nameID in names))) {
      names[nameID] = text;
    }
  }

  const cmapBuf = tableMap.cmap;
  assert.ok(cmapBuf && cmapBuf.length >= 4, "Missing OpenType cmap table");
  const codepoints = new Set();
  const numSubtables = cmapBuf.readUInt16BE(2);
  for (let i = 0; i < numSubtables; i++) {
    const rec = 4 + i * 8;
    const plat = cmapBuf.readUInt16BE(rec);
    const enc = cmapBuf.readUInt16BE(rec + 2);
    const subOff = cmapBuf.readUInt32BE(rec + 4);
    if (!(plat === 0 || (plat === 3 && (enc === 1 || enc === 10)))) continue;
    const fmt = cmapBuf.readUInt16BE(subOff);
    if (fmt === 4) {
      const segCount = cmapBuf.readUInt16BE(subOff + 6) / 2;
      const endOff = subOff + 14;
      const startOff = endOff + segCount * 2 + 2;
      const deltaOff = startOff + segCount * 2;
      const rangeOff = deltaOff + segCount * 2;
      for (let s = 0; s < segCount; s++) {
        const endCode = cmapBuf.readUInt16BE(endOff + s * 2);
        const startCode = cmapBuf.readUInt16BE(startOff + s * 2);
        if (startCode === 0xffff) continue;
        const idDelta = cmapBuf.readInt16BE(deltaOff + s * 2);
        const idRangeOffset = cmapBuf.readUInt16BE(rangeOff + s * 2);
        for (let cp = startCode; cp <= endCode; cp++) {
          let gid;
          if (idRangeOffset === 0) {
            gid = (cp + idDelta) & 0xffff;
          } else {
            const gOff = rangeOff + s * 2 + idRangeOffset + (cp - startCode) * 2;
            gid = cmapBuf.readUInt16BE(gOff);
            if (gid !== 0) gid = (gid + idDelta) & 0xffff;
          }
          if (gid !== 0) codepoints.add(cp);
        }
      }
    } else if (fmt === 12) {
      const numGroups = cmapBuf.readUInt32BE(subOff + 12);
      for (let g = 0; g < numGroups; g++) {
        const gOff = subOff + 16 + g * 12;
        const start = cmapBuf.readUInt32BE(gOff);
        const end = cmapBuf.readUInt32BE(gOff + 4);
        const startGid = cmapBuf.readUInt32BE(gOff + 8);
        for (let cp = start; cp <= end; cp++) {
          if (startGid + (cp - start) !== 0) codepoints.add(cp);
        }
      }
    }
  }

  return { numGlyphs, names, codepoints };
}

function parseProvenance(text) {
  const entries = new Map();
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      if (current && current.file) {
        entries.set(current.file, current);
        current = null;
      }
      continue;
    }
    const idx = line.indexOf(":");
    assert.ok(idx > 0, `Malformed provenance line: ${line}`);
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key === "file") {
      if (current && current.file) entries.set(current.file, current);
      current = { file: val };
    } else {
      assert.ok(current, `Provenance field '${key}' before 'file:' header`);
      current[key] = val;
    }
  }
  if (current && current.file) entries.set(current.file, current);
  return entries;
}

function extractWasiKeys(filePath) {
  const src = fs.readFileSync(filePath, "utf8");
  const m = /wasi_snapshot_preview1\s*:\s*\{/.exec(src);
  assert.ok(m, `Missing wasi_snapshot_preview1 object in ${filePath}`);
  let idx = m.index + m[0].length;
  let depth = 1;
  const keys = [];
  let lineStart = true;
  let token = "";
  while (idx < src.length && depth > 0) {
    const ch = src[idx];
    if (ch === "{") {
      depth++;
      lineStart = false;
      token = "";
    } else if (ch === "}") {
      depth--;
      lineStart = false;
      token = "";
    } else if (ch === "\n") {
      lineStart = true;
      token = "";
    } else if (depth === 1 && lineStart) {
      if (/\s/.test(ch)) {
        // leading whitespace
      } else if (/[A-Za-z0-9_]/.test(ch)) {
        token += ch;
      } else if (ch === ":" && token.length > 0) {
        keys.push(token);
        token = "";
        lineStart = false;
      } else {
        token = "";
        lineStart = false;
      }
    }
    idx++;
  }
  assert.equal(depth, 0, `Unbalanced braces parsing wasi_snapshot_preview1 in ${filePath}`);
  return keys;
}

const results = [];
function runTest(id, name, fn) {
  try {
    fn();
    results.push({ id, name, ok: true });
    console.log(`PASS ${id}: ${name}`);
  } catch (err) {
    results.push({ id, name, ok: false, error: err.message });
    console.error(`FAIL ${id}: ${name}\n  -> ${err.message}`);
  }
}

runTest("T1", "OFL-LICENSE.txt includes SIL OFL 1.1 and IBM Plex Reserved Font Name notice", () => {
  const oflPath = path.join(FONTS_DIR, "OFL-LICENSE.txt");
  const ofl = fs.readFileSync(oflPath, "utf8");
  assert.ok(
    ofl.includes("SIL OPEN FONT LICENSE Version 1.1"),
    "web/fonts/OFL-LICENSE.txt must contain 'SIL OPEN FONT LICENSE Version 1.1'"
  );
  const plexLine = ofl.split(/\r?\n/).find((l) => l.startsWith("IBM Plex Mono:"));
  assert.ok(plexLine, "web/fonts/OFL-LICENSE.txt must contain an 'IBM Plex Mono:' copyright line");
  assert.ok(
    plexLine.includes('with Reserved Font Name "Plex"'),
    `IBM Plex Mono copyright line omits RFN notice: ${plexLine}`
  );
});

runTest("T2", "Font PROVENANCE.txt, SHA-256 digests, OpenType headers, and cmap coverage", () => {
  const provPath = path.join(FONTS_DIR, "PROVENANCE.txt");
  assert.ok(fs.existsSync(provPath), "Missing web/fonts/PROVENANCE.txt");
  const provText = fs.readFileSync(provPath, "utf8");
  assert.ok(
    !/\b\d+\.\d+\.\d+\.\d+\b/.test(provText),
    "web/fonts/PROVENANCE.txt must not contain 4-part dotted version strings"
  );
  const entries = parseProvenance(provText);
  const woff2Files = fs.readdirSync(FONTS_DIR).filter((f) => f.endsWith(".woff2")).sort();
  assert.equal(woff2Files.length, 8, `Expected 8 .woff2 files in web/fonts/, found ${woff2Files.length}`);
  assert.deepEqual(
    [...entries.keys()].sort(),
    woff2Files,
    "PROVENANCE.txt file list must exactly match web/fonts/*.woff2"
  );

  const requiredCodepoints = [];
  for (let cp = 0x20; cp <= 0x7e; cp++) requiredCodepoints.push(cp);
  requiredCodepoints.push(0x00b7, 0x00d7, 0x2014, 0x2026);

  let ibmPlexCount = 0;
  for (const filename of woff2Files) {
    const buf = fs.readFileSync(path.join(FONTS_DIR, filename));
    const digest = sha256(buf);
    assert.ok(!BANNED_SUBSET_SHA256.has(digest), `Banned third-party subset hash found in ${filename}: ${digest}`);

    const entry = entries.get(filename);
    for (const field of [
      "upstream_repo",
      "release_tag",
      "archive_path",
      "bytes",
      "maxp_num_glyphs",
      "name_id_1",
      "name_id_5",
      "name_id_6",
      "rfn_status",
      "sha256",
    ]) {
      assert.ok(entry[field], `PROVENANCE.txt entry for ${filename} missing '${field}'`);
    }
    assert.equal(Number(entry.bytes), buf.length, `Byte size mismatch in PROVENANCE.txt for ${filename}`);
    assert.equal(entry.sha256, digest, `SHA-256 mismatch in PROVENANCE.txt for ${filename}`);

    const meta = parseWoff2Metadata(buf);
    assert.equal(
      meta.numGlyphs,
      Number(entry.maxp_num_glyphs),
      `maxp.numGlyphs mismatch for ${filename}: actual=${meta.numGlyphs}, provenance=${entry.maxp_num_glyphs}`
    );
    assert.equal(meta.names[1], entry.name_id_1, `nameID 1 mismatch for ${filename}`);
    assert.ok(
      typeof meta.names[5] === "string" && meta.names[5].startsWith(entry.name_id_5),
      `nameID 5 mismatch for ${filename}: actual='${meta.names[5]}', provenance='${entry.name_id_5}'`
    );
    assert.equal(meta.names[6], entry.name_id_6, `nameID 6 mismatch for ${filename}`);

    if (filename.startsWith("IBMPlexMono-")) {
      ibmPlexCount++;
      assert.ok(meta.numGlyphs >= 313, `${filename} numGlyphs ${meta.numGlyphs} < 313`);
      assert.ok(meta.names[1].startsWith("IBM Plex Mono"), `${filename} unexpected nameID 1: ${meta.names[1]}`);
      assert.ok(meta.names[4].startsWith("IBM Plex Mono"), `${filename} unexpected nameID 4: ${meta.names[4]}`);
      assert.equal(meta.names[5], "Version 2.005", `${filename} unexpected nameID 5: ${meta.names[5]}`);
      assert.ok(meta.names[6].startsWith("IBMPlexMono"), `${filename} unexpected nameID 6: ${meta.names[6]}`);
      const missing = requiredCodepoints.filter((cp) => !meta.codepoints.has(cp));
      assert.equal(
        missing.length,
        0,
        `${filename} missing required codepoints: ${missing.map((cp) => `U+${cp.toString(16).toUpperCase()}`).join(", ")}`
      );
    }
  }
  assert.equal(ibmPlexCount, 3, `Expected 3 official IBMPlexMono-*.woff2 files, found ${ibmPlexCount}`);
});

runTest("T3", "CSS, HTML, and web/dist font reference parity", () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, "web", "styles.css"), "utf8");
  const html = fs.readFileSync(path.join(REPO_ROOT, "web", "index.html"), "utf8");
  const woff2Set = new Set(fs.readdirSync(FONTS_DIR).filter((f) => f.endsWith(".woff2")));
  const distFontsDir = path.join(REPO_ROOT, "web", "dist", "fonts");
  const distExists = fs.existsSync(distFontsDir);

  const cssFonts = [...css.matchAll(/url\("\.\/fonts\/([^"]+\.woff2)"\)/g)].map((m) => m[1]);
  assert.equal(cssFonts.length, 8, `Expected 8 @font-face WOFF2 URLs in web/styles.css, found ${cssFonts.length}`);
  for (const f of cssFonts) {
    assert.ok(woff2Set.has(f), `web/styles.css references missing font: ${f}`);
    if (distExists) {
      assert.ok(fs.existsSync(path.join(distFontsDir, f)), `web/dist/fonts missing font: ${f}`);
    }
  }
  assert.deepEqual([...new Set(cssFonts)].sort(), [...woff2Set].sort(), "Unused or missing WOFF2 files vs web/styles.css");

  const preloadFonts = [...html.matchAll(/<link\s+rel="preload"\s+href="\.\/fonts\/([^"]+\.woff2)"[^>]*as="font"/g)].map((m) => m[1]);
  assert.ok(preloadFonts.length >= 2, `Expected >=2 font preload links in web/index.html, found ${preloadFonts.length}`);
  for (const f of preloadFonts) {
    assert.ok(woff2Set.has(f), `web/index.html preloads missing font: ${f}`);
    if (distExists) {
      assert.ok(fs.existsSync(path.join(distFontsDir, f)), `web/dist/fonts missing preloaded font: ${f}`);
    }
  }
  if (distExists) {
    assert.ok(fs.existsSync(path.join(distFontsDir, "OFL-LICENSE.txt")), "web/dist/fonts missing OFL-LICENSE.txt");
    assert.ok(fs.existsSync(path.join(distFontsDir, "PROVENANCE.txt")), "web/dist/fonts missing PROVENANCE.txt");
  }
});

runTest("T4", "SVG strict XML parse, <metadata id=\"font-license\">, and embedded WOFF2 SHA-256 parity", () => {
  const oflText = fs.readFileSync(path.join(FONTS_DIR, "OFL-LICENSE.txt"), "utf8").trim();
  const repoFontHashes = new Map();
  for (const f of fs.readdirSync(FONTS_DIR).filter((x) => x.endsWith(".woff2"))) {
    repoFontHashes.set(sha256(fs.readFileSync(path.join(FONTS_DIR, f))), f);
  }
  const genSrc = fs.readFileSync(path.join(REPO_ROOT, "tools", "generate_plates.mjs"), "utf8");
  const expectedEmbedded = [...genSrc.matchAll(/woff2DataUri\("([^"]+\.woff2)"\)/g)].map((m) => m[1]);
  assert.equal(expectedEmbedded.length, 5, `Expected 5 woff2DataUri calls in tools/generate_plates.mjs, found ${expectedEmbedded.length}`);
  const expectedHashes = expectedEmbedded.map((f) => sha256(fs.readFileSync(path.join(FONTS_DIR, f))));

  for (const plate of ["architecture-light.svg", "architecture-dark.svg"]) {
    const svgPath = path.join(ASSETS_DIR, plate);
    const svgText = fs.readFileSync(svgPath, "utf8");

    // (a) Strict XML 1.0 parse + <metadata id="font-license"> extraction via Python ElementTree
    const parsedJson = execFileSync(
      "python3",
      [
        "-c",
        'import json, sys, xml.etree.ElementTree as ET\n' +
          'root = ET.parse(sys.argv[1]).getroot()\n' +
          'meta = root.find(".//{http://www.w3.org/2000/svg}metadata[@id=\'font-license\']")\n' +
          'print(json.dumps({"tag": root.tag, "hasMeta": meta is not None, "metaText": (meta.text if meta is not None else "")}))\n',
        svgPath,
      ],
      { encoding: "utf8", maxBuffer: 1024 * 1024 }
    );
    const parsed = JSON.parse(parsedJson);
    assert.equal(parsed.tag, "{http://www.w3.org/2000/svg}svg", `${plate}: unexpected root tag ${parsed.tag}`);

    // (b) XML 1.0 section 2.5 comment check: zero '--' inside <!-- ... -->
    for (const cm of svgText.matchAll(/<!--([\s\S]*?)-->/g)) {
      assert.ok(!cm[1].includes("--"), `${plate}: XML comment contains forbidden '--'`);
    }

    // (c) <metadata id="font-license"> matches web/fonts/OFL-LICENSE.txt
    assert.ok(parsed.hasMeta, `${plate}: missing <metadata id="font-license">`);
    const metaTrimmed = parsed.metaText.trim();
    assert.ok(
      metaTrimmed.includes("SIL OPEN FONT LICENSE Version 1.1"),
      `${plate}: <metadata id="font-license"> missing SIL OFL 1.1 heading`
    );
    assert.ok(
      metaTrimmed.includes('with Reserved Font Name "Plex"'),
      `${plate}: <metadata id="font-license"> missing IBM Plex RFN notice`
    );
    assert.equal(metaTrimmed, oflText, `${plate}: <metadata id="font-license"> text differs from web/fonts/OFL-LICENSE.txt`);

    // (d) Embedded WOFF2 byte-for-byte parity + zero external URLs outside <metadata>
    const withoutMeta = svgText.replace(/<metadata id="font-license">[\s\S]*?<\/metadata>/, "");
    assert.ok(
      !/https?:\/\//i.test(withoutMeta.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")),
      `${plate}: unexpected external HTTP(S) URL outside <metadata id="font-license">`
    );
    const uris = [...svgText.matchAll(/data:font\/woff2;base64,([A-Za-z0-9+/=]+)/g)].map((m) => m[1]);
    assert.equal(uris.length, 5, `${plate}: expected 5 embedded WOFF2 data URIs, found ${uris.length}`);
    const actualHashes = uris.map((b64) => sha256(Buffer.from(b64, "base64")));
    assert.deepEqual(actualHashes, expectedHashes, `${plate}: embedded WOFF2 hashes do not match web/fonts/`);
    for (const h of actualHashes) {
      assert.ok(repoFontHashes.has(h), `${plate}: embedded font hash ${h} missing from web/fonts/`);
      assert.ok(!BANNED_SUBSET_SHA256.has(h), `${plate}: embedded banned subset font hash ${h}`);
    }
  }
});

runTest("T5", "README.md artifact table matches exact CSS, HTML, and bundled WOFF2 sizes", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const woff2Files = fs.readdirSync(FONTS_DIR).filter((f) => f.endsWith(".woff2")).sort();
  const totalFontBytes = woff2Files.reduce((acc, f) => acc + fs.statSync(path.join(FONTS_DIR, f)).size, 0);
  const expectedKiB = (totalFontBytes / 1024).toFixed(1);
  const cssBytes = fs.statSync(path.join(REPO_ROOT, "web", "styles.css")).size;
  const htmlBytes = fs.statSync(path.join(REPO_ROOT, "web", "index.html")).size;

  const row = readme.split(/\r?\n/).find((l) => l.includes("web/dist/styles.css") && l.includes("web/dist/index.html"));
  assert.ok(row, "README.md missing Stylesheet + HTML artifact table row");

  const sizeMatch = /\*\*([0-9,]+)\s+B\s+\+\s+([0-9,]+)\s+B\*\*/.exec(row);
  assert.ok(sizeMatch, `Could not parse CSS + HTML byte sizes from README row: ${row}`);
  const docCssBytes = Number(sizeMatch[1].replace(/,/g, ""));
  const docHtmlBytes = Number(sizeMatch[2].replace(/,/g, ""));
  assert.equal(docCssBytes, cssBytes, `README styles.css bytes (${docCssBytes}) != actual (${cssBytes})`);
  assert.equal(docHtmlBytes, htmlBytes, `README index.html bytes (${docHtmlBytes}) != actual (${htmlBytes})`);

  const fontMatch = /`([0-9]+(?:\.[0-9]+)?)\s+KiB`(?:\s*\(`([0-9,]+)\s+B`\))?\s+across\s+(\d+)\s+weights/.exec(row);
  assert.ok(fontMatch, `Could not parse WOFF2 size and weight count from README row: ${row}`);
  assert.equal(fontMatch[1], expectedKiB, `README WOFF2 KiB (${fontMatch[1]}) != actual (${expectedKiB})`);
  if (fontMatch[2]) {
    assert.equal(Number(fontMatch[2].replace(/,/g, "")), totalFontBytes, `README WOFF2 bytes (${fontMatch[2]}) != actual (${totalFontBytes})`);
  }
  assert.equal(Number(fontMatch[3]), woff2Files.length, `README font weight count (${fontMatch[3]}) != actual (${woff2Files.length})`);

  const metricsPath = path.join(REPO_ROOT, "web", "dist", "bundle-metrics.json");
  if (fs.existsSync(metricsPath)) {
    const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
    assert.equal(metrics.fontsWoff2Bytes, totalFontBytes, "bundle-metrics.json fontsWoff2Bytes mismatch");
    assert.equal(metrics.fontsWoff2Count, woff2Files.length, "bundle-metrics.json fontsWoff2Count mismatch");
    assert.equal(metrics.cssBytes, cssBytes, "bundle-metrics.json cssBytes mismatch");
    assert.equal(metrics.htmlBytes, htmlBytes, "bundle-metrics.json htmlBytes mismatch");
  }
});

runTest("T6", "README.md WAL header and frame header byte geometry parity with wal.rs", () => {
  const walRs = fs.readFileSync(path.join(REPO_ROOT, "crates", "wal-anatomist-wasm", "src", "wal.rs"), "utf8");
  const hdrMatch = /pub const WAL_HEADER_LEN:\s*usize\s*=\s*(\d+);/.exec(walRs);
  const frameHdrMatch = /pub const WAL_FRAME_HEADER_LEN:\s*usize\s*=\s*(\d+);/.exec(walRs);
  assert.ok(hdrMatch && frameHdrMatch, "Could not parse WAL header constants from wal.rs");
  const walHdrLen = Number(hdrMatch[1]);
  const frameHdrLen = Number(frameHdrMatch[1]);
  assert.equal(walHdrLen, 32, `Unexpected WAL_HEADER_LEN=${walHdrLen}`);
  assert.equal(frameHdrLen, 24, `Unexpected WAL_FRAME_HEADER_LEN=${frameHdrLen}`);

  const readme = fs.readFileSync(README_PATH, "utf8");
  assert.ok(!/4,120-byte frame headers?/i.test(readme), "README.md must not say '4,120-byte frame headers'");
  assert.ok(readme.includes(`${walHdrLen}-byte WAL header`), `README.md must mention '${walHdrLen}-byte WAL header'`);
  assert.ok(readme.includes(`${frameHdrLen}-byte frame headers`), `README.md must mention '${frameHdrLen}-byte frame headers'`);
  assert.ok(/4,120-byte frames/.test(readme), "README.md must mention '4,120-byte frames'");
});

runTest("T7", "README.md WASI preview1 shim function count parity across TS and Node shims", () => {
  const bridgeKeys = extractWasiKeys(path.join(REPO_ROOT, "web", "src", "wasm_bridge.ts"));
  const headlessKeys = extractWasiKeys(path.join(REPO_ROOT, "tools", "test_wasm_headless.mjs"));
  const benchKeys = extractWasiKeys(path.join(REPO_ROOT, "tools", "bench_wasm.mjs"));

  assert.equal(bridgeKeys.length, 15, `Expected 15 WASI functions in wasm_bridge.ts, found ${bridgeKeys.length}`);
  assert.deepEqual([...headlessKeys].sort(), [...bridgeKeys].sort(), "test_wasm_headless.mjs WASI keys differ from wasm_bridge.ts");
  assert.deepEqual([...benchKeys].sort(), [...bridgeKeys].sort(), "bench_wasm.mjs WASI keys differ from wasm_bridge.ts");

  const readme = fs.readFileSync(README_PATH, "utf8");
  assert.ok(!readme.includes("16-function"), "README.md must not contain stale '16-function' claim");
  assert.ok(
    readme.includes(`${bridgeKeys.length}-function WASI preview1 shim`),
    `README.md must state '${bridgeKeys.length}-function WASI preview1 shim'`
  );
});

runTest("T8", "README.md verification prerequisites, build_wasm.sh CARGO_TARGET_DIR, and Chrome keyring flag", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const verMatch = /## Verification\b([\s\S]*?)(?:\n## |\n*$)/.exec(readme);
  assert.ok(verMatch, "README.md missing '## Verification' section");
  const verSection = verMatch[1];

  for (const token of ["`cc`", "`ar`", "`flock`", "`tar`", "`npm`", "install_toolchain.sh sqlite", "ANATOMIST_SQLITE_DIR"]) {
    assert.ok(verSection.includes(token), `README.md ## Verification missing '${token}'`);
  }

  const buildWasm = fs.readFileSync(path.join(REPO_ROOT, "scripts", "build_wasm.sh"), "utf8");
  assert.ok(
    /RAW_WASM="\$\{CARGO_TARGET_DIR:-\$\{ROOT\}\/target\}\/wasm32-wasip1\/release\/wal_anatomist_wasm\.wasm"/.test(buildWasm),
    "scripts/build_wasm.sh must derive RAW_WASM from ${CARGO_TARGET_DIR:-${ROOT}/target}"
  );

  const cdpHelper = fs.readFileSync(path.join(REPO_ROOT, "tools", "cdp_helper.mjs"), "utf8");
  assert.ok(
    cdpHelper.includes('"--password-store=basic"'),
    'tools/cdp_helper.mjs must launch headless Chrome with "--password-store=basic"'
  );
});

runTest("T9", "Offline verify scripts, air-gap docs, and resilient standalone .wasm size parity (±16 KiB)", () => {
  for (const rel of ["scripts/verify.sh", "scripts/build_wasm.sh", "scripts/install_toolchain.sh"]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(src.includes("--offline"), `${rel} must support --offline flag`);
    assert.ok(src.includes("ANATOMIST_OFFLINE"), `${rel} must honor ANATOMIST_OFFLINE`);
  }
  const installSrc = fs.readFileSync(path.join(REPO_ROOT, "scripts", "install_toolchain.sh"), "utf8");
  const dlIdx = installSrc.indexOf("download_verified()");
  const curlIdx = installSrc.indexOf("curl -fsSL");
  assert.ok(dlIdx >= 0 && curlIdx > dlIdx, "install_toolchain.sh must define download_verified() wrapping curl");
  const dlBlock = installSrc.slice(dlIdx, curlIdx);
  assert.ok(
    dlBlock.includes("ANATOMIST_OFFLINE"),
    "install_toolchain.sh download_verified() must guard curl behind ANATOMIST_OFFLINE check"
  );

  const readme = fs.readFileSync(README_PATH, "utf8");
  assert.ok(
    readme.includes("./scripts/verify.sh --offline"),
    "README.md must document './scripts/verify.sh --offline'"
  );
  assert.ok(
    /security\.sh[\s\S]{0,240}network/i.test(readme),
    "README.md must clarify that ./scripts/security.sh requires network access for advisories while gitleaks works offline"
  );

  const wasmRow = readme.split(/\r?\n/).find((l) => l.includes("dist/wal_anatomist.wasm"));
  assert.ok(wasmRow, "README.md missing standalone .wasm artifact row");
  const m = /\*\*([0-9,]+)\s+B\s+\(([0-9.]+)\s+KiB\)\*\*/.exec(wasmRow);
  assert.ok(m, `Could not parse standalone .wasm bytes from README row: ${wasmRow}`);
  const docWasmBytes = Number(m[1].replace(/,/g, ""));
  assert.ok(docWasmBytes > 0 && docWasmBytes < 1_100_000, `README .wasm bytes (${docWasmBytes}) must be < 1,100,000 B`);

  const metricsPath = path.join(REPO_ROOT, "web", "dist", "bundle-metrics.json");
  if (fs.existsSync(metricsPath)) {
    const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
    const delta = Math.abs(docWasmBytes - metrics.wasmRawBytes);
    assert.ok(
      delta <= 16384,
      `README .wasm bytes (${docWasmBytes}) differs from bundle-metrics.json (${metrics.wasmRawBytes}) by ${delta} B (> 16 KiB tolerance)`
    );
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed.`);
if (failed.length > 0) {
  process.exit(1);
}
