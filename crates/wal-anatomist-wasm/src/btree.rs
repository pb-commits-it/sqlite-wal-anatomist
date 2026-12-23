//! SQLite 3 main database 100-byte header and B-tree page decoders.

use crate::error::{read_u16_be, read_u32_be, validate_page_size, ByteSpan, DecodeError};
pub use crate::record::decode_varint;
use crate::record::summarize_record;
use serde::{Deserialize, Serialize};

pub const DB_HEADER_LEN: usize = 100;
const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const MAX_CELLS_DECODED: usize = 2048;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbHeader {
    pub page_size: u32,
    pub write_version: u8,
    pub read_version: u8,
    pub reserved_space: u8,
    pub change_counter: u32,
    pub db_page_count: u32,
    pub first_freelist_page: u32,
    pub freelist_page_count: u32,
    pub schema_cookie: u32,
    pub schema_format: u32,
    pub text_encoding: u32,
    pub user_version: u32,
    pub application_id: u32,
    pub spans: Vec<ByteSpan>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BTreePageKind {
    IndexInterior,
    TableInterior,
    IndexLeaf,
    TableLeaf,
}

impl BTreePageKind {
    pub fn from_byte(b: u8) -> Result<Self, DecodeError> {
        match b {
            0x02 => Ok(Self::IndexInterior),
            0x05 => Ok(Self::TableInterior),
            0x0a => Ok(Self::IndexLeaf),
            0x0d => Ok(Self::TableLeaf),
            other => Err(DecodeError::InvalidPageType(other)),
        }
    }

    pub fn header_size(self) -> usize {
        match self {
            Self::IndexInterior | Self::TableInterior => 12,
            Self::IndexLeaf | Self::TableLeaf => 8,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecodedCell {
    pub cell_index: usize,
    pub offset: usize,
    pub byte_len: usize,
    pub rowid: Option<i64>,
    pub left_child_page: Option<u32>,
    pub payload_size: Option<u64>,
    pub local_payload_size: Option<usize>,
    pub overflow_page: Option<u32>,
    pub preview: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BTreePageDecoded {
    pub page_no: u32,
    pub page_size: usize,
    pub header_offset: usize,
    pub kind: BTreePageKind,
    pub first_freeblock: u16,
    pub cell_count: u16,
    pub cell_content_start: usize,
    pub fragmented_free_bytes: u8,
    pub right_most_child: Option<u32>,
    pub cells: Vec<DecodedCell>,
    pub warnings: Vec<String>,
    pub spans: Vec<ByteSpan>,
}

/// Decode the 100-byte SQLite database header at offset 0 of Page 1.
pub fn decode_db_header(buf: &[u8]) -> Result<DbHeader, DecodeError> {
    if buf.len() < DB_HEADER_LEN {
        return Err(DecodeError::Truncated {
            expected: DB_HEADER_LEN,
            actual: buf.len(),
        });
    }
    if &buf[0..16] != SQLITE_MAGIC {
        return Err(DecodeError::InvalidMagic {
            found: String::from_utf8_lossy(&buf[0..16]).into_owned(),
        });
    }
    let raw_pg = read_u16_be(buf, 16)?;
    let page_size = if raw_pg == 1 {
        65536
    } else {
        u32::from(raw_pg)
    };
    let _ = validate_page_size(page_size)?;

    let (write_version, read_version, reserved_space) = (buf[18], buf[19], buf[20]);
    let change_counter = read_u32_be(buf, 24)?;
    let db_page_count = read_u32_be(buf, 28)?;
    let first_freelist_page = read_u32_be(buf, 32)?;
    let freelist_page_count = read_u32_be(buf, 36)?;
    let schema_cookie = read_u32_be(buf, 40)?;
    let schema_format = read_u32_be(buf, 44)?;
    let text_encoding = read_u32_be(buf, 56)?;
    let user_version = read_u32_be(buf, 60)?;
    let application_id = read_u32_be(buf, 68)?;

    let spans = vec![
        ByteSpan::new(0, 16, "db.magic", "Header string \"SQLite format 3\\0\""),
        ByteSpan::new(16, 18, "db.page_size", format!("Page size {page_size} B")),
        ByteSpan::new(
            18,
            20,
            "db.versions",
            format!("Write/Read v{write_version}/v{read_version}"),
        ),
        ByteSpan::new(
            24,
            28,
            "db.change_counter",
            format!("Change counter {change_counter}"),
        ),
        ByteSpan::new(28, 32, "db.page_count", format!("DB pages {db_page_count}")),
        ByteSpan::new(
            40,
            44,
            "db.schema_cookie",
            format!("Schema cookie {schema_cookie}"),
        ),
        ByteSpan::new(
            56,
            60,
            "db.encoding",
            format!("Text encoding {text_encoding}"),
        ),
    ];

    Ok(DbHeader {
        page_size,
        write_version,
        read_version,
        reserved_space,
        change_counter,
        db_page_count,
        first_freelist_page,
        freelist_page_count,
        schema_cookie,
        schema_format,
        text_encoding,
        user_version,
        application_id,
        spans,
    })
}

/// Compute exact local payload size and overflow flag per SQLite B-tree specification.
fn compute_local_payload(kind: BTreePageKind, payload_size: u64, usable: usize) -> (usize, bool) {
    let u = usable as u64;
    let x = match kind {
        BTreePageKind::TableLeaf => u.saturating_sub(35),
        BTreePageKind::IndexLeaf | BTreePageKind::IndexInterior => {
            ((u.saturating_sub(12)).saturating_mul(64) / 255).saturating_sub(23)
        }
        BTreePageKind::TableInterior => return (0, false),
    };
    if payload_size <= x {
        return (payload_size as usize, false);
    }
    let m = ((u.saturating_sub(12)).saturating_mul(32) / 255).saturating_sub(23);
    let denom = u.saturating_sub(4).max(1);
    let k = m + ((payload_size - m) % denom);
    let local = if k <= x { k } else { m };
    (local as usize, true)
}

fn decode_cell(
    kind: BTreePageKind,
    idx: usize,
    cell_off: usize,
    slice: &[u8],
    usable: usize,
) -> Option<DecodedCell> {
    match kind {
        BTreePageKind::TableLeaf => {
            let (plen, n1) = decode_varint(slice).ok()?;
            let (rowid_u, n2) = decode_varint(&slice[n1..]).ok()?;
            let (calc_local, has_overflow) = compute_local_payload(kind, plen, usable);
            let avail = slice.len().saturating_sub(n1 + n2);
            let local_len = calc_local.min(avail);
            let overflow_page = if has_overflow {
                read_u32_be(slice, n1 + n2 + local_len).ok()
            } else {
                None
            };
            let ov_bytes = if overflow_page.is_some() { 4 } else { 0 };
            let preview = summarize_record(&slice[n1 + n2..n1 + n2 + local_len]);
            Some(DecodedCell {
                cell_index: idx,
                offset: cell_off,
                byte_len: n1 + n2 + local_len + ov_bytes,
                rowid: Some(rowid_u as i64),
                left_child_page: None,
                payload_size: Some(plen),
                local_payload_size: Some(local_len),
                overflow_page,
                preview,
            })
        }
        BTreePageKind::TableInterior => {
            let left = read_u32_be(slice, 0).ok()?;
            let (key, n) = decode_varint(&slice[4..]).ok()?;
            Some(DecodedCell {
                cell_index: idx,
                offset: cell_off,
                byte_len: 4 + n,
                rowid: Some(key as i64),
                left_child_page: Some(left),
                payload_size: None,
                local_payload_size: None,
                overflow_page: None,
                preview: format!("left_child={left}, key={}", key as i64),
            })
        }
        BTreePageKind::IndexLeaf | BTreePageKind::IndexInterior => {
            let prefix = if kind == BTreePageKind::IndexInterior {
                4
            } else {
                0
            };
            let left = if prefix == 4 {
                read_u32_be(slice, 0).ok()
            } else {
                None
            };
            let (plen, n1) = decode_varint(slice.get(prefix..)?).ok()?;
            let (calc_local, has_overflow) = compute_local_payload(kind, plen, usable);
            let avail = slice.len().saturating_sub(prefix + n1);
            let local_len = calc_local.min(avail);
            let overflow_page = if has_overflow {
                read_u32_be(slice, prefix + n1 + local_len).ok()
            } else {
                None
            };
            let ov_bytes = if overflow_page.is_some() { 4 } else { 0 };
            let preview = summarize_record(&slice[prefix + n1..prefix + n1 + local_len]);
            Some(DecodedCell {
                cell_index: idx,
                offset: cell_off,
                byte_len: prefix + n1 + local_len + ov_bytes,
                rowid: None,
                left_child_page: left,
                payload_size: Some(plen),
                local_payload_size: Some(local_len),
                overflow_page,
                preview,
            })
        }
    }
}

/// Decode a single SQLite B-tree page from a full main DB image (`reserved_space = 0`).
pub fn decode_btree_page(
    data: &[u8],
    page_no: u32,
    page_size_u32: u32,
) -> Result<BTreePageDecoded, DecodeError> {
    decode_btree_page_in_image(data, page_no, page_size_u32, 0)
}

/// Decode a single SQLite B-tree page from a full main DB image using exact `reserved_space`.
pub fn decode_btree_page_in_image(
    data: &[u8],
    page_no: u32,
    page_size_u32: u32,
    reserved_space: u8,
) -> Result<BTreePageDecoded, DecodeError> {
    if page_no == 0 {
        return Err(DecodeError::InvalidPageNumber(0));
    }
    let page_size = validate_page_size(page_size_u32)?;
    let start = (page_no as usize - 1)
        .checked_mul(page_size)
        .ok_or(DecodeError::InvalidPageNumber(page_no))?;
    let end = start
        .checked_add(page_size)
        .ok_or(DecodeError::InvalidPageNumber(page_no))?;
    let page = data.get(start..end).ok_or(DecodeError::Truncated {
        expected: end,
        actual: data.len(),
    })?;
    decode_btree_page_slice(page, page_no, page_no == 1, reserved_space)
}

/// Decode a standalone B-tree page buffer (e.g., extracted from a WAL frame payload).
pub fn decode_btree_page_slice(
    page: &[u8],
    page_no: u32,
    is_page_1: bool,
    reserved_space: u8,
) -> Result<BTreePageDecoded, DecodeError> {
    if page_no == 0 {
        return Err(DecodeError::InvalidPageNumber(0));
    }
    let page_size = validate_page_size(page.len() as u32)?;
    let usable = page_size.saturating_sub(usize::from(reserved_space));
    let header_offset = if is_page_1 { DB_HEADER_LEN } else { 0 };
    let kind =
        BTreePageKind::from_byte(*page.get(header_offset).ok_or(DecodeError::Truncated {
            expected: header_offset + 1,
            actual: page.len(),
        })?)?;
    let hdr_len = kind.header_size();
    let ptr_array_start = header_offset + hdr_len;
    let first_freeblock = read_u16_be(page, header_offset + 1)?;
    let cell_count = read_u16_be(page, header_offset + 3)?;
    let raw_content = read_u16_be(page, header_offset + 5)?;
    let cell_content_start = if raw_content == 0 {
        65536
    } else {
        usize::from(raw_content)
    };
    let fragmented_free_bytes = page[header_offset + 7];
    let right_most_child = if hdr_len == 12 {
        Some(read_u32_be(page, header_offset + 8)?)
    } else {
        None
    };

    let capped = usize::from(cell_count).min(MAX_CELLS_DECODED);
    let ptr_array_end = ptr_array_start.saturating_add(capped * 2);
    let mut warnings = Vec::new();
    let mut cells = Vec::new();
    let mut spans = vec![
        ByteSpan::new(
            header_offset,
            ptr_array_start,
            "btree.header",
            format!("{kind:?} header ({hdr_len} B)"),
        ),
        ByteSpan::new(
            ptr_array_start,
            ptr_array_end.min(page.len()),
            "btree.cell_ptrs",
            format!("{cell_count} cell pointers"),
        ),
    ];

    for idx in 0..capped {
        let Ok(cell_off_u16) = read_u16_be(page, ptr_array_start + idx * 2) else {
            warnings.push(format!("cell pointer {idx} out of page bounds"));
            break;
        };
        let cell_off = usize::from(cell_off_u16);
        if cell_off < ptr_array_end || cell_off < cell_content_start || cell_off >= usable {
            warnings.push(format!("cell {idx} offset {cell_off} out of bounds"));
            continue;
        }
        if let Some(parsed) = decode_cell(kind, idx, cell_off, &page[cell_off..usable], usable) {
            spans.push(ByteSpan::new(
                parsed.offset,
                (parsed.offset + parsed.byte_len).min(usable),
                format!("btree.cell_{idx}"),
                format!("Cell #{idx}"),
            ));
            cells.push(parsed);
        } else {
            warnings.push(format!("cell {idx} malformed at offset {cell_off}"));
        }
    }

    Ok(BTreePageDecoded {
        page_no,
        page_size,
        header_offset,
        kind,
        first_freeblock,
        cell_count,
        cell_content_start,
        fragmented_free_bytes,
        right_most_child,
        cells,
        warnings,
        spans,
    })
}
