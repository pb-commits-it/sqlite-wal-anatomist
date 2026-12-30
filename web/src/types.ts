export const enum ArenaFile {
  MainDb = 0,
  Wal = 1,
  Shm = 2,
}

export const enum CheckpointMode {
  Passive = 0,
  Full = 1,
  Restart = 2,
  Truncate = 3,
}

export const enum FaultKind {
  BitFlip = 0,
  TornSector = 1,
  TornTruncate = 2,
  SaltMismatch = 3,
  ZeroPage = 4,
}

export interface ByteSpan {
  start: number;
  end: number;
  field: string;
  label: string;
}

export interface DbHeader {
  page_size: number;
  write_version: number;
  read_version: number;
  reserved_space: number;
  change_counter: number;
  db_page_count: number;
  first_freelist_page: number;
  freelist_page_count: number;
  schema_cookie: number;
  schema_format: number;
  text_encoding: number;
  user_version: number;
  application_id: number;
  spans: ByteSpan[];
}

export interface DecodedCell {
  cell_index: number;
  offset: number;
  byte_len: number;
  rowid: number | null;
  left_child_page: number | null;
  payload_size: number | null;
  local_payload_size: number | null;
  overflow_page: number | null;
  preview: string;
}

export interface BTreePageDecoded {
  page_no: number;
  page_size: number;
  header_offset: number;
  kind: "IndexInterior" | "TableInterior" | "IndexLeaf" | "TableLeaf";
  first_freeblock: number;
  cell_count: number;
  cell_content_start: number;
  fragmented_free_bytes: number;
  right_most_child: number | null;
  cells: DecodedCell[];
  warnings: string[];
  spans: ByteSpan[];
}

export interface WalHeader {
  magic: number;
  big_endian_checksum: boolean;
  format_version: number;
  format_valid: boolean;
  page_size: number;
  checkpoint_seq: number;
  salt_1: number;
  salt_2: number;
  stored_checksum: [number, number];
  expected_checksum: [number, number];
  checksum_valid: boolean;
  spans: ByteSpan[];
}

export type FrameStatus =
  | "Valid"
  | "ZeroPage"
  | "SaltMismatch"
  | "ChecksumMismatch"
  | "AfterBreak";

export interface WalFrame {
  index: number;
  file_offset: number;
  page_no: number;
  db_size_on_commit: number;
  is_commit: boolean;
  salt_1: number;
  salt_2: number;
  stored_checksum: [number, number];
  expected_checksum: [number, number];
  status: FrameStatus;
  halt_reason?: string | null;
  spans: ByteSpan[];
}

export interface SectorChecksumPoint {
  sector_index: number;
  byte_start: number;
  byte_end: number;
  running_s0: number;
  running_s1: number;
  matches_baseline: boolean | null;
}

export interface FrameChecksumDiff {
  frame_index: number;
  status: FrameStatus;
  seed_checksum: [number, number];
  header_mid_checksum: [number, number];
  stored_bytes: number[];
  expected_bytes: number[];
  checksum_byte_xor: number[];
  s0_xor: number;
  s1_xor: number;
  differing_bits: number;
  header_salt_bytes: number[];
  frame_salt_bytes: number[];
  salt_byte_xor: number[];
  salt_matches: boolean;
  sector_checkpoints: SectorChecksumPoint[];
  halt_reason: string | null;
}

export interface ByteDiffRun {
  start: number;
  end: number;
  len: number;
  sample_before: number[];
  sample_after: number[];
}

export interface WalByteDiffSummary {
  baseline_len: number;
  current_len: number;
  changed_bytes: number;
  runs: ByteDiffRun[];
  runs_truncated: boolean;
}

export interface WalFileDecoded {
  file_len: number;
  header: WalHeader;
  frames: WalFrame[];
  frames_truncated: boolean;
  trailing_bytes: number;
  first_invalid_frame: number | null;
  last_valid_commit_frame: number | null;
  recovered_db_pages: number | null;
}

export interface WalIndexHeader {
  version: number;
  unused: number;
  i_change: number;
  is_init: number;
  big_endian_checksum: boolean;
  page_size: number;
  mx_frame: number;
  n_page: number;
  frame_checksum: [number, number];
  salt_1: number;
  salt_2: number;
  stored_checksum: [number, number];
  expected_checksum: [number, number];
  checksum_valid: boolean;
}

export interface WalCkptInfo {
  n_backfill: number;
  read_marks: [number, number, number, number, number];
  locks: number[];
  n_backfill_attempted: number;
  not_used_0: number;
}

export interface ShmDecoded {
  file_len: number;
  header_0: WalIndexHeader;
  header_1: WalIndexHeader;
  headers_match: boolean;
  ckpt_info: WalCkptInfo;
  spans: ByteSpan[];
}

export interface ShmLockSnapshot {
  shared_holders: number[];
  excl_holder: number[];
  shared_conn_slots: number[][];
  excl_conn_slot: (number | null)[];
}

export interface ReaderSlotSnapshot {
  conn_slot: number;
  is_open: boolean;
  in_tx: boolean;
  read_mark_slot: number | null;
  read_mark_frame: number | null;
  snapshot_frame: number | null;
  shm_busy_probes: number;
}

export interface ReadMarkSlotDetail {
  slot: number;
  lock_name: string;
  mark_frame: number | null;
  unused: boolean;
  holder_conns: number[];
  excl_conn: number | null;
  blocks_backfill: boolean;
  blocks_truncate: boolean;
  blocks_truncate_indirect: boolean;
}

export interface SnapshotIsolationSummary {
  mx_frame: number;
  n_backfill: number;
  mx_safe_frame: number;
  starved_frames: number;
  starved_frame_bytes: number;
  wal_unreclaimable_bytes: number;
  read_mark_slots: ReadMarkSlotDetail[];
  readers: ReaderSlotSnapshot[];
}

export interface VfsEvent {
  seq: number;
  conn_slot: number;
  file_kind: number;
  rc: number;
  offset: number;
  length: number;
  detail: number;
  op: string;
}

export interface QueryResult {
  columns: string[];
  rows: (string | null)[][];
  truncated?: boolean;
}

export interface CheckpointResult {
  mode: string;
  conn_slot: number;
  rc: number;
  busy: boolean;
  locked: boolean;
  frames_available: boolean;
  log_frames: number;
  checkpointed_frames: number;
  wal_len_before: number;
  wal_len_after: number;
  n_backfill_before: number;
  n_backfill_after: number;
  main_pages_written: number;
  wal_truncated: boolean;
  locks_acquired: string[];
  locks_busy: string[];
}

export type CkptPresetId = "mid-pin" | "tip-pin" | "active-writer" | "idle-clean";

export interface ImportDiagnostics {
  page_size: number;
  main_db_len: number;
  wal_len: number;
  db_write_version: number;
  db_read_version: number;
  wal_mode_header: boolean;
  recovered: boolean;
  quick_check_ok: boolean | null;
  quick_check_message: string | null;
  recovery_error: string | null;
  warnings: string[];
}

export interface EngineSnapshot {
  main_db_len: number;
  wal_len: number;
  shm_len: number;
  conn_in_tx: boolean[];
  db_header: DbHeader | null;
  btree_pages: BTreePageDecoded[];
  wal: WalFileDecoded | null;
  wal_diff: WalByteDiffSummary | null;
  break_frame_diff: FrameChecksumDiff | null;
  shm: ShmDecoded | null;
  shm_locks: ShmLockSnapshot;
  isolation: SnapshotIsolationSummary;
  import_diagnostics: ImportDiagnostics | null;
  vfs_events: VfsEvent[];
  last_query: QueryResult;
  last_checkpoint: CheckpointResult | null;
  last_error: string | null;
  last_extended_rc: number;
}

export interface ByteEditRecord {
  file: ArenaFile;
  offset: number;
  prevVal: number;
  nextVal: number;
}

export type ScenarioId = "torn-frame" | "reader-pin" | "multi-reader" | "stale-salt" | "mid-truncate";
