#include "anatomist_vfs.h"
#include <stdlib.h>
#include <string.h>

typedef struct AnatomistFile {
  sqlite3_file base;
  uint8_t      file_kind;
  uint8_t      conn_slot;
  int          handle_id;
  int          temp_slot;
  int          shm_mapped;
} AnatomistFile;

static AnatomistBuf *file_buf(const AnatomistFile *f) {
  if (f->file_kind == ANATOMIST_FILE_MAIN) return &g_arena.main_db;
  if (f->file_kind == ANATOMIST_FILE_WAL)  return &g_arena.wal;
  if (f->file_kind == ANATOMIST_FILE_TEMP &&
      f->temp_slot >= 0 && f->temp_slot < ANATOMIST_MAX_TEMP_FILES) {
    return &g_arena.temps[f->temp_slot];
  }
  return NULL;
}

static int vfs_close(sqlite3_file *pFile) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (f->file_kind == ANATOMIST_FILE_TEMP &&
      f->temp_slot >= 0 && f->temp_slot < ANATOMIST_MAX_TEMP_FILES) {
    anatomist_buf_truncate(&g_arena.temps[f->temp_slot], 0);
    g_arena.temp_used[f->temp_slot] = 0;
  }
  anatomist_free_handle(f->handle_id);
  anatomist_log_event(f->file_kind, "xClose", 0, 0, (uint32_t)f->handle_id, SQLITE_OK);
  return SQLITE_OK;
}

static int vfs_read(sqlite3_file *pFile, void *zBuf, int iAmt, sqlite3_int64 iOfst) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (iOfst < 0 || iAmt < 0) return SQLITE_IOERR_READ;
  AnatomistBuf *b = file_buf(f);
  int rc = anatomist_buf_read(b, (uint64_t)iOfst, zBuf, (size_t)iAmt);
  anatomist_log_event(f->file_kind, "xRead", (uint32_t)iOfst, (uint32_t)iAmt, 0, rc);
  return rc;
}

static int vfs_write(sqlite3_file *pFile, const void *zBuf, int iAmt, sqlite3_int64 iOfst) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (iOfst < 0 || iAmt < 0) return SQLITE_IOERR_WRITE;
  if (g_arena.in_power_cut && f->file_kind != ANATOMIST_FILE_TEMP) {
    anatomist_log_event(f->file_kind, "xWrite", (uint32_t)iOfst, (uint32_t)iAmt, 1, SQLITE_IOERR_WRITE);
    return SQLITE_IOERR_WRITE;
  }
  AnatomistBuf *b = file_buf(f);
  int rc = anatomist_buf_write(b, (uint64_t)iOfst, zBuf, (size_t)iAmt);
  if (g_arena.ckpt_active && f->file_kind == ANATOMIST_FILE_MAIN && rc == SQLITE_OK) {
    g_arena.last_ckpt_stats.main_pages_written++;
  }
  anatomist_log_event(f->file_kind, "xWrite", (uint32_t)iOfst, (uint32_t)iAmt, 0, rc);
  return rc;
}

static int vfs_truncate(sqlite3_file *pFile, sqlite3_int64 size) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (size < 0) return SQLITE_IOERR_TRUNCATE;
  if (g_arena.in_power_cut && f->file_kind != ANATOMIST_FILE_TEMP) {
    return SQLITE_IOERR_TRUNCATE;
  }
  AnatomistBuf *b = file_buf(f);
  int rc = anatomist_buf_truncate(b, (uint64_t)size);
  if (rc == SQLITE_OK && size == 0 && b) {
    b->sync_len = 0;
  }
  if (g_arena.ckpt_active && f->file_kind == ANATOMIST_FILE_WAL && size == 0 && rc == SQLITE_OK) {
    g_arena.last_ckpt_stats.wal_truncated = 1u;
  }
  anatomist_log_event(f->file_kind, "xTruncate", 0, (uint32_t)size, 0, rc);
  return rc;
}

static int vfs_sync(sqlite3_file *pFile, int flags) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (g_arena.in_power_cut && f->file_kind != ANATOMIST_FILE_TEMP) {
    return SQLITE_IOERR_FSYNC;
  }
  AnatomistBuf *b = file_buf(f);
  int rc = (f->file_kind == ANATOMIST_FILE_TEMP) ? SQLITE_OK : anatomist_buf_sync(b);
  anatomist_log_event(f->file_kind, "xSync", 0, b ? (uint32_t)b->work_len : 0u, (uint32_t)flags, rc);
  return rc;
}

static int vfs_file_size(sqlite3_file *pFile, sqlite3_int64 *pSize) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  AnatomistBuf *b = file_buf(f);
  if (!b || !pSize) return SQLITE_IOERR_FSTAT;
  *pSize = (sqlite3_int64)b->work_len;
  return SQLITE_OK;
}

static int vfs_lock(sqlite3_file *pFile, int eLock) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (f->file_kind != ANATOMIST_FILE_MAIN || f->handle_id < 0) return SQLITE_OK;
  int has_other_shared = 0;
  for (int i = 0; i < ANATOMIST_MAX_HANDLES; i++) {
    if (!g_arena.handle_used[i] || i == f->handle_id) continue;
    int other = g_arena.handle_lock_level[i];
    if (eLock >= SQLITE_LOCK_EXCLUSIVE && other >= SQLITE_LOCK_SHARED) {
      has_other_shared = 1;
      if (other >= SQLITE_LOCK_PENDING) return SQLITE_BUSY;
    }
    if (eLock >= SQLITE_LOCK_RESERVED && other >= SQLITE_LOCK_RESERVED) return SQLITE_BUSY;
    if (eLock >= SQLITE_LOCK_SHARED && other >= SQLITE_LOCK_PENDING) return SQLITE_BUSY;
  }
  if (eLock >= SQLITE_LOCK_EXCLUSIVE && has_other_shared) {
    /* Retain PENDING on contention matching unixLock so new readers cannot starve writer. */
    if (g_arena.handle_lock_level[f->handle_id] < SQLITE_LOCK_PENDING) {
      g_arena.handle_lock_level[f->handle_id] = SQLITE_LOCK_PENDING;
    }
    return SQLITE_BUSY;
  }
  g_arena.handle_lock_level[f->handle_id] = eLock;
  anatomist_log_event(f->file_kind, "xLock", 0, 0, (uint32_t)eLock, SQLITE_OK);
  return SQLITE_OK;
}

static int vfs_unlock(sqlite3_file *pFile, int eLock) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (f->file_kind == ANATOMIST_FILE_MAIN && f->handle_id >= 0) {
    g_arena.handle_lock_level[f->handle_id] = eLock;
  }
  return SQLITE_OK;
}

static int vfs_check_reserved(sqlite3_file *pFile, int *pResOut) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  int reserved = 0;
  for (int i = 0; i < ANATOMIST_MAX_HANDLES; i++) {
    if (g_arena.handle_used[i] && i != f->handle_id &&
        g_arena.handle_lock_level[i] >= SQLITE_LOCK_RESERVED) {
      reserved = 1;
      break;
    }
  }
  if (pResOut) *pResOut = reserved;
  return SQLITE_OK;
}

static int vfs_file_control(sqlite3_file *pFile, int op, void *pArg) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (op == SQLITE_FCNTL_LOCKSTATE && pArg && f->handle_id >= 0) {
    *(int *)pArg = g_arena.handle_lock_level[f->handle_id];
    return SQLITE_OK;
  }
  if (op == SQLITE_FCNTL_HAS_MOVED && pArg) {
    *(int *)pArg = 0;
    return SQLITE_OK;
  }
  return SQLITE_NOTFOUND;
}

static int vfs_sector_size(sqlite3_file *pFile) {
  (void)pFile;
  return g_arena.page_size ? (int)g_arena.page_size : 4096;
}

static int vfs_device_characteristics(sqlite3_file *pFile) {
  (void)pFile;
  /* Match standard SQLITE_DEFAULT_PSOW=1 so WAL commits emit 1 frame per page
   * without duplicating commit frames to pad legacy disk sectors. */
  return SQLITE_IOCAP_POWERSAFE_OVERWRITE;
}

static int vfs_shm_map(sqlite3_file *pFile, int iPg, int pgsz, int bExtend, void volatile **pp) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (!pp || iPg < 0 || iPg >= ANATOMIST_MAX_SHM_REGIONS ||
      pgsz != (int)ANATOMIST_SHM_REGION_SIZE) {
    return SQLITE_IOERR_SHMMAP;
  }
  if (!bExtend && (!g_arena.shm_exists || !g_arena.shm_regions[iPg])) {
    *pp = NULL;
    return SQLITE_OK;
  }
  if (!g_arena.shm_regions[iPg]) {
    g_arena.shm_regions[iPg] = (uint8_t *)calloc(1u, ANATOMIST_SHM_REGION_SIZE);
    if (!g_arena.shm_regions[iPg]) return SQLITE_NOMEM;
  }
  g_arena.shm_exists = 1;
  g_arena.shm_region_size = ANATOMIST_SHM_REGION_SIZE;
  size_t end = (size_t)(iPg + 1) * ANATOMIST_SHM_REGION_SIZE;
  if (end > g_arena.shm_len) g_arena.shm_len = end;
  if (!f->shm_mapped) {
    f->shm_mapped = 1;
    g_arena.shm_open_count++;
  }
  *pp = g_arena.shm_regions[iPg];
  anatomist_log_event(ANATOMIST_FILE_SHM, "xShmMap", (uint32_t)iPg, (uint32_t)pgsz, (uint32_t)bExtend, SQLITE_OK);
  return SQLITE_OK;
}

static int vfs_shm_lock(sqlite3_file *pFile, int offset, int n, int flags) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (offset < 0 || n <= 0 || offset > SQLITE_SHM_NLOCK ||
      n > SQLITE_SHM_NLOCK - offset ||
      f->handle_id < 0 || f->handle_id >= ANATOMIST_MAX_HANDLES) {
    return SQLITE_MISUSE;
  }
  int is_lock   = (flags & SQLITE_SHM_LOCK) != 0;
  int is_unlock = (flags & SQLITE_SHM_UNLOCK) != 0;
  int is_shared = (flags & SQLITE_SHM_SHARED) != 0;
  int is_excl   = (flags & SQLITE_SHM_EXCLUSIVE) != 0;
  if ((is_lock == is_unlock) || (is_shared == is_excl)) {
    return SQLITE_MISUSE;
  }
  uint32_t mask = (1u << (unsigned)f->handle_id);
  int rc = SQLITE_OK;
  uint8_t conflict_mask = 0u;

  if (is_lock && is_shared) {
    for (int i = offset; i < offset + n; i++) {
      if (g_arena.excl_holder[i] != -1 && g_arena.excl_holder[i] != f->handle_id) {
        rc = SQLITE_BUSY;
        conflict_mask |= (uint8_t)(1u << (unsigned)i);
      }
    }
    if (rc == SQLITE_OK) {
      for (int i = offset; i < offset + n; i++) g_arena.shared_holders[i] |= mask;
    }
  } else if (is_lock && is_excl) {
    for (int i = offset; i < offset + n; i++) {
      if ((g_arena.excl_holder[i] != -1 && g_arena.excl_holder[i] != f->handle_id) ||
          ((g_arena.shared_holders[i] & ~mask) != 0u)) {
        rc = SQLITE_BUSY;
        conflict_mask |= (uint8_t)(1u << (unsigned)i);
      }
    }
    if (rc == SQLITE_OK) {
      for (int i = offset; i < offset + n; i++) g_arena.excl_holder[i] = (int8_t)f->handle_id;
    }
  } else if (is_unlock && is_shared) {
    for (int i = offset; i < offset + n; i++) g_arena.shared_holders[i] &= ~mask;
  } else {
    for (int i = offset; i < offset + n; i++) {
      if (g_arena.excl_holder[i] == f->handle_id) g_arena.excl_holder[i] = -1;
    }
  }

  /* Record exact checkpoint lock acquisitions & individual contended slots (R1). */
  if (g_arena.ckpt_active && is_lock) {
    if (rc == SQLITE_OK) {
      for (int i = offset; i < offset + n; i++) {
        g_arena.last_ckpt_stats.locks_ok_mask |= (uint8_t)(1u << (unsigned)i);
      }
    } else if (rc == SQLITE_BUSY) {
      g_arena.last_ckpt_stats.locks_busy_mask |= conflict_mask;
    }
  }

  /* Count normal SQLite xShmLock BUSY lock probes (e.g. walTryBeginRead probing READ1..READ4). */
  if (rc == SQLITE_BUSY && f->conn_slot < ANATOMIST_MAX_CONNS) {
    g_arena.conn_shm_busy_probes[f->conn_slot]++;
  }

  /* Capture reader snapshot horizon when SQLite grants a shared READ0..READ4 lock. */
  if (is_lock && is_shared && rc == SQLITE_OK && f->conn_slot < ANATOMIST_MAX_CONNS &&
      g_arena.shm_regions[0] != NULL && g_arena.shm_len >= 136u) {
    const uint8_t *shm0 = g_arena.shm_regions[0];
    uint32_t salt1 = anatomist_read_u32_be(shm0 + 32);
    uint32_t salt2 = anatomist_read_u32_be(shm0 + 36);
    for (int i = offset; i < offset + n; i++) {
      if (i == 3) {
        g_arena.conn_has_snapshot[f->conn_slot] = 1;
        g_arena.conn_snapshot_is_read0[f->conn_slot] = 1;
        g_arena.conn_snapshot_frame[f->conn_slot] = anatomist_read_u32_le(shm0 + 96);
        g_arena.conn_snapshot_salt1[f->conn_slot] = salt1;
        g_arena.conn_snapshot_salt2[f->conn_slot] = salt2;
      } else if (i >= 4 && i <= 7) {
        g_arena.conn_has_snapshot[f->conn_slot] = 1;
        g_arena.conn_snapshot_is_read0[f->conn_slot] = 0;
        g_arena.conn_snapshot_frame[f->conn_slot] = anatomist_read_u32_le(shm0 + 16);
        g_arena.conn_snapshot_salt1[f->conn_slot] = salt1;
        g_arena.conn_snapshot_salt2[f->conn_slot] = salt2;
      }
    }
  } else if (is_unlock && is_shared && f->conn_slot < ANATOMIST_MAX_CONNS) {
    anatomist_clear_conn_snapshot_if_unpinned(f->conn_slot);
  }

  uint32_t ev_detail = ((uint32_t)(flags & 0xffffu)) | ((uint32_t)conflict_mask << 16);
  anatomist_log_event(ANATOMIST_FILE_SHM, "xShmLock", (uint32_t)offset, (uint32_t)n, ev_detail, rc);
  return rc;
}

static void vfs_shm_barrier(sqlite3_file *pFile) { (void)pFile; }

static int vfs_shm_unmap(sqlite3_file *pFile, int deleteFlag) {
  AnatomistFile *f = (AnatomistFile *)pFile;
  if (f->handle_id >= 0 && f->handle_id < ANATOMIST_MAX_HANDLES) {
    uint32_t mask = (1u << (unsigned)f->handle_id);
    for (int i = 0; i < SQLITE_SHM_NLOCK; i++) {
      g_arena.shared_holders[i] &= ~mask;
      if (g_arena.excl_holder[i] == f->handle_id) g_arena.excl_holder[i] = -1;
    }
  }
  if (f->conn_slot < ANATOMIST_MAX_CONNS) {
    anatomist_clear_conn_snapshot_if_unpinned(f->conn_slot);
  }
  if (f->shm_mapped) {
    f->shm_mapped = 0;
    if (g_arena.shm_open_count > 0) g_arena.shm_open_count--;
  }
  if (deleteFlag && g_arena.shm_open_count == 0 && !g_arena.in_power_cut) {
    anatomist_arena_wipe_shm();
  }
  anatomist_log_event(ANATOMIST_FILE_SHM, "xShmUnmap", 0, 0, (uint32_t)deleteFlag, SQLITE_OK);
  return SQLITE_OK;
}

static const sqlite3_io_methods g_io_methods = {
  2, vfs_close, vfs_read, vfs_write, vfs_truncate, vfs_sync, vfs_file_size,
  vfs_lock, vfs_unlock, vfs_check_reserved, vfs_file_control, vfs_sector_size,
  vfs_device_characteristics, vfs_shm_map, vfs_shm_lock, vfs_shm_barrier, vfs_shm_unmap,
  NULL, NULL
};

static int vfs_open(sqlite3_vfs *pVfs, const char *zName, sqlite3_file *pFile, int flags, int *pOutFlags) {
  (void)pVfs;
  AnatomistFile *f = (AnatomistFile *)pFile;
  memset(f, 0, sizeof(*f));
  f->handle_id = anatomist_alloc_handle();
  f->conn_slot = g_arena.active_conn_slot;
  f->temp_slot = -1;
  if (f->handle_id < 0 || f->handle_id >= ANATOMIST_MAX_HANDLES) return SQLITE_CANTOPEN;
  g_arena.handle_conn_slot[f->handle_id] = (int8_t)f->conn_slot;

  if (!zName || (flags & (SQLITE_OPEN_TEMP_DB | SQLITE_OPEN_TRANSIENT_DB |
                          SQLITE_OPEN_TEMP_JOURNAL | SQLITE_OPEN_SUBJOURNAL |
                          SQLITE_OPEN_SUPER_JOURNAL | SQLITE_OPEN_MAIN_JOURNAL))) {
    int slot = -1;
    for (int i = 0; i < ANATOMIST_MAX_TEMP_FILES; i++) {
      if (!g_arena.temp_used[i]) { g_arena.temp_used[i] = 1; slot = i; break; }
    }
    if (slot < 0) { anatomist_free_handle(f->handle_id); return SQLITE_CANTOPEN; }
    f->file_kind = ANATOMIST_FILE_TEMP;
    f->temp_slot = slot;
    anatomist_buf_truncate(&g_arena.temps[slot], 0);
  } else if (flags & SQLITE_OPEN_WAL) {
    if (strcmp(zName, "anatomist.db-wal") != 0) {
      anatomist_free_handle(f->handle_id);
      return SQLITE_CANTOPEN;
    }
    f->file_kind = ANATOMIST_FILE_WAL;
  } else {
    if (strcmp(zName, "anatomist.db") != 0) {
      anatomist_free_handle(f->handle_id);
      return SQLITE_CANTOPEN;
    }
    f->file_kind = ANATOMIST_FILE_MAIN;
  }
  f->base.pMethods = &g_io_methods;
  if (pOutFlags) *pOutFlags = flags;
  anatomist_log_event(f->file_kind, "xOpen", 0, 0, (uint32_t)f->handle_id, SQLITE_OK);
  return SQLITE_OK;
}

static int vfs_delete(sqlite3_vfs *pVfs, const char *zName, int syncDir) {
  (void)pVfs; (void)syncDir;
  if (g_arena.in_power_cut) return SQLITE_IOERR_DELETE;
  if (zName && strstr(zName, "-wal")) {
    anatomist_buf_truncate(&g_arena.wal, 0);
    g_arena.wal.sync_len = 0;
    anatomist_log_event(ANATOMIST_FILE_WAL, "xDelete", 0, 0, 0, SQLITE_OK);
  }
  return SQLITE_OK;
}

static int vfs_access(sqlite3_vfs *pVfs, const char *zName, int flags, int *pResOut) {
  (void)pVfs; (void)flags;
  int exists = 0;
  if (zName && strstr(zName, "-wal")) exists = (g_arena.wal.work_len > 0);
  else if (zName && strstr(zName, "-shm")) exists = g_arena.shm_exists;
  else if (zName && strstr(zName, "-journal")) exists = 0;
  else if (zName) exists = (g_arena.main_db.work_len > 0);
  if (pResOut) *pResOut = exists;
  return SQLITE_OK;
}

static int vfs_full_pathname(sqlite3_vfs *pVfs, const char *zName, int nOut, char *zOut) {
  (void)pVfs;
  if (!zName || !zOut || nOut <= 1) return SQLITE_CANTOPEN;
  strncpy(zOut, zName, (size_t)(nOut - 1));
  zOut[nOut - 1] = '\0';
  return SQLITE_OK;
}

static int vfs_randomness(sqlite3_vfs *pVfs, int nByte, char *zOut) {
  (void)pVfs;
  for (int i = 0; i < nByte; i++) {
    uint64_t x = g_arena.rng_state;
    x ^= x >> 12; x ^= x << 25; x ^= x >> 27;
    g_arena.rng_state = x ? x : 0x9e3779b97f4a7c15ULL;
    zOut[i] = (char)((x * 0x2545F4914F6CDD1DULL) >> 56);
  }
  return nByte;
}

static int vfs_sleep(sqlite3_vfs *pVfs, int microseconds) {
  (void)pVfs;
  g_arena.clock_ms += (microseconds / 1000) + 1;
  return microseconds;
}

static int vfs_current_time_i64(sqlite3_vfs *pVfs, sqlite3_int64 *piNow) {
  (void)pVfs;
  if (piNow) *piNow = ++g_arena.clock_ms;
  return SQLITE_OK;
}

static int vfs_current_time(sqlite3_vfs *pVfs, double *prNow) {
  (void)pVfs;
  if (prNow) *prNow = (double)(++g_arena.clock_ms) / 86400000.0;
  return SQLITE_OK;
}

static sqlite3_vfs g_vfs = {
  2, (int)sizeof(AnatomistFile), 256, NULL, "anatomist", NULL,
  vfs_open, vfs_delete, vfs_access, vfs_full_pathname,
  NULL, NULL, NULL, NULL, vfs_randomness, vfs_sleep, vfs_current_time,
  NULL, vfs_current_time_i64, NULL, NULL, NULL
};

int anatomist_register_vfs(void) {
  return sqlite3_vfs_register(&g_vfs, 1);
}

#ifdef SQLITE_OS_OTHER
int sqlite3_os_init(void) { return anatomist_register_vfs(); }
int sqlite3_os_end(void)  { return SQLITE_OK; }
#endif
