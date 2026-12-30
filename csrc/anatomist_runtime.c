#include "anatomist_vfs.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

sqlite3 *g_conns[ANATOMIST_MAX_CONNS];
int      g_internal_setup = 0;
static char g_last_error[512];

void anatomist_set_error(const char *msg) {
  if (!msg) { g_last_error[0] = '\0'; return; }
  strncpy(g_last_error, msg, sizeof(g_last_error) - 1);
  g_last_error[sizeof(g_last_error) - 1] = '\0';
}

int anatomist_open_conn(uint8_t slot) {
  if (slot >= ANATOMIST_MAX_CONNS) return SQLITE_RANGE;
  if (g_conns[slot]) return SQLITE_OK;
  g_arena.active_conn_slot = slot;
  sqlite3 *db = NULL;
  int rc = sqlite3_open_v2(
    "anatomist.db", &db,
    SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, "anatomist"
  );
  if (rc != SQLITE_OK) {
    g_arena.last_extended_rc = db ? sqlite3_extended_errcode(db) : rc;
    anatomist_set_error(db ? sqlite3_errmsg(db) : "sqlite3_open_v2 failed");
    if (db) sqlite3_close_v2(db);
    return rc;
  }
  sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, (void *)0);
  sqlite3_db_config(db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, (void *)0);
  sqlite3_db_config(db, SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, (void *)0);
  sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, (int)ANATOMIST_SQL_MAX_LEN);
  sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 262144);
  sqlite3_limit(db, SQLITE_LIMIT_COMPOUND_SELECT, 16);
  sqlite3_limit(db, SQLITE_LIMIT_EXPR_DEPTH, 64);
  sqlite3_limit(db, SQLITE_LIMIT_ATTACHED, 0);

  g_internal_setup = 1;
  char *errmsg = NULL;
  rc = sqlite3_exec(
    db,
    "PRAGMA wal_autocheckpoint = 0; PRAGMA synchronous = FULL; PRAGMA cell_size_check = ON;",
    NULL, NULL, &errmsg
  );
  g_internal_setup = 0;
  if (rc != SQLITE_OK) {
    g_arena.last_extended_rc = sqlite3_extended_errcode(db);
    anatomist_set_error(errmsg ? errmsg : sqlite3_errmsg(db));
    sqlite3_free(errmsg);
    sqlite3_close_v2(db);
    return rc;
  }
  rc = sqlite3_set_authorizer(db, anatomist_authorizer, NULL);
  if (rc != SQLITE_OK) {
    g_arena.last_extended_rc = sqlite3_extended_errcode(db);
    anatomist_set_error(sqlite3_errmsg(db));
    sqlite3_close_v2(db);
    return rc;
  }
  g_conns[slot] = db;
  return SQLITE_OK;
}

static void close_all_conns(void) {
  for (int i = 0; i < ANATOMIST_MAX_CONNS; i++) {
    if (g_conns[i]) {
      g_arena.active_conn_slot = (uint8_t)i;
      sqlite3_stmt *stmt = NULL;
      while ((stmt = sqlite3_next_stmt(g_conns[i], NULL)) != NULL) {
        sqlite3_finalize(stmt);
      }
      sqlite3_close_v2(g_conns[i]);
      g_conns[i] = NULL;
    }
  }
}

static int g_sqlite_configured = 0;

static int ensure_sqlite_initialized(void) {
  if (!g_sqlite_configured) {
    int cfg_rc = sqlite3_config(SQLITE_CONFIG_MEMSTATUS, 1);
    if (cfg_rc != SQLITE_OK && cfg_rc != SQLITE_MISUSE) {
      anatomist_set_error("sqlite3_config(MEMSTATUS) failed");
      return cfg_rc;
    }
    g_sqlite_configured = 1;
  }
  int rc = sqlite3_initialize();
  if (rc != SQLITE_OK) {
    anatomist_set_error("sqlite3_initialize failed");
    return rc;
  }
  sqlite3_soft_heap_limit64(16LL * 1024LL * 1024LL);
  sqlite3_hard_heap_limit64(32LL * 1024LL * 1024LL);
  rc = anatomist_register_vfs();
  if (rc != SQLITE_OK) {
    anatomist_set_error("vfs registration failed");
    return rc;
  }
  return SQLITE_OK;
}

static int qc_progress_cb(void *ctx) {
  uint32_t *steps = (uint32_t *)ctx;
  *steps += 1000u;
  return (*steps > ANATOMIST_PROGRESS_LIMIT) ? 1 : 0;
}

static int qc_exec_cb(void *ctx, int ncols, char **vals, char **names) {
  (void)ctx;
  (void)names;
  if (ncols > 0 && vals && vals[0]) {
    strncpy(g_arena.quick_check_msg, vals[0], sizeof(g_arena.quick_check_msg) - 1u);
    g_arena.quick_check_msg[sizeof(g_arena.quick_check_msg) - 1u] = '\0';
    g_arena.quick_check_ok = (strcmp(vals[0], "ok") == 0) ? 1 : 0;
  }
  return 0;
}

static void record_import_recovery_error(const char *msg) {
  const char *text = (msg && msg[0] != '\0') ? msg : "SQLite recovery failed on imported arena";
  strncpy(g_arena.last_import_recovery_error, text, sizeof(g_arena.last_import_recovery_error) - 1u);
  g_arena.last_import_recovery_error[sizeof(g_arena.last_import_recovery_error) - 1u] = '\0';
  anatomist_set_error(g_arena.last_import_recovery_error);
}

static void run_quick_check_on_conn0(void) {
  g_arena.quick_check_ran = 1;
  g_arena.quick_check_ok = 0;
  g_arena.quick_check_msg[0] = '\0';
  if (!g_conns[0]) {
    return;
  }
  g_arena.active_conn_slot = 0;
  uint32_t steps = 0u;
  sqlite3_progress_handler(g_conns[0], 1000, qc_progress_cb, &steps);
  char *errmsg = NULL;
  int rc = sqlite3_exec(g_conns[0], "PRAGMA quick_check(1);", qc_exec_cb, NULL, &errmsg);
  sqlite3_progress_handler(g_conns[0], 0, NULL, NULL);
  if (rc != SQLITE_OK) {
    g_arena.quick_check_ok = 0;
    const char *m = errmsg ? errmsg : sqlite3_errmsg(g_conns[0]);
    if (m) {
      strncpy(g_arena.quick_check_msg, m, sizeof(g_arena.quick_check_msg) - 1u);
      g_arena.quick_check_msg[sizeof(g_arena.quick_check_msg) - 1u] = '\0';
    }
  }
  sqlite3_free(errmsg);
}

int anatomist_c_init(uint32_t page_size) {
  if (page_size < 512u || page_size > 65536u || (page_size & (page_size - 1u)) != 0u) {
    anatomist_set_error("invalid page size");
    return SQLITE_MISUSE;
  }
  int rc = ensure_sqlite_initialized();
  if (rc != SQLITE_OK) return rc;

  g_arena.in_power_cut = 1;
  close_all_conns();
  g_arena.in_power_cut = 0;

  anatomist_arena_reset(page_size);
  anatomist_query_reset();
  anatomist_set_error(NULL);

  rc = anatomist_open_conn(0);
  if (rc != SQLITE_OK) return rc;

  char pragma[160];
  snprintf(pragma, sizeof(pragma),
           "PRAGMA page_size = %u; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA synchronous = FULL;",
           page_size);
  g_internal_setup = 1;
  char *errmsg = NULL;
  rc = sqlite3_exec(g_conns[0], pragma, NULL, NULL, &errmsg);
  g_internal_setup = 0;
  if (rc != SQLITE_OK) {
    anatomist_set_error(errmsg ? errmsg : sqlite3_errmsg(g_conns[0]));
    sqlite3_free(errmsg);
    return rc;
  }
  return SQLITE_OK;
}

int anatomist_c_close_conn(uint8_t conn_slot) {
  if (conn_slot >= ANATOMIST_MAX_CONNS) {
    anatomist_set_error("invalid connection slot");
    return SQLITE_RANGE;
  }
  if (!g_conns[conn_slot]) {
    return SQLITE_OK;
  }
  g_arena.active_conn_slot = conn_slot;
  sqlite3_stmt *stmt = NULL;
  while ((stmt = sqlite3_next_stmt(g_conns[conn_slot], NULL)) != NULL) {
    sqlite3_finalize(stmt);
  }
  int rc = sqlite3_close_v2(g_conns[conn_slot]);
  g_conns[conn_slot] = NULL;
  g_arena.conn_has_snapshot[conn_slot] = 0;
  g_arena.conn_snapshot_is_read0[conn_slot] = 0;
  g_arena.conn_snapshot_frame[conn_slot] = 0;
  g_arena.conn_snapshot_salt1[conn_slot] = 0;
  g_arena.conn_snapshot_salt2[conn_slot] = 0;
  if (rc != SQLITE_OK) {
    anatomist_set_error("sqlite3_close_v2 failed");
  }
  return rc;
}

int anatomist_c_checkpoint_on(uint8_t conn_slot, uint8_t mode, int *out_log, int *out_ckpt) {
  if (conn_slot >= ANATOMIST_MAX_CONNS) {
    anatomist_set_error("invalid checkpoint connection slot");
    return SQLITE_RANGE;
  }
  int sq_mode;
  switch (mode) {
    case 0: sq_mode = SQLITE_CHECKPOINT_PASSIVE; break;
    case 1: sq_mode = SQLITE_CHECKPOINT_FULL; break;
    case 2: sq_mode = SQLITE_CHECKPOINT_RESTART; break;
    case 3: sq_mode = SQLITE_CHECKPOINT_TRUNCATE; break;
    default: anatomist_set_error("invalid checkpoint mode"); return SQLITE_MISUSE;
  }
  int rc = anatomist_open_conn(conn_slot);
  if (rc != SQLITE_OK) return rc;
  g_arena.active_conn_slot = conn_slot;
  memset(&g_arena.last_ckpt_stats, 0, sizeof(g_arena.last_ckpt_stats));
  g_arena.ckpt_active = 1;
  int pn_log = -1, pn_ckpt = -1;
  rc = sqlite3_wal_checkpoint_v2(g_conns[conn_slot], "main", sq_mode, &pn_log, &pn_ckpt);
  g_arena.ckpt_active = 0;
  if (out_log) *out_log = pn_log;
  if (out_ckpt) *out_ckpt = pn_ckpt;
  g_arena.last_extended_rc = (rc == SQLITE_OK) ? SQLITE_OK : sqlite3_extended_errcode(g_conns[conn_slot]);
  if (rc != SQLITE_OK) anatomist_set_error(sqlite3_errmsg(g_conns[conn_slot]));
  else anatomist_set_error(NULL);
  return rc;
}

int anatomist_c_checkpoint(uint8_t mode, int *out_log, int *out_ckpt) {
  return anatomist_c_checkpoint_on(0u, mode, out_log, out_ckpt);
}

void anatomist_c_last_ckpt_stats(AnatomistCkptStats *out) {
  if (!out) return;
  *out = g_arena.last_ckpt_stats;
}

int anatomist_c_corrupt_byte(uint8_t file_kind, uint32_t offset, uint8_t val) {
  if (file_kind == ANATOMIST_FILE_MAIN) {
    if (offset >= g_arena.main_db.work_len) { anatomist_set_error("main db offset out of bounds"); return SQLITE_RANGE; }
    g_arena.main_db.work_data[offset] = val;
    if (offset < g_arena.main_db.sync_len) g_arena.main_db.sync_data[offset] = val;
  } else if (file_kind == ANATOMIST_FILE_WAL) {
    if (offset >= g_arena.wal.work_len) { anatomist_set_error("wal offset out of bounds"); return SQLITE_RANGE; }
    g_arena.wal.work_data[offset] = val;
    if (offset < g_arena.wal.sync_len) g_arena.wal.sync_data[offset] = val;
  } else if (file_kind == ANATOMIST_FILE_SHM) {
    if (!g_arena.shm_exists || g_arena.shm_region_size == 0 || offset >= g_arena.shm_len) {
      anatomist_set_error("shm offset out of bounds");
      return SQLITE_RANGE;
    }
    size_t r = offset / g_arena.shm_region_size;
    size_t off = offset % g_arena.shm_region_size;
    if (r >= ANATOMIST_MAX_SHM_REGIONS || !g_arena.shm_regions[r]) return SQLITE_RANGE;
    g_arena.shm_regions[r][off] = val;
  } else {
    anatomist_set_error("invalid arena file");
    return SQLITE_MISUSE;
  }
  anatomist_log_event(file_kind, "corrupt_byte", offset, 1, val, SQLITE_OK);
  return SQLITE_OK;
}

static void wal_write_byte_mirrored(size_t off, uint8_t val) {
  g_arena.wal.work_data[off] = val;
  if (g_arena.wal.sync_data != NULL && off < g_arena.wal.sync_len) {
    g_arena.wal.sync_data[off] = val;
  }
}

int anatomist_c_inject_fault(uint8_t fault_kind, uint32_t frame_index_1based,
                             uint32_t param1, uint32_t param2) {
  /* R7 validation contract: validate WAL header, 64-bit/division frame bounds,
   * strict per-fault parameter ranges, and non-zero mutation before touching g_arena. */
  if (g_arena.wal.work_data == NULL || g_arena.wal.work_len < 32u) {
    anatomist_set_error("WAL header missing (< 32 B)");
    return SQLITE_RANGE;
  }
  uint32_t magic = anatomist_read_u32_be(g_arena.wal.work_data);
  if (magic != 0x377f0682u && magic != 0x377f0683u) {
    anatomist_set_error("invalid WAL magic");
    return SQLITE_MISUSE;
  }
  uint32_t wal_pg = anatomist_read_u32_be(g_arena.wal.work_data + 8);
  if (wal_pg < 512u || wal_pg > 65536u || (wal_pg & (wal_pg - 1u)) != 0u) {
    anatomist_set_error("invalid WAL page_size");
    return SQLITE_MISUSE;
  }

  uint64_t stride = 24ULL + (uint64_t)wal_pg;
  uint64_t work_len64 = (uint64_t)g_arena.wal.work_len;
  uint64_t total_frames = (work_len64 - 32ULL) / stride;
  if (frame_index_1based < 1u || (uint64_t)frame_index_1based > total_frames) {
    anatomist_set_error("frame index out of bounds");
    return SQLITE_RANGE;
  }
  uint64_t frame_off = 32ULL + ((uint64_t)(frame_index_1based - 1u) * stride);
  if (frame_off + stride > work_len64) {
    anatomist_set_error("frame range exceeds WAL length");
    return SQLITE_RANGE;
  }

  uint32_t mutated_bytes = 0u;
  if (fault_kind == ANATOMIST_FAULT_BIT_FLIP) {
    if ((uint64_t)param1 >= stride || param2 < 1u || param2 > 0xFFu) {
      anatomist_set_error("invalid BIT_FLIP parameters");
      return SQLITE_MISUSE;
    }
    size_t off = (size_t)(frame_off + (uint64_t)param1);
    uint8_t next = (uint8_t)(g_arena.wal.work_data[off] ^ (uint8_t)param2);
    wal_write_byte_mirrored(off, next);
    mutated_bytes = 1u;
  } else if (fault_kind == ANATOMIST_FAULT_TORN_SECTOR) {
    if (param1 >= wal_pg || param2 > 0xFFu) {
      anatomist_set_error("invalid TORN_SECTOR parameters");
      return SQLITE_MISUSE;
    }
    uint8_t fill = (uint8_t)param2;
    size_t start = (size_t)(frame_off + 24ULL + (uint64_t)param1);
    size_t end = (size_t)(frame_off + stride);
    for (size_t off = start; off < end; off++) {
      if (g_arena.wal.work_data[off] != fill) {
        mutated_bytes++;
      }
    }
    if (mutated_bytes == 0u) {
      anatomist_set_error("fault injection produced 0 changed bytes (no-op)");
      return SQLITE_RANGE;
    }
    for (size_t off = start; off < end; off++) {
      wal_write_byte_mirrored(off, fill);
    }
  } else if (fault_kind == ANATOMIST_FAULT_TORN_TRUNCATE) {
    if (param1 >= wal_pg || param2 != 0u) {
      anatomist_set_error("invalid TORN_TRUNCATE parameters");
      return SQLITE_MISUSE;
    }
    uint64_t new_len = frame_off + 24ULL + (uint64_t)param1;
    if (new_len >= work_len64) {
      anatomist_set_error("TORN_TRUNCATE length is not shorter than WAL");
      return SQLITE_RANGE;
    }
    mutated_bytes = (uint32_t)(work_len64 - new_len);
    int trc = anatomist_buf_truncate(&g_arena.wal, new_len);
    if (trc != SQLITE_OK) {
      anatomist_set_error("WAL truncate failed during fault injection");
      return trc;
    }
    if (g_arena.wal.sync_len > (size_t)new_len) {
      g_arena.wal.sync_len = (size_t)new_len;
    }
  } else if (fault_kind == ANATOMIST_FAULT_SALT_MISMATCH) {
    if ((param1 | param2) == 0u) {
      anatomist_set_error("SALT_MISMATCH requires non-zero XOR mask");
      return SQLITE_MISUSE;
    }
    size_t s1_off = (size_t)(frame_off + 8ULL);
    size_t s2_off = (size_t)(frame_off + 12ULL);
    uint32_t s1 = anatomist_read_u32_be(g_arena.wal.work_data + s1_off) ^ param1;
    uint32_t s2 = anatomist_read_u32_be(g_arena.wal.work_data + s2_off) ^ param2;
    uint8_t next_salts[8] = {
      (uint8_t)(s1 >> 24), (uint8_t)(s1 >> 16), (uint8_t)(s1 >> 8), (uint8_t)s1,
      (uint8_t)(s2 >> 24), (uint8_t)(s2 >> 16), (uint8_t)(s2 >> 8), (uint8_t)s2
    };
    for (size_t i = 0; i < 8u; i++) {
      if (g_arena.wal.work_data[s1_off + i] != next_salts[i]) {
        mutated_bytes++;
      }
      wal_write_byte_mirrored(s1_off + i, next_salts[i]);
    }
  } else if (fault_kind == ANATOMIST_FAULT_ZERO_PAGE) {
    if (param1 != 0u || param2 != 0u) {
      anatomist_set_error("ZERO_PAGE requires param1=0 and param2=0");
      return SQLITE_MISUSE;
    }
    size_t pg_off = (size_t)frame_off;
    for (size_t i = 0; i < 4u; i++) {
      if (g_arena.wal.work_data[pg_off + i] != 0u) {
        mutated_bytes++;
      }
    }
    if (mutated_bytes == 0u) {
      anatomist_set_error("fault injection produced 0 changed bytes (no-op)");
      return SQLITE_RANGE;
    }
    for (size_t i = 0; i < 4u; i++) {
      wal_write_byte_mirrored(pg_off + i, 0u);
    }
  } else {
    anatomist_set_error("invalid fault kind");
    return SQLITE_MISUSE;
  }

  uint32_t detail = ((uint32_t)fault_kind << 16) | (frame_index_1based & 0xffffu);
  anatomist_log_event(ANATOMIST_FILE_WAL, "inject_fault", (uint32_t)frame_off, mutated_bytes, detail, SQLITE_OK);
  return SQLITE_OK;
}

int anatomist_c_truncate_wal(uint32_t new_len) {
  if (new_len > ANATOMIST_MAX_WAL_BYTES) {
    anatomist_set_error("truncate size exceeds arena limit");
    return SQLITE_RANGE;
  }
  int rc = anatomist_buf_truncate(&g_arena.wal, new_len);
  if (rc == SQLITE_OK && g_arena.wal.sync_len > new_len) g_arena.wal.sync_len = new_len;
  anatomist_log_event(ANATOMIST_FILE_WAL, "truncate_wal", 0, new_len, 0, rc);
  return rc;
}

/* Simulates abrupt power loss: rolls main/WAL back strictly to xSync-ed bytes,
 * optionally drops `drop_tail_frames` trailing frames (modeling a lying fsync /
 * lost write cache), wipes volatile -shm, and triggers real walIndexRecover(). */
int anatomist_c_power_cut(uint32_t drop_tail_frames) {
  size_t saved_main_len = g_arena.main_db.sync_len;
  size_t saved_wal_len  = g_arena.wal.sync_len;
  uint8_t *saved_main = NULL;
  uint8_t *saved_wal  = NULL;

  if (saved_main_len > 0) {
    saved_main = (uint8_t *)malloc(saved_main_len);
    if (!saved_main) { anatomist_set_error("out of memory"); return SQLITE_NOMEM; }
    memcpy(saved_main, g_arena.main_db.sync_data, saved_main_len);
  }
  if (saved_wal_len > 0) {
    uint32_t wal_pg = g_arena.page_size;
    if (saved_wal_len >= 12u) {
      const uint8_t *w = g_arena.wal.sync_data;
      uint32_t hdr_pg = ((uint32_t)w[8] << 24) | ((uint32_t)w[9] << 16) | ((uint32_t)w[10] << 8) | (uint32_t)w[11];
      if (hdr_pg >= 512u && hdr_pg <= 65536u && (hdr_pg & (hdr_pg - 1u)) == 0u) wal_pg = hdr_pg;
    }
    uint64_t stride = 24u + (uint64_t)wal_pg;
    uint64_t drop_bytes = (uint64_t)drop_tail_frames * stride;
    if (saved_wal_len > 32u && drop_bytes > 0) {
      if (drop_bytes >= (uint64_t)(saved_wal_len - 32u)) saved_wal_len = 32u;
      else saved_wal_len -= (size_t)drop_bytes;
    }
    saved_wal = (uint8_t *)malloc(saved_wal_len);
    if (!saved_wal) { free(saved_main); anatomist_set_error("out of memory"); return SQLITE_NOMEM; }
    memcpy(saved_wal, g_arena.wal.sync_data, saved_wal_len);
  }

  g_arena.in_power_cut = 1;
  close_all_conns();
  g_arena.in_power_cut = 0;

  anatomist_arena_wipe_shm();
  for (int i = 0; i < ANATOMIST_MAX_HANDLES; i++) {
    g_arena.handle_used[i] = 0;
    g_arena.handle_conn_slot[i] = -1;
    g_arena.handle_lock_level[i] = SQLITE_LOCK_NONE;
  }
  for (int i = 0; i < ANATOMIST_MAX_CONNS; i++) {
    g_arena.conn_shm_busy_probes[i] = 0;
  }
  g_arena.last_extended_rc = SQLITE_OK;

  int rc = anatomist_buf_truncate(&g_arena.main_db, 0);
  if (rc == SQLITE_OK) g_arena.main_db.sync_len = 0;
  if (rc == SQLITE_OK && saved_main && saved_main_len > 0) {
    rc = anatomist_buf_write(&g_arena.main_db, 0, saved_main, saved_main_len);
    if (rc == SQLITE_OK) rc = anatomist_buf_sync(&g_arena.main_db);
  }
  if (rc == SQLITE_OK) rc = anatomist_buf_truncate(&g_arena.wal, 0);
  if (rc == SQLITE_OK) g_arena.wal.sync_len = 0;
  if (rc == SQLITE_OK && saved_wal && saved_wal_len > 0) {
    rc = anatomist_buf_write(&g_arena.wal, 0, saved_wal, saved_wal_len);
    if (rc == SQLITE_OK) rc = anatomist_buf_sync(&g_arena.wal);
  }
  free(saved_main);
  free(saved_wal);
  if (rc != SQLITE_OK) {
    anatomist_set_error("arena restore failed during power cut");
    return rc;
  }

  anatomist_log_event(ANATOMIST_FILE_WAL, "power_cut", 0, (uint32_t)saved_wal_len, drop_tail_frames, SQLITE_OK);
  rc = anatomist_open_conn(0);
  if (rc != SQLITE_OK) {
    if (g_arena.last_import_active) {
      g_arena.last_import_recovered = 0u;
      record_import_recovery_error(g_last_error);
    }
    return rc;
  }
  rc = anatomist_c_exec_sql(0, "SELECT count(*) FROM sqlite_master;", 35u);
  if (rc == SQLITE_OK) {
    /* F5: Run bounded PRAGMA quick_check(1) after power-cut recovery as well. */
    run_quick_check_on_conn0();
    if (g_arena.last_import_active) {
      if (g_arena.quick_check_ran && !g_arena.quick_check_ok) {
        g_arena.last_import_recovered = 0u;
        record_import_recovery_error(
          g_arena.quick_check_msg[0] != '\0' ? g_arena.quick_check_msg : "PRAGMA quick_check(1) failed"
        );
      } else {
        g_arena.last_import_recovered = 1u;
        g_arena.last_import_recovery_error[0] = '\0';
      }
    }
  } else if (g_arena.last_import_active) {
    g_arena.last_import_recovered = 0u;
    record_import_recovery_error(g_last_error);
  }
  return rc;
}

/* R5: True atomic two-phase local fixture loader.
 * Phase 1 validates every invariant and pre-allocates work+sync buffers BEFORE closing
 * existing connections or mutating g_arena, so any error leaves the prior arena intact. */
int anatomist_c_load_arena(const uint8_t *db_data, uint32_t db_len,
                           const uint8_t *wal_data, uint32_t wal_len,
                           uint8_t recover_now) {
  if (!db_data || db_len < 100u) {
    anatomist_set_error("main.db must be at least 100 bytes");
    return SQLITE_MISUSE;
  }
  if (db_len > ANATOMIST_MAX_MAIN_BYTES) {
    anatomist_set_error("main.db exceeds 4 MiB arena limit");
    return SQLITE_FULL;
  }
  if (wal_len > ANATOMIST_MAX_WAL_BYTES) {
    anatomist_set_error("-wal exceeds 4 MiB arena limit");
    return SQLITE_FULL;
  }
  if (wal_len > 0u && !wal_data) {
    anatomist_set_error("null -wal pointer with non-zero length");
    return SQLITE_MISUSE;
  }
  if (memcmp(db_data, "SQLite format 3\0", 16) != 0) {
    anatomist_set_error("invalid SQLite 3 database header magic");
    return SQLITE_NOTADB;
  }
  uint32_t raw_pg = ((uint32_t)db_data[16] << 8) | (uint32_t)db_data[17];
  uint32_t pg = (raw_pg == 1u) ? 65536u : raw_pg;
  if (pg < 512u || pg > 65536u || (pg & (pg - 1u)) != 0u) {
    anatomist_set_error("invalid main.db page_size in header");
    return SQLITE_CORRUPT;
  }
  if (db_len < pg || (db_len % pg) != 0u) {
    anatomist_set_error("main.db byte length is not a multiple of page_size");
    return SQLITE_CORRUPT;
  }
  if (wal_len >= 12u) {
    uint32_t wal_magic = anatomist_read_u32_be(wal_data);
    if (wal_magic == 0x377f0682u || wal_magic == 0x377f0683u) {
      uint32_t wal_pg = anatomist_read_u32_be(wal_data + 8);
      if (wal_pg != pg && recover_now != 0u) {
        anatomist_set_error("WAL page_size does not match main.db page_size");
        return SQLITE_MISUSE;
      }
    }
  }

  int init_rc = ensure_sqlite_initialized();
  if (init_rc != SQLITE_OK) {
    return init_rc;
  }

  uint8_t *new_db_work = (uint8_t *)malloc(db_len);
  uint8_t *new_db_sync = (uint8_t *)malloc(db_len);
  uint8_t *new_wal_work = (wal_len > 0u) ? (uint8_t *)malloc(wal_len) : NULL;
  uint8_t *new_wal_sync = (wal_len > 0u) ? (uint8_t *)malloc(wal_len) : NULL;
  if (!new_db_work || !new_db_sync || (wal_len > 0u && (!new_wal_work || !new_wal_sync))) {
    free(new_db_work);
    free(new_db_sync);
    free(new_wal_work);
    free(new_wal_sync);
    anatomist_set_error("out of memory staging imported arena");
    return SQLITE_NOMEM;
  }
  memcpy(new_db_work, db_data, db_len);
  memcpy(new_db_sync, db_data, db_len);
  if (wal_len > 0u) {
    memcpy(new_wal_work, wal_data, wal_len);
    memcpy(new_wal_sync, wal_data, wal_len);
  }

  /* Phase 2: Infallible commit swap (zero fallible allocations). */
  g_arena.in_power_cut = 1;
  close_all_conns();
  g_arena.in_power_cut = 0;

  anatomist_arena_reset(pg);
  anatomist_query_reset();
  anatomist_set_error(NULL);

  g_arena.main_db.work_data = new_db_work;
  g_arena.main_db.work_len = db_len;
  g_arena.main_db.work_cap = db_len;
  g_arena.main_db.sync_data = new_db_sync;
  g_arena.main_db.sync_len = db_len;
  g_arena.main_db.sync_cap = db_len;
  g_arena.main_db.max_bytes = ANATOMIST_MAX_MAIN_BYTES;

  if (wal_len > 0u) {
    g_arena.wal.work_data = new_wal_work;
    g_arena.wal.work_len = wal_len;
    g_arena.wal.work_cap = wal_len;
    g_arena.wal.sync_data = new_wal_sync;
    g_arena.wal.sync_len = wal_len;
    g_arena.wal.sync_cap = wal_len;
    g_arena.wal.max_bytes = ANATOMIST_MAX_WAL_BYTES;
  }

  g_arena.last_import_active = 1u;
  g_arena.last_import_recovered = 0u;
  g_arena.last_import_recovery_error[0] = '\0';
  anatomist_log_event(ANATOMIST_FILE_MAIN, "import_arena", db_len, wal_len, (uint32_t)recover_now, SQLITE_OK);

  if (recover_now != 0u) {
    int rc = anatomist_open_conn(0);
    if (rc != SQLITE_OK) {
      record_import_recovery_error(g_last_error);
      anatomist_log_event(ANATOMIST_FILE_MAIN, "import_recover", 0u, 0u, 1u, rc);
      return ANATOMIST_IMPORT_RECOVERY_FAILED;
    }
    run_quick_check_on_conn0();
    rc = anatomist_c_exec_sql(0, "SELECT name, type FROM sqlite_master ORDER BY name;", 51u);
    if (rc != SQLITE_OK) {
      record_import_recovery_error(g_last_error);
      anatomist_log_event(ANATOMIST_FILE_MAIN, "import_recover", 0u, 0u, 2u, rc);
      return ANATOMIST_IMPORT_RECOVERY_FAILED;
    }
    if (g_arena.quick_check_ran && !g_arena.quick_check_ok) {
      g_arena.last_extended_rc = SQLITE_CORRUPT;
      record_import_recovery_error(
        g_arena.quick_check_msg[0] != '\0' ? g_arena.quick_check_msg : "PRAGMA quick_check(1) failed"
      );
      anatomist_log_event(ANATOMIST_FILE_MAIN, "import_recover", 0u, 0u, 3u, SQLITE_CORRUPT);
      return ANATOMIST_IMPORT_RECOVERY_FAILED;
    }
    g_arena.last_import_recovered = 1u;
  }
  return SQLITE_OK;
}

int anatomist_c_quick_check_status(int *out_ok, const char **out_msg, size_t *out_len) {
  if (!g_arena.quick_check_ran) {
    if (out_ok) *out_ok = 0;
    if (out_msg) *out_msg = NULL;
    if (out_len) *out_len = 0u;
    return 0;
  }
  if (out_ok) *out_ok = g_arena.quick_check_ok;
  if (out_msg) *out_msg = g_arena.quick_check_msg;
  if (out_len) *out_len = strlen(g_arena.quick_check_msg);
  return 1;
}

void anatomist_c_import_flags(uint8_t *out_active, uint8_t *out_recovered) {
  if (out_active) *out_active = g_arena.last_import_active;
  if (out_recovered) *out_recovered = g_arena.last_import_recovered;
}

const char *anatomist_c_import_recovery_error(size_t *out_len) {
  if (out_len) *out_len = strlen(g_arena.last_import_recovery_error);
  return g_arena.last_import_recovery_error;
}

uint32_t anatomist_c_arena_len(uint8_t file_kind) {
  if (file_kind == ANATOMIST_FILE_MAIN) return (uint32_t)g_arena.main_db.work_len;
  if (file_kind == ANATOMIST_FILE_WAL)  return (uint32_t)g_arena.wal.work_len;
  if (file_kind == ANATOMIST_FILE_SHM)  return g_arena.shm_exists ? (uint32_t)g_arena.shm_len : 0u;
  return 0u;
}

int anatomist_c_arena_read(uint8_t file_kind, uint32_t offset, uint8_t *dst, uint32_t len) {
  if (!dst && len > 0) return SQLITE_MISUSE;
  if (len == 0) return SQLITE_OK;
  uint32_t total = anatomist_c_arena_len(file_kind);
  if ((uint64_t)offset + (uint64_t)len > (uint64_t)total) return SQLITE_RANGE;
  if (file_kind == ANATOMIST_FILE_MAIN) memcpy(dst, g_arena.main_db.work_data + offset, len);
  else if (file_kind == ANATOMIST_FILE_WAL) memcpy(dst, g_arena.wal.work_data + offset, len);
  else if (file_kind == ANATOMIST_FILE_SHM) {
    size_t rsz = g_arena.shm_region_size;
    if (rsz == 0) return SQLITE_RANGE;
    for (uint32_t i = 0; i < len; i++) {
      uint32_t pos = offset + i;
      size_t r = pos / rsz;
      size_t o = pos % rsz;
      dst[i] = (r < ANATOMIST_MAX_SHM_REGIONS && g_arena.shm_regions[r]) ? g_arena.shm_regions[r][o] : 0u;
    }
  } else return SQLITE_MISUSE;
  return SQLITE_OK;
}

uint32_t anatomist_c_event_count(void) { return g_arena.event_count; }

const AnatomistVfsEvent *anatomist_c_event_at(uint32_t idx) {
  if (idx >= g_arena.event_count) return NULL;
  uint32_t start = (g_arena.event_total > ANATOMIST_MAX_EVENTS)
    ? (g_arena.event_total % ANATOMIST_MAX_EVENTS) : 0u;
  return &g_arena.events[(start + idx) % ANATOMIST_MAX_EVENTS];
}

int anatomist_c_shm_locks(uint32_t *out_shared, int8_t *out_excl, uint32_t cap) {
  if (!out_shared || !out_excl || cap < (uint32_t)SQLITE_SHM_NLOCK) {
    return SQLITE_MISUSE;
  }
  memcpy(out_shared, g_arena.shared_holders, sizeof(uint32_t) * SQLITE_SHM_NLOCK);
  memcpy(out_excl, g_arena.excl_holder, sizeof(int8_t) * SQLITE_SHM_NLOCK);
  return SQLITE_OK;
}

int anatomist_c_handle_owners(int8_t *out_owners, uint32_t cap) {
  if (!out_owners || cap < (uint32_t)ANATOMIST_MAX_HANDLES) {
    return SQLITE_MISUSE;
  }
  memcpy(out_owners, g_arena.handle_conn_slot, sizeof(int8_t) * ANATOMIST_MAX_HANDLES);
  return SQLITE_OK;
}

int anatomist_c_shm_live_marks(uint32_t *out_mx_frame, uint32_t *out_n_backfill,
                               uint32_t *out_read_marks, uint32_t mark_cap) {
  if (!out_mx_frame || !out_n_backfill || !out_read_marks || mark_cap < 5u) {
    return -1;
  }
  if (!g_arena.shm_exists || !g_arena.shm_regions[0] || g_arena.shm_len < 136u) {
    *out_mx_frame = 0u;
    *out_n_backfill = 0u;
    out_read_marks[0] = 0u;
    for (int i = 1; i < 5; i++) {
      out_read_marks[i] = 0xffffffffu;
    }
    return 0;
  }
  const uint8_t *shm0 = g_arena.shm_regions[0];
  *out_mx_frame = anatomist_read_u32_le(shm0 + 16);
  *out_n_backfill = anatomist_read_u32_le(shm0 + 96);
  for (int i = 0; i < 5; i++) {
    out_read_marks[i] = anatomist_read_u32_le(shm0 + 100 + i * 4);
  }
  return 1;
}

const char *anatomist_c_last_error(size_t *out_len) {
  if (out_len) *out_len = strlen(g_last_error);
  return g_last_error;
}

int anatomist_c_conn_in_tx(uint8_t conn_slot) {
  if (conn_slot >= ANATOMIST_MAX_CONNS || !g_conns[conn_slot]) return 0;
  return sqlite3_get_autocommit(g_conns[conn_slot]) == 0 ? 1 : 0;
}

int anatomist_c_conn_is_open(uint8_t conn_slot) {
  return (conn_slot < ANATOMIST_MAX_CONNS && g_conns[conn_slot] != NULL) ? 1 : 0;
}

uint32_t anatomist_c_conn_shm_busy_probes(uint8_t conn_slot) {
  if (conn_slot >= ANATOMIST_MAX_CONNS) return 0u;
  return g_arena.conn_shm_busy_probes[conn_slot];
}

int anatomist_c_conn_snapshot_frame(uint8_t conn_slot, uint32_t *out_frame) {
  if (conn_slot >= ANATOMIST_MAX_CONNS || !out_frame || !g_arena.conn_has_snapshot[conn_slot]) {
    return 0;
  }
  if (g_arena.conn_snapshot_is_read0[conn_slot]) {
    if (!g_arena.shm_exists || !g_arena.shm_regions[0] || g_arena.shm_len < 136u ||
        g_arena.wal.work_len == 0u) {
      return 0;
    }
    const uint8_t *shm0 = g_arena.shm_regions[0];
    uint32_t cur_mx = anatomist_read_u32_le(shm0 + 16);
    uint32_t cur_s1 = anatomist_read_u32_be(shm0 + 32);
    uint32_t cur_s2 = anatomist_read_u32_be(shm0 + 36);
    if (cur_s1 != g_arena.conn_snapshot_salt1[conn_slot] ||
        cur_s2 != g_arena.conn_snapshot_salt2[conn_slot] ||
        cur_mx < g_arena.conn_snapshot_frame[conn_slot]) {
      return 0;
    }
  }
  *out_frame = g_arena.conn_snapshot_frame[conn_slot];
  return 1;
}

int32_t anatomist_c_last_extended_rc(void) {
  return g_arena.last_extended_rc;
}

int64_t anatomist_c_memory_used(void) {
  return (int64_t)sqlite3_memory_used();
}
