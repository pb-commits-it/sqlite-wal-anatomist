//! SQLite Huffman-style big-endian varint and record payload decoders.

use crate::error::DecodeError;
use std::fmt::Write;

/// Decode an SQLite big-endian varint (`1..=9` bytes; 9th byte uses all 8 bits).
pub fn decode_varint(buf: &[u8]) -> Result<(u64, usize), DecodeError> {
    if buf.is_empty() {
        return Err(DecodeError::InvalidVarint);
    }
    let mut val: u64 = 0;
    for (idx, &byte) in buf.iter().take(9).enumerate() {
        if idx == 8 {
            val = (val << 8) | u64::from(byte);
            return Ok((val, 9));
        }
        val = (val << 7) | u64::from(byte & 0x7f);
        if (byte & 0x80) == 0 {
            return Ok((val, idx + 1));
        }
    }
    Err(DecodeError::InvalidVarint)
}

fn read_signed_be(buf: &[u8], off: usize, n: usize) -> String {
    let Some(bytes) = buf.get(off..off.saturating_add(n)) else {
        return "<int?>".to_string();
    };
    let neg = !bytes.is_empty() && (bytes[0] & 0x80) != 0;
    let mut acc: i64 = if neg { -1 } else { 0 };
    for &b in bytes {
        acc = (acc << 8) | i64::from(b);
    }
    acc.to_string()
}

/// Produce a bounded human-readable summary of an SQLite record payload.
pub fn summarize_record(payload: &[u8]) -> String {
    let Ok((hdr_len_u64, mut pos)) = decode_varint(payload) else {
        return "<unparsed payload>".to_string();
    };
    let hdr_len = usize::try_from(hdr_len_u64).unwrap_or(payload.len());
    if hdr_len > payload.len() || hdr_len < pos {
        return "<truncated record header>".to_string();
    }
    let mut types = Vec::new();
    while pos < hdr_len && types.len() < 16 {
        let Ok((st, consumed)) = decode_varint(&payload[pos..hdr_len]) else {
            break;
        };
        types.push(st);
        pos += consumed;
    }
    let mut val_pos = hdr_len;
    let mut cols = Vec::with_capacity(types.len());
    for st in types {
        let item = match st {
            0 => "NULL".to_string(),
            1..=4 => {
                let n = st as usize;
                let s = read_signed_be(payload, val_pos, n);
                val_pos = val_pos.saturating_add(n);
                s
            }
            5 => {
                let s = read_signed_be(payload, val_pos, 6);
                val_pos = val_pos.saturating_add(6);
                s
            }
            6 => {
                let s = read_signed_be(payload, val_pos, 8);
                val_pos = val_pos.saturating_add(8);
                s
            }
            7 => {
                let s = payload
                    .get(val_pos..val_pos.saturating_add(8))
                    .and_then(|b| b.try_into().ok())
                    .map(|a| format!("{:.4}", f64::from_be_bytes(a)))
                    .unwrap_or_else(|| "<f64?>".into());
                val_pos = val_pos.saturating_add(8);
                s
            }
            8 => "0".to_string(),
            9 => "1".to_string(),
            t if t >= 12 && t % 2 == 0 => {
                let n = usize::try_from((t - 12) / 2).unwrap_or(0);
                let slice = payload
                    .get(val_pos..val_pos.saturating_add(n))
                    .unwrap_or(&[]);
                val_pos = val_pos.saturating_add(n);
                let mut hex = String::with_capacity(12);
                for b in slice.iter().take(6) {
                    let _ = write!(&mut hex, "{b:02X}");
                }
                format!("X'{hex}'")
            }
            t if t >= 13 && t % 2 == 1 => {
                let n = usize::try_from((t - 13) / 2).unwrap_or(0);
                let slice = payload
                    .get(val_pos..val_pos.saturating_add(n))
                    .unwrap_or(&[]);
                val_pos = val_pos.saturating_add(n);
                let text = String::from_utf8_lossy(slice);
                let clipped: String = text.chars().take(48).collect();
                format!("'{clipped}'")
            }
            _ => "?".to_string(),
        };
        cols.push(item);
    }
    cols.join(", ")
}
