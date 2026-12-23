#ifndef ANATOMIST_VFS_H
#define ANATOMIST_VFS_H

#include <stddef.h>
#include <stdint.h>
#include "sqlite3.h"

#define ANATOMIST_FILE_MAIN 0
#define ANATOMIST_FILE_WAL  1
#define ANATOMIST_FILE_SHM  2
#define ANATOMIST_FILE_TEMP 3

#define ANATOMIST_MAX_CONNS       3
#define ANATOMIST_MAX_HANDLES     16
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

  uint16_t shared_holders[SQLITE_SHM_NLOCK];
  int8_t   excl_holder[SQLITE_SHM_NLOCK];
  uint8_t  handle_used[ANATOMIST_MAX_HANDLES];
  int      handle_lock_level[ANATOMIST_MAX_HANDLES];

  AnatomistVfsEvent events[ANATOMIST_MAX_EVENTS];
  uint32_t          event_total;
  uint32_t          event_count;
} AnatomistArena;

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

/* VFS registration (csrc/anatomist_vfs.c) */
int anatomist_register_vfs(void);

/* Runtime C API called by Rust FFI (csrc/anatomist_runtime.c) */
int      anatomist_c_init(uint32_t page_size);
int      anatomist_c_exec_sql(uint8_t conn_slot, const char *sql, size_t sql_len);
int      anatomist_c_checkpoint(uint8_t mode, int *out_log, int *out_ckpt);
int      anatomist_c_corrupt_byte(uint8_t file_kind, uint32_t offset, uint8_t val);
int      anatomist_c_truncate_wal(uint32_t new_len);
int      anatomist_c_power_cut(uint32_t drop_unsynced_tail_frames);

uint32_t anatomist_c_arena_len(uint8_t file_kind);
int      anatomist_c_arena_read(uint8_t file_kind, uint32_t offset, uint8_t *dst, uint32_t len);
uint32_t anatomist_c_event_count(void);
const AnatomistVfsEvent *anatomist_c_event_at(uint32_t idx);
void     anatomist_c_shm_locks(uint16_t out_shared[SQLITE_SHM_NLOCK],
                               int8_t out_excl[SQLITE_SHM_NLOCK]);
const char *anatomist_c_last_query_json(size_t *out_len);
const char *anatomist_c_last_error(size_t *out_len);
int         anatomist_c_conn_in_tx(uint8_t conn_slot);
int64_t     anatomist_c_memory_used(void);

#endif /* ANATOMIST_VFS_H */
