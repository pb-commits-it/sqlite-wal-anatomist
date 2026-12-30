#include "anatomist_vfs.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static char     g_query_json[ANATOMIST_QUERY_MAX_BYTES];
static size_t   g_query_len = 0;
static int      g_query_overflow = 0;
static int      g_query_truncated = 0;
static uint32_t g_progress_steps = 0;

void anatomist_query_reset(void) {
  g_query_len = 0;
  g_query_overflow = 0;
  g_query_truncated = 0;
  g_query_json[0] = '\0';
}

const char *anatomist_c_last_query_json(size_t *out_len) {
  if (out_len) *out_len = g_query_len;
  return g_query_json;
}

static int qappend_n(const char *s, size_t n) {
  /* Reserve 32 bytes for closing `],"truncated":true}\0`. */
  if (g_query_overflow || n > sizeof(g_query_json) ||
      g_query_len + n + 32u >= sizeof(g_query_json)) {
    g_query_overflow = 1;
    return 0;
  }
  memcpy(g_query_json + g_query_len, s, n);
  g_query_len += n;
  g_query_json[g_query_len] = '\0';
  return 1;
}

static int qappend_s(const char *s) { return qappend_n(s, strlen(s)); }

static void qfinish(int truncated) {
  const char *tail = truncated ? "],\"truncated\":true}" : "],\"truncated\":false}";
  size_t n = strlen(tail);
  if (g_query_len + n + 1u < sizeof(g_query_json)) {
    memcpy(g_query_json + g_query_len, tail, n);
    g_query_len += n;
    g_query_json[g_query_len] = '\0';
  }
}

/* Decode valid UTF-8 sequences, replacing invalid bytes with U+FFFD, and escape JSON. */
static void qappend_json_utf8(const uint8_t *s, size_t n) {
  /* Back off continuation bytes if the cap split a multibyte UTF-8 sequence. */
  size_t cap = n > 1024u ? 1024u : n;
  if (cap < n) {
    size_t back = 0;
    while (cap > 0 && back < 3 && (s[cap] & 0xC0u) == 0x80u) {
      cap--;
      back++;
    }
  }
  if (!qappend_n("\"", 1)) return;
  size_t i = 0;
  while (i < cap && !g_query_overflow) {
    uint8_t c = s[i];
    if (c < 0x80u) {
      if (c == '"' || c == '\\') {
        char esc[2] = {'\\', (char)c};
        qappend_n(esc, 2);
      } else if (c == '\n') { qappend_n("\\n", 2); }
      else if (c == '\r') { qappend_n("\\r", 2); }
      else if (c == '\t') { qappend_n("\\t", 2); }
      else if (c < 0x20u) {
        char buf[8];
        int k = snprintf(buf, sizeof(buf), "\\u%04x", (unsigned)c);
        if (k > 0) qappend_n(buf, (size_t)k);
      } else {
        qappend_n((const char *)&c, 1);
      }
      i++;
      continue;
    }
    size_t seq = 0;
    uint32_t cp = 0;
    if ((c & 0xE0u) == 0xC0u && i + 1 < cap && (s[i + 1] & 0xC0u) == 0x80u) {
      cp = ((uint32_t)(c & 0x1Fu) << 6) | (s[i + 1] & 0x3Fu);
      if (cp >= 0x80u) seq = 2;
    } else if ((c & 0xF0u) == 0xE0u && i + 2 < cap &&
               (s[i + 1] & 0xC0u) == 0x80u && (s[i + 2] & 0xC0u) == 0x80u) {
      cp = ((uint32_t)(c & 0x0Fu) << 12) | ((uint32_t)(s[i + 1] & 0x3Fu) << 6) | (s[i + 2] & 0x3Fu);
      if (cp >= 0x800u && !(cp >= 0xD800u && cp <= 0xDFFFu)) seq = 3;
    } else if ((c & 0xF8u) == 0xF0u && i + 3 < cap &&
               (s[i + 1] & 0xC0u) == 0x80u && (s[i + 2] & 0xC0u) == 0x80u &&
               (s[i + 3] & 0xC0u) == 0x80u) {
      cp = ((uint32_t)(c & 0x07u) << 18) | ((uint32_t)(s[i + 1] & 0x3Fu) << 12) |
           ((uint32_t)(s[i + 2] & 0x3Fu) << 6) | (s[i + 3] & 0x3Fu);
      if (cp >= 0x10000u && cp <= 0x10FFFFu) seq = 4;
    }
    if (seq > 0) {
      qappend_n((const char *)(s + i), seq);
      i += seq;
    } else {
      qappend_n("\\ufffd", 6);
      i++;
    }
  }
  qappend_n("\"", 1);
}

static void qappend_blob_hex(const uint8_t *b, size_t n) {
  static const char HEX[] = "0123456789ABCDEF";
  size_t cap = n > 256u ? 256u : n;
  qappend_s("\"X'");
  for (size_t i = 0; i < cap && !g_query_overflow; i++) {
    char pair[2] = {HEX[b[i] >> 4], HEX[b[i] & 0x0Fu]};
    qappend_n(pair, 2);
  }
  if (n > cap) qappend_s("...");
  qappend_s("'\"");
}

static int ci_eq(const char *a, const char *b) {
  if (!a || !b) return 0;
  while (*a && *b) {
    if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return 0;
    a++; b++;
  }
  return *a == '\0' && *b == '\0';
}

int anatomist_authorizer(void *ctx, int action, const char *arg1,
                         const char *arg2, const char *db, const char *trigger) {
  (void)ctx; (void)db; (void)trigger;
  if (g_internal_setup) return SQLITE_OK;
  if (action == SQLITE_ATTACH || action == SQLITE_DETACH) return SQLITE_DENY;
  if (action == SQLITE_PRAGMA) {
    if (!arg1) return SQLITE_DENY;
    /* Read-only introspection pragmas allowed; engine-mutating pragmas denied. */
    if (ci_eq(arg1, "table_info") || ci_eq(arg1, "table_list") ||
        ci_eq(arg1, "table_xinfo") || ci_eq(arg1, "index_list") ||
        ci_eq(arg1, "index_info") || ci_eq(arg1, "integrity_check") ||
        ci_eq(arg1, "quick_check") || ci_eq(arg1, "page_count") ||
        ci_eq(arg1, "freelist_count") || ci_eq(arg1, "database_list") ||
        ci_eq(arg1, "compile_options") || ci_eq(arg1, "schema_version")) {
      return SQLITE_OK;
    }
    if (arg2 == NULL &&
        (ci_eq(arg1, "journal_mode") || ci_eq(arg1, "synchronous") ||
         ci_eq(arg1, "wal_autocheckpoint") || ci_eq(arg1, "cache_size") ||
         ci_eq(arg1, "page_size") || ci_eq(arg1, "locking_mode") ||
         ci_eq(arg1, "user_version"))) {
      return SQLITE_OK;
    }
    return SQLITE_DENY;
  }
  return SQLITE_OK;
}

static int progress_cb(void *ctx) {
  (void)ctx;
  g_progress_steps += 1000u;
  return g_progress_steps > ANATOMIST_PROGRESS_LIMIT ? 1 : 0;
}

int anatomist_c_exec_sql(uint8_t conn_slot, const char *sql, size_t sql_len) {
  if (conn_slot >= ANATOMIST_MAX_CONNS || !sql || sql_len == 0 || sql_len > ANATOMIST_SQL_MAX_LEN) {
    g_arena.last_extended_rc = SQLITE_MISUSE;
    anatomist_set_error("invalid sql argument or connection slot");
    return SQLITE_MISUSE;
  }
  int rc = anatomist_open_conn(conn_slot);
  if (rc != SQLITE_OK) {
    g_arena.last_extended_rc = rc;
    return rc;
  }
  sqlite3 *db = g_conns[conn_slot];
  g_arena.active_conn_slot = conn_slot;
  g_arena.last_extended_rc = SQLITE_OK;
  g_progress_steps = 0;
  sqlite3_progress_handler(db, 1000, progress_cb, NULL);
  anatomist_set_error(NULL);

  char *copy = (char *)malloc(sql_len + 1u);
  if (!copy) { anatomist_set_error("out of memory"); return SQLITE_NOMEM; }
  memcpy(copy, sql, sql_len);
  copy[sql_len] = '\0';

  anatomist_query_reset();
  qappend_s("{\"columns\":[],\"rows\":[");
  qfinish(0);

  const char *tail = copy;
  while (*tail) {
    sqlite3_stmt *stmt = NULL;
    const char *next = NULL;
    rc = sqlite3_prepare_v2(db, tail, -1, &stmt, &next);
    if (rc != SQLITE_OK) {
      g_arena.last_extended_rc = sqlite3_extended_errcode(db);
      anatomist_set_error(sqlite3_errmsg(db));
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
      anatomist_query_reset();
      qappend_s("{\"columns\":[");
      for (int c = 0; c < ncols && !g_query_overflow; c++) {
        if (c > 0) qappend_n(",", 1);
        const char *cn = sqlite3_column_name(stmt, c);
        qappend_json_utf8((const uint8_t *)(cn ? cn : ""), cn ? strlen(cn) : 0u);
      }
      qappend_s("],\"rows\":[");
      if (g_query_overflow) {
        anatomist_query_reset();
        qappend_s("{\"columns\":[],\"rows\":[");
        g_query_truncated = 1;
        g_query_overflow = 1;
      }
    }
    int row_idx = 0;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
      if (ncols > 0 && !g_query_overflow) {
        if (row_idx >= 256) {
          g_query_truncated = 1;
        } else {
          size_t mark = g_query_len;
          if (row_idx > 0) qappend_n(",", 1);
          qappend_n("[", 1);
          for (int c = 0; c < ncols && !g_query_overflow; c++) {
            if (c > 0) qappend_n(",", 1);
            int ty = sqlite3_column_type(stmt, c);
            if (ty == SQLITE_NULL) {
              qappend_s("null");
            } else if (ty == SQLITE_BLOB) {
              const uint8_t *blob = (const uint8_t *)sqlite3_column_blob(stmt, c);
              int nb = sqlite3_column_bytes(stmt, c);
              qappend_blob_hex(blob ? blob : (const uint8_t *)"", nb > 0 ? (size_t)nb : 0u);
            } else {
              const uint8_t *txt = sqlite3_column_text(stmt, c);
              int nb = sqlite3_column_bytes(stmt, c);
              qappend_json_utf8(txt ? txt : (const uint8_t *)"", nb > 0 ? (size_t)nb : 0u);
            }
          }
          qappend_n("]", 1);
          if (g_query_overflow) {
            g_query_len = mark;
            g_query_json[g_query_len] = '\0';
            g_query_truncated = 1;
          }
        }
      }
      row_idx++;
    }
    if (ncols > 0) qfinish(g_query_truncated);
    int step_ext = SQLITE_OK;
    if (rc != SQLITE_DONE) {
      step_ext = sqlite3_extended_errcode(db);
      anatomist_set_error(sqlite3_errmsg(db));
    }
    int fin_rc = sqlite3_finalize(stmt);
    if (rc != SQLITE_DONE) {
      g_arena.last_extended_rc = step_ext;
      free(copy);
      return rc;
    }
    if (fin_rc != SQLITE_OK) {
      g_arena.last_extended_rc = sqlite3_extended_errcode(db);
      anatomist_set_error(sqlite3_errmsg(db));
      free(copy);
      return fin_rc;
    }
    tail = (next && next > tail) ? next : (tail + strlen(tail));
  }
  free(copy);
  return SQLITE_OK;
}
