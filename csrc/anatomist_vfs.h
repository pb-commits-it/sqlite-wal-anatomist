#ifndef ANATOMIST_VFS_H
#define ANATOMIST_VFS_H

#include <stddef.h>
#include <stdint.h>
#include "sqlite3.h"

#define ANATOMIST_FILE_MAIN 0
#define ANATOMIST_FILE_WAL  1
#define ANATOMIST_FILE_SHM  2
#define ANATOMIST_FILE_TEMP 3

#define ANATOMIST_FAULT_BIT_FLIP       0u
#define ANATOMIST_FAULT_TORN_SECTOR    1u
#define ANATOMIST_FAULT_TORN_TRUNCATE  2u
#define ANATOMIST_FAULT_SALT_MISMATCH  3u
#define ANATOMIST_FAULT_ZERO_PAGE      4u

/* Distinct positive code when Phase 2 swapped the arena but post-swap SQLite recovery failed. */
#define ANATOMIST_IMPORT_RECOVERY_FAILED 200

#define ANATOMIST_MAX_CONNS       6
#define ANATOMIST_MAX_HANDLES     32
#define ANATOMIST_MAX_TEMP_FILES  4
#define ANATOMIST_MAX_SHM_REGIONS 8
#define ANATOMIST_SHM_REGION_SIZE 32768u

#define ANATOMIST_MAX_MAIN_BYTES  (4u * 1024u * 1024u)
#define ANATOMIST_MAX_WAL_BYTES   (4u * 1024u * 1024u)
#define ANATOMIST_MAX_SHM_BYTES   (ANATOMIST_MAX_SHM_REGIONS * ANATOMIST_SHM_REGION_SIZE)
#define ANATOMIST_MAX_TEMP_BYTES  (1u * 1024u * 1024u)

#define ANATOMIST_MAX_EVENTS      512
#define ANATOMIST_SQL_MAX_LEN     65536u
#define ANATOMIST_QUERY_MAX_BYTES 131072u
#define ANATOMIST_PROGRESS_LIMIT  500000u

typedef struct AnatomistBuf {
  uint8_t *work_data;
  size_t   work_len;
  size_t   work_cap;
  uint8_t *sync_data;
  size_t   sync_len;
  size_t   sync_cap;
  size_t   max_bytes;
} AnatomistBuf;

typedef struct AnatomistVfsEvent {
  uint32_t seq;
  uint8_t  conn_slot;
  uint8_t  file_kind;
  int32_t  rc;
  uint32_t offset;
  uint32_t length;
  uint32_t detail;
  char     op[20];
} AnatomistVfsEvent;

typedef struct AnatomistCkptStats {
  uint32_t main_pages_written;
  uint8_t  wal_truncated;
  uint8_t  locks_ok_mask;
  uint8_t  locks_busy_mask;
} AnatomistCkptStats;

typedef struct AnatomistArena {
  uint32_t page_size;
  int      in_power_cut;
  uint8_t  active_conn_slot;
  uint64_t rng_state;
  int64_t  clock_ms;

  AnatomistBuf main_db;
  AnatomistBuf wal;
  AnatomistBuf temps[ANATOMIST_MAX_TEMP_FILES];
  uint8_t      temp_used[ANATOMIST_MAX_TEMP_FILES];

  uint8_t *shm_regions[ANATOMIST_MAX_SHM_REGIONS];
  size_t   shm_region_size;
  size_t   shm_len;
  int      shm_exists;
  int      shm_open_count;

  uint32_t shared_holders[SQLITE_SHM_NLOCK];
  int8_t   excl_holder[SQLITE_SHM_NLOCK];
  uint8_t  handle_used[ANATOMIST_MAX_HANDLES];
  int8_t   handle_conn_slot[ANATOMIST_MAX_HANDLES];
  int      handle_lock_level[ANATOMIST_MAX_HANDLES];

  /* Per-connection telemetry: xShmLock BUSY lock probes (normal walTryBeginRead probes, not query errors)
   * and live WAL snapshot frame captured when a shared READ0..READ4 lock is granted. */
  uint32_t conn_shm_busy_probes[ANATOMIST_MAX_CONNS];
  uint8_t  conn_has_snapshot[ANATOMIST_MAX_CONNS];
  uint8_t  conn_snapshot_is_read0[ANATOMIST_MAX_CONNS];
  uint32_t conn_snapshot_frame[ANATOMIST_MAX_CONNS];
  uint32_t conn_snapshot_salt1[ANATOMIST_MAX_CONNS];
  uint32_t conn_snapshot_salt2[ANATOMIST_MAX_CONNS];
  int32_t  last_extended_rc;

  int                ckpt_active;
  AnatomistCkptStats last_ckpt_stats;

  uint8_t last_import_active;
  uint8_t last_import_recovered;
  char    last_import_recovery_error[256];
  int     quick_check_ran;
  int     quick_check_ok;
  char    quick_check_msg[256];

  AnatomistVfsEvent events[ANATOMIST_MAX_EVENTS];
  uint32_t          event_total;
  uint32_t          event_count;
} AnatomistArena;

static inline uint32_t anatomist_read_u32_le(const uint8_t *p) {
  return ((uint32_t)p[0]) |
         ((uint32_t)p[1] << 8) |
         ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static inline uint32_t anatomist_read_u32_be(const uint8_t *p) {
  return ((uint32_t)p[0] << 24) |
         ((uint32_t)p[1] << 16) |
         ((uint32_t)p[2] << 8) |
         ((uint32_t)p[3]);
}

extern AnatomistArena g_arena;
extern sqlite3 *g_conns[ANATOMIST_MAX_CONNS];
extern int g_internal_setup;

/* Shared runtime helpers */
void anatomist_set_error(const char *msg);
int  anatomist_open_conn(uint8_t slot);
int  anatomist_authorizer(void *ctx, int action, const char *arg1,
                          const char *arg2, const char *db, const char *trigger);
void anatomist_query_reset(void);

/* Arena helpers (csrc/anatomist_arena.c) */
void anatomist_arena_reset(uint32_t page_size);
int  anatomist_buf_write(AnatomistBuf *b, uint64_t offset, const void *src, size_t amt);
int  anatomist_buf_read(const AnatomistBuf *b, uint64_t offset, void *dst, size_t amt);
int  anatomist_buf_truncate(AnatomistBuf *b, uint64_t new_len);
int  anatomist_buf_sync(AnatomistBuf *b);
void anatomist_arena_wipe_shm(void);
void anatomist_log_event(uint8_t file_kind, const char *op, uint32_t offset,
                         uint32_t length, uint32_t detail, int rc);
int  anatomist_alloc_handle(void);
void anatomist_free_handle(int handle_id);
void anatomist_clear_conn_snapshot_if_unpinned(uint8_t conn_slot);

/* VFS registration (csrc/anatomist_vfs.c) */
int anatomist_register_vfs(void);

/* Runtime C API called by Rust FFI (csrc/anatomist_runtime.c) */
int      anatomist_c_init(uint32_t page_size);
int      anatomist_c_exec_sql(uint8_t conn_slot, const char *sql, size_t sql_len);
int      anatomist_c_close_conn(uint8_t conn_slot);
int      anatomist_c_checkpoint(uint8_t mode, int *out_log, int *out_ckpt);
int      anatomist_c_checkpoint_on(uint8_t conn_slot, uint8_t mode, int *out_log, int *out_ckpt);
void     anatomist_c_last_ckpt_stats(AnatomistCkptStats *out);
int      anatomist_c_corrupt_byte(uint8_t file_kind, uint32_t offset, uint8_t val);
int      anatomist_c_inject_fault(uint8_t fault_kind, uint32_t frame_index_1based,
                                  uint32_t param1, uint32_t param2);
int      anatomist_c_truncate_wal(uint32_t new_len);
int      anatomist_c_power_cut(uint32_t drop_unsynced_tail_frames);
int      anatomist_c_load_arena(const uint8_t *db_data, uint32_t db_len,
                                const uint8_t *wal_data, uint32_t wal_len,
                                uint8_t recover_now);
int      anatomist_c_quick_check_status(int *out_ok, const char **out_msg, size_t *out_len);
void     anatomist_c_import_flags(uint8_t *out_active, uint8_t *out_recovered);
const char *anatomist_c_import_recovery_error(size_t *out_len);

uint32_t anatomist_c_arena_len(uint8_t file_kind);
int      anatomist_c_arena_read(uint8_t file_kind, uint32_t offset, uint8_t *dst, uint32_t len);
uint32_t anatomist_c_event_count(void);
const AnatomistVfsEvent *anatomist_c_event_at(uint32_t idx);
int      anatomist_c_shm_locks(uint32_t *out_shared, int8_t *out_excl, uint32_t cap);
int      anatomist_c_handle_owners(int8_t *out_owners, uint32_t cap);
int      anatomist_c_shm_live_marks(uint32_t *out_mx_frame, uint32_t *out_n_backfill,
                                    uint32_t *out_read_marks, uint32_t mark_cap);
const char *anatomist_c_last_query_json(size_t *out_len);
const char *anatomist_c_last_error(size_t *out_len);
int         anatomist_c_conn_in_tx(uint8_t conn_slot);
int         anatomist_c_conn_is_open(uint8_t conn_slot);
uint32_t    anatomist_c_conn_shm_busy_probes(uint8_t conn_slot);
int         anatomist_c_conn_snapshot_frame(uint8_t conn_slot, uint32_t *out_frame);
int32_t     anatomist_c_last_extended_rc(void);
int64_t     anatomist_c_memory_used(void);

#endif /* ANATOMIST_VFS_H */
