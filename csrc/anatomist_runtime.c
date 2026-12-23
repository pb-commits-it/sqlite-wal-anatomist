#include "anatomist_vfs.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static sqlite3 *g_conns[ANATOMIST_MAX_CONNS];
static char     g_last_error[512];
static char     g_query_json[ANATOMIST_QUERY_MAX_BYTES];
static size_t   g_query_len = 0;
static uint32_t g_progress_steps = 0;

static void set_error(const char *msg) {
  if (!msg) { g_last_error[0] = '\0'; return; }
  strncpy(g_last_error, msg, sizeof(g_last_error) - 1);
  g_last_error[sizeof(g_last_error) - 1] = '\0';
}

static int progress_cb(void *ctx) {
  (void)ctx;
  g_progress_steps += 1000u;
  return g_progress_steps > ANATOMIST_PROGRESS_LIMIT ? 1 : 0;
}

static int qappend_checked(const char *s, size_t n) {
  if (n > sizeof(g_query_json) || g_query_len + n + 16u >= sizeof(g_query_json)) return 0;
  memcpy(g_query_json + g_query_len, s, n);
  g_query_len += n;
  g_query_json[g_query_len] = '\0';
  return 1;
}

static void qappend_force_close(const char *s) {
  size_t n = strlen(s);
  if (g_query_len + n + 1u >= sizeof(g_query_json)) return;
  memcpy(g_query_json + g_query_len, s, n);
  g_query_len += n;
  g_query_json[g_query_len] = '\0';
}

static void qappend(const char *s, size_t n) { (void)qappend_checked(s, n); }
static void qappend_str(const char *s) { qappend(s, strlen(s)); }

static void qappend_json_escaped(const char *s, size_t n) {
  qappend("\"", 1);
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') {
      char esc[2] = {'\\', (char)c};
      qappend(esc, 2);
    } else if (c == '\n') {
      qappend("\\n", 2);
    } else if (c == '\r') {
      qappend("\\r", 2);
    } else if (c == '\t') {
      qappend("\\t", 2);
    } else if (c < 0x20) {
      char buf[7];
      int k = snprintf(buf, sizeof(buf), "\\u%04x", (unsigned)c);
      if (k > 0) qappend(buf, (size_t)k);
    } else {
      qappend((const char *)&c, 1);
    }
  }
  qappend("\"", 1);
}

static int open_conn(uint8_t slot) {
  if (slot >= ANATOMIST_MAX_CONNS) return SQLITE_RANGE;
  if (g_conns[slot]) return SQLITE_OK;
  g_arena.active_conn_slot = slot;
  sqlite3 *db = NULL;
  int rc = sqlite3_open_v2(
    "anatomist.db", &db,
    SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, "anatomist"
  );
  if (rc != SQLITE_OK) {
    set_error(db ? sqlite3_errmsg(db) : "sqlite3_open_v2 failed");
    if (db) sqlite3_close(db);
    return rc;
  }
  sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, (int)ANATOMIST_SQL_MAX_LEN);
  sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 262144);
  sqlite3_limit(db, SQLITE_LIMIT_COMPOUND_SELECT, 16);
  sqlite3_limit(db, SQLITE_LIMIT_EXPR_DEPTH, 64);
  sqlite3_limit(db, SQLITE_LIMIT_ATTACHED, 0);
  sqlite3_progress_handler(db, 1000, progress_cb, NULL);
  sqlite3_exec(db, "PRAGMA wal_autocheckpoint = 0; PRAGMA synchronous = FULL;", NULL, NULL, NULL);
  g_conns[slot] = db;
  return SQLITE_OK;
}

static void close_all_conns(void) {
  for (int i = 0; i < ANATOMIST_MAX_CONNS; i++) {
    if (g_conns[i]) {
      g_arena.active_conn_slot = (uint8_t)i;
      sqlite3_close(g_conns[i]);
      g_conns[i] = NULL;
    }
  }
}

int anatomist_c_init(uint32_t page_size) {
  if (page_size < 512u || page_size > 65536u || (page_size & (page_size - 1u)) != 0u) {
    set_error("invalid page size");
    return SQLITE_MISUSE;
  }
  g_arena.in_power_cut = 1;
  close_all_conns();
  g_arena.in_power_cut = 0;

  anatomist_arena_reset(page_size);
  g_query_len = 0;
  g_query_json[0] = '\0';
  set_error(NULL);

  int rc = sqlite3_initialize();
  if (rc != SQLITE_OK) { set_error("sqlite3_initialize failed"); return rc; }
  rc = anatomist_register_vfs();
  if (rc != SQLITE_OK) { set_error("vfs registration failed"); return rc; }

  rc = open_conn(0);
  if (rc != SQLITE_OK) return rc;

  char pragma[128];
  snprintf(pragma, sizeof(pragma),
           "PRAGMA page_size = %u; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA synchronous = FULL;",
           page_size);
  char *errmsg = NULL;
  rc = sqlite3_exec(g_conns[0], pragma, NULL, NULL, &errmsg);
  if (rc != SQLITE_OK) {
    set_error(errmsg ? errmsg : sqlite3_errmsg(g_conns[0]));
    sqlite3_free(errmsg);
    return rc;
  }
  return SQLITE_OK;
}

int anatomist_c_exec_sql(uint8_t conn_slot, const char *sql, size_t sql_len) {
  if (conn_slot >= ANATOMIST_MAX_CONNS || !sql || sql_len == 0 || sql_len > ANATOMIST_SQL_MAX_LEN) {
    set_error("invalid sql argument or connection slot");
    return SQLITE_MISUSE;
  }
  int rc = open_conn(conn_slot);
  if (rc != SQLITE_OK) return rc;
  sqlite3 *db = g_conns[conn_slot];
  g_arena.active_conn_slot = conn_slot;
  g_progress_steps = 0;
  set_error(NULL);

  char *copy = (char *)malloc(sql_len + 1u);
  if (!copy) { set_error("out of memory"); return SQLITE_NOMEM; }
  memcpy(copy, sql, sql_len);
  copy[sql_len] = '\0';

  g_query_len = 0;
  qappend_str("{\"columns\":[],\"rows\":[]}");

  const char *tail = copy;
  while (*tail) {
    sqlite3_stmt *stmt = NULL;
    const char *next = NULL;
    rc = sqlite3_prepare_v2(db, tail, -1, &stmt, &next);
    if (rc != SQLITE_OK) {
      set_error(sqlite3_errmsg(db));
      free(copy);
      return rc;
    }
    if (!stmt) {
      if (!next || next == tail) break;
      tail = next;
      continue;
    }
    int ncols = sqlite3_column_count(stmt);
    if (ncols > 0) {
      g_query_len = 0;
      qappend_str("{\"columns\":[");
      for (int c = 0; c < ncols; c++) {
        if (c > 0) qappend(",", 1);
        const char *cn = sqlite3_column_name(stmt, c);
        qappend_json_escaped(cn ? cn : "", cn ? strlen(cn) : 0u);
      }
      qappend_str("],\"rows\":[");
    }
    int row_idx = 0;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
      if (ncols > 0 && row_idx < 256 && g_query_len + 2048u < sizeof(g_query_json)) {
        size_t mark = g_query_len;
        if (row_idx > 0) qappend(",", 1);
        qappend("[", 1);
        for (int c = 0; c < ncols; c++) {
          if (c > 0) qappend(",", 1);
          if (sqlite3_column_type(stmt, c) == SQLITE_NULL) {
            qappend_str("null");
          } else {
            const unsigned char *txt = sqlite3_column_text(stmt, c);
            int nbytes = sqlite3_column_bytes(stmt, c);
            size_t capped = (nbytes > 0 && nbytes <= 1024) ? (size_t)nbytes : (nbytes > 1024 ? 1024u : 0u);
            qappend_json_escaped(txt ? (const char *)txt : "", capped);
          }
        }
        if (!qappend_checked("]", 1)) {
          g_query_len = mark;
          g_query_json[g_query_len] = '\0';
        }
      }
      row_idx++;
    }
    if (ncols > 0) qappend_force_close("]}");
    int fin_rc = sqlite3_finalize(stmt);
    if (rc != SQLITE_DONE) {
      set_error(sqlite3_errmsg(db));
      free(copy);
      return rc;
    }
    if (fin_rc != SQLITE_OK) {
      set_error(sqlite3_errmsg(db));
      free(copy);
      return fin_rc;
    }
    tail = (next && next > tail) ? next : (tail + strlen(tail));
  }
  free(copy);
  return SQLITE_OK;
}

int anatomist_c_checkpoint(uint8_t mode, int *out_log, int *out_ckpt) {
  int sq_mode;
  switch (mode) {
    case 0: sq_mode = SQLITE_CHECKPOINT_PASSIVE; break;
    case 1: sq_mode = SQLITE_CHECKPOINT_FULL; break;
    case 2: sq_mode = SQLITE_CHECKPOINT_RESTART; break;
    case 3: sq_mode = SQLITE_CHECKPOINT_TRUNCATE; break;
    default: set_error("invalid checkpoint mode"); return SQLITE_MISUSE;
  }
  int rc = open_conn(0);
  if (rc != SQLITE_OK) return rc;
  g_arena.active_conn_slot = 0;
  int pn_log = 0, pn_ckpt = 0;
  rc = sqlite3_wal_checkpoint_v2(g_conns[0], "main", sq_mode, &pn_log, &pn_ckpt);
  if (out_log) *out_log = pn_log;
  if (out_ckpt) *out_ckpt = pn_ckpt;
  if (rc != SQLITE_OK) set_error(sqlite3_errmsg(g_conns[0]));
  return rc;
}

int anatomist_c_corrupt_byte(uint8_t file_kind, uint32_t offset, uint8_t val) {
  if (file_kind == ANATOMIST_FILE_MAIN) {
    if (offset >= g_arena.main_db.work_len) { set_error("main db offset out of bounds"); return SQLITE_RANGE; }
    g_arena.main_db.work_data[offset] = val;
    if (offset < g_arena.main_db.sync_len) g_arena.main_db.sync_data[offset] = val;
  } else if (file_kind == ANATOMIST_FILE_WAL) {
    if (offset >= g_arena.wal.work_len) { set_error("wal offset out of bounds"); return SQLITE_RANGE; }
    g_arena.wal.work_data[offset] = val;
    if (offset < g_arena.wal.sync_len) g_arena.wal.sync_data[offset] = val;
  } else if (file_kind == ANATOMIST_FILE_SHM) {
    if (!g_arena.shm_exists || g_arena.shm_region_size == 0 || offset >= g_arena.shm_len) {
      set_error("shm offset out of bounds");
      return SQLITE_RANGE;
    }
    size_t r = offset / g_arena.shm_region_size;
    size_t off = offset % g_arena.shm_region_size;
    if (r >= ANATOMIST_MAX_SHM_REGIONS || !g_arena.shm_regions[r]) return SQLITE_RANGE;
    g_arena.shm_regions[r][off] = val;
  } else {
    set_error("invalid arena file");
    return SQLITE_MISUSE;
  }
  anatomist_log_event(file_kind, "corrupt_byte", offset, 1, val, SQLITE_OK);
  return SQLITE_OK;
}

int anatomist_c_truncate_wal(uint32_t new_len) {
  if (new_len > ANATOMIST_MAX_WAL_BYTES) {
    set_error("truncate size exceeds arena limit");
    return SQLITE_RANGE;
  }
  int rc = anatomist_buf_truncate(&g_arena.wal, new_len);
  if (rc == SQLITE_OK && g_arena.wal.sync_len > new_len) {
    g_arena.wal.sync_len = new_len;
  }
  anatomist_log_event(ANATOMIST_FILE_WAL, "truncate_wal", 0, new_len, 0, rc);
  return rc;
}

int anatomist_c_power_cut(uint32_t drop_unsynced_tail_frames) {
  size_t saved_main_len = g_arena.main_db.sync_len ? g_arena.main_db.sync_len : g_arena.main_db.work_len;
  size_t saved_wal_len  = g_arena.wal.sync_len;
  uint8_t *saved_main = NULL;
  uint8_t *saved_wal  = NULL;

  if (saved_main_len > 0) {
    saved_main = (uint8_t *)malloc(saved_main_len);
    if (!saved_main) return SQLITE_NOMEM;
    memcpy(saved_main, g_arena.main_db.sync_len ? g_arena.main_db.sync_data : g_arena.main_db.work_data, saved_main_len);
  }
  if (saved_wal_len > 0) {
    uint64_t stride = 24u + (uint64_t)g_arena.page_size;
    uint64_t drop_bytes = (uint64_t)drop_unsynced_tail_frames * stride;
    if (saved_wal_len > 32u && drop_bytes > 0) {
      if (drop_bytes >= (uint64_t)(saved_wal_len - 32u)) saved_wal_len = 32u;
      else saved_wal_len -= (size_t)drop_bytes;
    }
    saved_wal = (uint8_t *)malloc(saved_wal_len);
    if (!saved_wal) { free(saved_main); return SQLITE_NOMEM; }
    memcpy(saved_wal, g_arena.wal.sync_data, saved_wal_len);
  }

  g_arena.in_power_cut = 1;
  close_all_conns();
  g_arena.in_power_cut = 0;

  anatomist_arena_wipe_shm();
  for (int i = 0; i < ANATOMIST_MAX_HANDLES; i++) {
    g_arena.handle_used[i] = 0;
    g_arena.handle_lock_level[i] = SQLITE_LOCK_NONE;
  }

  anatomist_buf_truncate(&g_arena.main_db, 0);
  if (saved_main && saved_main_len > 0) {
    anatomist_buf_write(&g_arena.main_db, 0, saved_main, saved_main_len);
    anatomist_buf_sync(&g_arena.main_db);
  }
  anatomist_buf_truncate(&g_arena.wal, 0);
  g_arena.wal.sync_len = 0;
  if (saved_wal && saved_wal_len > 0) {
    anatomist_buf_write(&g_arena.wal, 0, saved_wal, saved_wal_len);
    anatomist_buf_sync(&g_arena.wal);
  }
  free(saved_main);
  free(saved_wal);

  anatomist_log_event(ANATOMIST_FILE_WAL, "power_cut", 0, (uint32_t)saved_wal_len, drop_unsynced_tail_frames, SQLITE_OK);

  int rc = open_conn(0);
  if (rc != SQLITE_OK) return rc;
  /* Force SQLite to open the WAL and execute walIndexRecover() immediately. */
  return anatomist_c_exec_sql(0, "SELECT count(*) FROM sqlite_master;", 35u);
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
  if (file_kind == ANATOMIST_FILE_MAIN) {
    memcpy(dst, g_arena.main_db.work_data + offset, len);
  } else if (file_kind == ANATOMIST_FILE_WAL) {
    memcpy(dst, g_arena.wal.work_data + offset, len);
  } else if (file_kind == ANATOMIST_FILE_SHM) {
    size_t rsz = g_arena.shm_region_size;
    if (rsz == 0) return SQLITE_RANGE;
    for (uint32_t i = 0; i < len; i++) {
      uint32_t pos = offset + i;
      size_t r = pos / rsz;
      size_t o = pos % rsz;
      dst[i] = (r < ANATOMIST_MAX_SHM_REGIONS && g_arena.shm_regions[r]) ? g_arena.shm_regions[r][o] : 0u;
    }
  } else {
    return SQLITE_MISUSE;
  }
  return SQLITE_OK;
}

uint32_t anatomist_c_event_count(void) { return g_arena.event_count; }

const AnatomistVfsEvent *anatomist_c_event_at(uint32_t idx) {
  if (idx >= g_arena.event_count) return NULL;
  uint32_t start = (g_arena.event_total > ANATOMIST_MAX_EVENTS)
    ? (g_arena.event_total % ANATOMIST_MAX_EVENTS) : 0u;
  return &g_arena.events[(start + idx) % ANATOMIST_MAX_EVENTS];
}

void anatomist_c_shm_locks(uint16_t out_shared[SQLITE_SHM_NLOCK], int8_t out_excl[SQLITE_SHM_NLOCK]) {
  memcpy(out_shared, g_arena.shared_holders, sizeof(uint16_t) * SQLITE_SHM_NLOCK);
  memcpy(out_excl, g_arena.excl_holder, sizeof(int8_t) * SQLITE_SHM_NLOCK);
}

const char *anatomist_c_last_query_json(size_t *out_len) {
  if (out_len) *out_len = g_query_len;
  return g_query_json;
}

const char *anatomist_c_last_error(size_t *out_len) {
  if (out_len) *out_len = strlen(g_last_error);
  return g_last_error;
}

int anatomist_c_conn_in_tx(uint8_t conn_slot) {
  if (conn_slot >= ANATOMIST_MAX_CONNS || !g_conns[conn_slot]) return 0;
  return sqlite3_get_autocommit(g_conns[conn_slot]) == 0 ? 1 : 0;
}
