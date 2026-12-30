import { ArenaFile, CheckpointMode, EngineSnapshot, FaultKind, FrameChecksumDiff } from "./types";

/** Distinct positive return code when Phase 2 swapped the arena but post-swap SQLite recovery failed. */
export const IMPORT_RECOVERY_FAILED = 200;

interface WasmExports {
  memory: WebAssembly.Memory;
  anatomist_alloc(len: number): number;
  anatomist_dealloc(ptr: number, len: number): void;
  anatomist_init(pageSize: number): number;
  anatomist_exec_sql(connSlot: number, ptr: number, len: number): number;
  anatomist_close_conn(connSlot: number): number;
  anatomist_checkpoint(mode: number): number;
  anatomist_checkpoint_on(connSlot: number, mode: number): number;
  anatomist_corrupt_byte(file: number, offset: number, val: number): number;
  anatomist_inject_fault(faultKind: number, frameIndex: number, param1: number, param2: number): number;
  anatomist_frame_diff_json(frameIndex: number): number;
  anatomist_frame_diff_ptr(): number;
  anatomist_frame_diff_len(): number;
  anatomist_truncate_wal(newLen: number): number;
  anatomist_simulate_power_cut(dropTailFrames: number): number;
  anatomist_import_arena(dbPtr: number, dbLen: number, walPtr: number, walLen: number, recoverNow: number): number;
  anatomist_snapshot_json_ptr(): number;
  anatomist_snapshot_json_len(): number;
  anatomist_arena_len(file: number): number;
  anatomist_arena_read(file: number, offset: number, dstPtr: number, len: number): number;
}

export interface WasmBundleMeta {
  rawBytes: number;
  b64JsBytes: number;
  gzipBytes: number;
  brotliBytes: number;
}

declare global {
  interface Window {
    __WAL_WASM_B64__?: string;
    __WAL_WASM_META__?: WasmBundleMeta;
  }
}

export function decodeBase64(b64: string): Uint8Array {
  const fromB64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (typeof fromB64 === "function") {
    return fromB64(b64);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * R6: Chunked base64 encoder safe for 4 MiB buffers (never spreads full array into String.fromCharCode).
 */
export function encodeBase64Chunked(bytes: Uint8Array): string {
  const toB64 = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (typeof toB64 === "function") {
    return toB64.call(bytes);
  }
  const CHUNK = 32768;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + CHUNK));
    let s = "";
    for (let j = 0; j < slice.length; j++) {
      s += String.fromCharCode(slice[j]);
    }
    parts.push(s);
  }
  return btoa(parts.join(""));
}

export class WalEngine {
  private readonly ex: WasmExports;
  private readonly enc = new TextEncoder();
  private readonly dec = new TextDecoder();
  readonly meta: WasmBundleMeta;

  private constructor(ex: WasmExports, meta: WasmBundleMeta) {
    this.ex = ex;
    this.meta = meta;
  }

  static async create(): Promise<WalEngine> {
    const b64 = window.__WAL_WASM_B64__;
    if (!b64) {
      throw new Error("Embedded WASM module (wal-wasm.js) is missing.");
    }
    const wasmBytes = decodeBase64(b64);
    let mem: WebAssembly.Memory;
    const view = () => new DataView(mem.buffer);
    const u8 = () => new Uint8Array(mem.buffer);

    const imports: WebAssembly.Imports = {
      wasi_snapshot_preview1: {
        args_sizes_get: (a: number, b: number) => {
          view().setUint32(a, 0, true);
          view().setUint32(b, 0, true);
          return 0;
        },
        args_get: () => 0,
        environ_sizes_get: (a: number, b: number) => {
          view().setUint32(a, 0, true);
          view().setUint32(b, 0, true);
          return 0;
        },
        environ_get: () => 0,
        clock_time_get: (_id: number, _prec: bigint, outPtr: number) => {
          view().setBigUint64(outPtr, BigInt(Date.now()) * 1_000_000n, true);
          return 0;
        },
        random_get: (ptr: number, len: number) => {
          const slice = u8().subarray(ptr, ptr + len);
          for (let i = 0; i < slice.length; i++) {
            slice[i] = (i * 37 + 19) & 0xff;
          }
          return 0;
        },
        fd_write: (_fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number) => {
          let total = 0;
          const dv = view();
          for (let i = 0; i < iovsLen; i++) {
            total += dv.getUint32(iovsPtr + i * 8 + 4, true);
          }
          dv.setUint32(nwrittenPtr, total, true);
          return 0;
        },
        fd_read: (_fd: number, _iovs: number, _len: number, nreadPtr: number) => {
          view().setUint32(nreadPtr, 0, true);
          return 0;
        },
        fd_close: () => 0,
        fd_seek: (_fd: number, _off: bigint, _wh: number, newOffPtr: number) => {
          view().setBigUint64(newOffPtr, 0n, true);
          return 0;
        },
        fd_fdstat_get: () => 8,
        fd_prestat_get: () => 8,
        fd_prestat_dir_name: () => 8,
        proc_exit: (code: number) => {
          throw new Error(`WASM exited unexpectedly (${code})`);
        },
        sched_yield: () => 0,
      },
    };

    const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
    const ex = instance.exports as unknown as WasmExports;
    mem = ex.memory;
    const meta: WasmBundleMeta = window.__WAL_WASM_META__ ?? {
      rawBytes: wasmBytes.length,
      b64JsBytes: b64.length,
      gzipBytes: 0,
      brotliBytes: 0,
    };
    return new WalEngine(ex, meta);
  }

  private memU8(): Uint8Array {
    return new Uint8Array(this.ex.memory.buffer);
  }

  init(pageSize = 4096): number {
    return this.ex.anatomist_init(pageSize);
  }

  execSql(connSlot: number, sql: string): number {
    const raw = this.enc.encode(sql);
    if (raw.length === 0) return -1;
    if (raw.length > 65536) return -3;
    const ptr = this.ex.anatomist_alloc(raw.length);
    if (ptr === 0) return -1;
    this.memU8().set(raw, ptr);
    const rc = this.ex.anatomist_exec_sql(connSlot, ptr, raw.length);
    this.ex.anatomist_dealloc(ptr, raw.length);
    return rc;
  }

  closeConn(connSlot: number): number {
    return this.ex.anatomist_close_conn(connSlot);
  }

  checkpoint(mode: CheckpointMode): number {
    return this.ex.anatomist_checkpoint(mode);
  }

  checkpointOn(connSlot: number, mode: CheckpointMode): number {
    return this.ex.anatomist_checkpoint_on(connSlot, mode);
  }

  corruptByte(file: ArenaFile, offset: number, val: number): number {
    return this.ex.anatomist_corrupt_byte(file, offset, val & 0xff);
  }

  injectFault(kind: FaultKind, frameIndex: number, param1: number, param2: number): number {
    return this.ex.anatomist_inject_fault(kind, frameIndex >>> 0, param1 >>> 0, param2 >>> 0);
  }

  frameDiff(frameIndex: number): FrameChecksumDiff | null {
    if (frameIndex < 1) return null;
    const rc = this.ex.anatomist_frame_diff_json(frameIndex >>> 0);
    if (rc !== 0) return null;
    const ptr = this.ex.anatomist_frame_diff_ptr();
    const len = this.ex.anatomist_frame_diff_len();
    if (ptr === 0 || len === 0) return null;
    const raw = this.memU8().subarray(ptr, ptr + len);
    return JSON.parse(this.dec.decode(raw)) as FrameChecksumDiff;
  }

  truncateWal(newLen: number): number {
    return this.ex.anatomist_truncate_wal(newLen);
  }

  simulatePowerCut(dropTailFrames = 0): number {
    return this.ex.anatomist_simulate_power_cut(dropTailFrames);
  }

  exportArena(file: ArenaFile): Uint8Array {
    const len = this.arenaLen(file);
    if (len === 0) return new Uint8Array(0);
    return this.readArenaSlice(file, 0, len);
  }

  importArena(dbBytes: Uint8Array, walBytes: Uint8Array, recoverNow: boolean): number {
    if (dbBytes.length < 100 || dbBytes.length > 4 * 1024 * 1024) return -1;
    if (walBytes.length > 4 * 1024 * 1024) return -1;
    const dbPtr = this.ex.anatomist_alloc(dbBytes.length);
    if (dbPtr === 0) return -1;
    let walPtr = 0;
    try {
      this.memU8().set(dbBytes, dbPtr);
      if (walBytes.length > 0) {
        walPtr = this.ex.anatomist_alloc(walBytes.length);
        if (walPtr === 0) return -1;
        this.memU8().set(walBytes, walPtr);
      }
      return this.ex.anatomist_import_arena(
        dbPtr,
        dbBytes.length,
        walPtr,
        walBytes.length,
        recoverNow ? 1 : 0
      );
    } finally {
      if (walPtr !== 0) this.ex.anatomist_dealloc(walPtr, walBytes.length);
      this.ex.anatomist_dealloc(dbPtr, dbBytes.length);
    }
  }

  arenaLen(file: ArenaFile): number {
    return this.ex.anatomist_arena_len(file) >>> 0;
  }

  readArenaSlice(file: ArenaFile, offset: number, len: number): Uint8Array {
    const total = this.arenaLen(file);
    if (offset >= total || len <= 0) return new Uint8Array(0);
    const clamped = Math.min(len, total - offset);
    const ptr = this.ex.anatomist_alloc(clamped);
    if (ptr === 0) return new Uint8Array(0);
    const rc = this.ex.anatomist_arena_read(file, offset, ptr, clamped);
    const copy = rc === 0 ? this.memU8().slice(ptr, ptr + clamped) : new Uint8Array(0);
    this.ex.anatomist_dealloc(ptr, clamped);
    return copy;
  }

  snapshot(): EngineSnapshot {
    const ptr = this.ex.anatomist_snapshot_json_ptr();
    const len = this.ex.anatomist_snapshot_json_len();
    if (ptr === 0 || len === 0) {
      throw new Error("Empty engine snapshot.");
    }
    const raw = this.memU8().subarray(ptr, ptr + len);
    return JSON.parse(this.dec.decode(raw)) as EngineSnapshot;
  }
}
