#include "anatomist_vfs.h"
#include <stdlib.h>
#include <string.h>

AnatomistArena g_arena;

static void buf_free(AnatomistBuf *b) {
  free(b->work_data);
  free(b->sync_data);
  memset(b, 0, sizeof(*b));
}

static int buf_ensure_cap(uint8_t **ptr, size_t *cap, size_t needed, size_t max_bytes) {
  if (needed > max_bytes) {
    return SQLITE_FULL;
  }
  if (needed <= *cap) {
    return SQLITE_OK;
  }
  size_t next = (*cap == 0) ? 4096u : *cap;
  while (next < needed) {
    if (next > max_bytes / 2u) {
      next = max_bytes;
      break;
    }
    next *= 2u;
  }
  if (next < needed || next > max_bytes) {
    return SQLITE_FULL;
  }
  uint8_t *grown = (uint8_t *)realloc(*ptr, next);
  if (!grown) {
    return SQLITE_NOMEM;
  }
  if (next > *cap) {
    memset(grown + *cap, 0, next - *cap);
  }
  *ptr = grown;
  *cap = next;
  return SQLITE_OK;
}

void anatomist_arena_wipe_shm(void) {
  for (int i = 0; i < ANATOMIST_MAX_SHM_REGIONS; i++) {
    free(g_arena.shm_regions[i]);
    g_arena.shm_regions[i] = NULL;
  }
  g_arena.shm_region_size = 0;
  g_arena.shm_len = 0;
  g_arena.shm_exists = 0;
  g_arena.shm_open_count = 0;
  for (int i = 0; i < SQLITE_SHM_NLOCK; i++) {
    g_arena.shared_holders[i] = 0;
    g_arena.excl_holder[i] = -1;
  }
  for (int i = 0; i < ANATOMIST_MAX_CONNS; i++) {
    g_arena.conn_has_snapshot[i] = 0;
    g_arena.conn_snapshot_is_read0[i] = 0;
    g_arena.conn_snapshot_frame[i] = 0;
    g_arena.conn_snapshot_salt1[i] = 0;
    g_arena.conn_snapshot_salt2[i] = 0;
  }
}

void anatomist_arena_reset(uint32_t page_size) {
  buf_free(&g_arena.main_db);
  buf_free(&g_arena.wal);
  for (int i = 0; i < ANATOMIST_MAX_TEMP_FILES; i++) {
    buf_free(&g_arena.temps[i]);
    g_arena.temp_used[i] = 0;
  }
  anatomist_arena_wipe_shm();
  memset(&g_arena, 0, sizeof(g_arena));

  g_arena.page_size = page_size;
  g_arena.rng_state = 0x517cc1b727220a95ULL;
  g_arena.clock_ms = 2461398LL * 86400000LL;
  g_arena.main_db.max_bytes = ANATOMIST_MAX_MAIN_BYTES;
  g_arena.wal.max_bytes = ANATOMIST_MAX_WAL_BYTES;
  for (int i = 0; i < ANATOMIST_MAX_TEMP_FILES; i++) {
    g_arena.temps[i].max_bytes = ANATOMIST_MAX_TEMP_BYTES;
  }
  for (int i = 0; i < SQLITE_SHM_NLOCK; i++) {
    g_arena.excl_holder[i] = -1;
  }
  for (int i = 0; i < ANATOMIST_MAX_HANDLES; i++) {
    g_arena.handle_conn_slot[i] = -1;
  }
}

int anatomist_buf_write(AnatomistBuf *b, uint64_t offset, const void *src, size_t amt) {
  if (!b || (!src && amt > 0)) {
    return SQLITE_IOERR_WRITE;
  }
  if (offset > (uint64_t)b->max_bytes || amt > b->max_bytes) {
    return SQLITE_FULL;
  }
  uint64_t end64 = offset + (uint64_t)amt;
  if (end64 < offset || end64 > (uint64_t)b->max_bytes) {
    return SQLITE_FULL;
  }
  size_t end = (size_t)end64;
  int rc = buf_ensure_cap(&b->work_data, &b->work_cap, end, b->max_bytes);
  if (rc != SQLITE_OK) {
    return rc;
  }
  if (offset > (uint64_t)b->work_len) {
    memset(b->work_data + b->work_len, 0, (size_t)offset - b->work_len);
  }
  if (amt > 0) {
    memcpy(b->work_data + (size_t)offset, src, amt);
  }
  if (end > b->work_len) {
    b->work_len = end;
  }
  return SQLITE_OK;
}

int anatomist_buf_read(const AnatomistBuf *b, uint64_t offset, void *dst, size_t amt) {
  if (!b || (!dst && amt > 0)) {
    return SQLITE_IOERR_READ;
  }
  if (amt == 0) {
    return SQLITE_OK;
  }
  if (offset >= (uint64_t)b->work_len) {
    memset(dst, 0, amt);
    return SQLITE_IOERR_SHORT_READ;
  }
  size_t off = (size_t)offset;
  size_t avail = b->work_len - off;
  if (avail >= amt) {
    memcpy(dst, b->work_data + off, amt);
    return SQLITE_OK;
  }
  memcpy(dst, b->work_data + off, avail);
  memset((uint8_t *)dst + avail, 0, amt - avail);
  return SQLITE_IOERR_SHORT_READ;
}

int anatomist_buf_truncate(AnatomistBuf *b, uint64_t new_len) {
  if (!b || new_len > (uint64_t)b->max_bytes) {
    return SQLITE_IOERR_TRUNCATE;
  }
  size_t nl = (size_t)new_len;
  if (nl < b->work_len) {
    memset(b->work_data + nl, 0, b->work_len - nl);
    b->work_len = nl;
  } else if (nl > b->work_len) {
    int rc = buf_ensure_cap(&b->work_data, &b->work_cap, nl, b->max_bytes);
    if (rc != SQLITE_OK) {
      return rc;
    }
    memset(b->work_data + b->work_len, 0, nl - b->work_len);
    b->work_len = nl;
  }
  return SQLITE_OK;
}

int anatomist_buf_sync(AnatomistBuf *b) {
  if (!b) {
    return SQLITE_IOERR_FSYNC;
  }
  if (b->work_len == 0) {
    b->sync_len = 0;
    return SQLITE_OK;
  }
  int rc = buf_ensure_cap(&b->sync_data, &b->sync_cap, b->work_len, b->max_bytes);
  if (rc != SQLITE_OK) {
    return rc;
  }
  memcpy(b->sync_data, b->work_data, b->work_len);
  b->sync_len = b->work_len;
  return SQLITE_OK;
}

void anatomist_log_event(uint8_t file_kind, const char *op, uint32_t offset,
                         uint32_t length, uint32_t detail, int rc) {
  uint32_t idx = g_arena.event_total % ANATOMIST_MAX_EVENTS;
  AnatomistVfsEvent *ev = &g_arena.events[idx];
  ev->seq = ++g_arena.event_total;
  ev->conn_slot = g_arena.active_conn_slot;
  ev->file_kind = file_kind;
  ev->rc = rc;
  ev->offset = offset;
  ev->length = length;
  ev->detail = detail;
  strncpy(ev->op, op ? op : "unknown", sizeof(ev->op) - 1);
  ev->op[sizeof(ev->op) - 1] = '\0';
  if (g_arena.event_count < ANATOMIST_MAX_EVENTS) {
    g_arena.event_count++;
  }
}

void anatomist_clear_conn_snapshot_if_unpinned(uint8_t conn_slot) {
  if (conn_slot >= ANATOMIST_MAX_CONNS) {
    return;
  }
  for (int h = 0; h < ANATOMIST_MAX_HANDLES; h++) {
    if (!g_arena.handle_used[h] || g_arena.handle_conn_slot[h] != (int8_t)conn_slot) {
      continue;
    }
    uint32_t mask = (1u << (unsigned)h);
    for (int lk = 3; lk < SQLITE_SHM_NLOCK; lk++) {
      if ((g_arena.shared_holders[lk] & mask) != 0u) {
        return;
      }
    }
  }
  g_arena.conn_has_snapshot[conn_slot] = 0;
  g_arena.conn_snapshot_is_read0[conn_slot] = 0;
  g_arena.conn_snapshot_frame[conn_slot] = 0;
  g_arena.conn_snapshot_salt1[conn_slot] = 0;
  g_arena.conn_snapshot_salt2[conn_slot] = 0;
}

int anatomist_alloc_handle(void) {
  for (int i = 0; i < ANATOMIST_MAX_HANDLES; i++) {
    if (!g_arena.handle_used[i]) {
      g_arena.handle_used[i] = 1;
      g_arena.handle_conn_slot[i] = -1;
      g_arena.handle_lock_level[i] = SQLITE_LOCK_NONE;
      return i;
    }
  }
  return -1;
}

void anatomist_free_handle(int handle_id) {
  if (handle_id < 0 || handle_id >= ANATOMIST_MAX_HANDLES) {
    return;
  }
  int8_t owner = g_arena.handle_conn_slot[handle_id];
  uint32_t mask = (1u << (unsigned)handle_id);
  for (int i = 0; i < SQLITE_SHM_NLOCK; i++) {
    g_arena.shared_holders[i] &= ~mask;
    if (g_arena.excl_holder[i] == handle_id) {
      g_arena.excl_holder[i] = -1;
    }
  }
  g_arena.handle_lock_level[handle_id] = SQLITE_LOCK_NONE;
  g_arena.handle_conn_slot[handle_id] = -1;
  g_arena.handle_used[handle_id] = 0;
  if (owner >= 0 && owner < ANATOMIST_MAX_CONNS) {
    anatomist_clear_conn_snapshot_if_unpinned((uint8_t)owner);
  }
}
