//! Error types and byte-offset span metadata for synchronized hex inspection.

use serde::{Deserialize, Serialize};
use std::fmt;

/// Named byte range inside a binary arena file for hex-to-field highlighting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ByteSpan {
    pub start: usize,
    pub end: usize,
    pub field: String,
    pub label: String,
}

impl ByteSpan {
    pub fn new(
        start: usize,
        end: usize,
        field: impl Into<String>,
        label: impl Into<String>,
    ) -> Self {
        Self {
            start,
            end,
            field: field.into(),
            label: label.into(),
        }
    }
}

/// Bounded binary decoding errors returned on truncated or invalid inputs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum DecodeError {
    Truncated { expected: usize, actual: usize },
    InvalidMagic { found: String },
    InvalidPageSize(u32),
    InvalidPageNumber(u32),
    InvalidPageType(u8),
    InvalidVarint,
    OutOfBounds { offset: usize, len: usize },
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Truncated { expected, actual } => {
                write!(
                    f,
                    "truncated input: expected at least {expected} bytes, got {actual}"
                )
            }
            Self::InvalidMagic { found } => write!(f, "invalid file magic: {found}"),
            Self::InvalidPageSize(sz) => write!(f, "invalid SQLite page size: {sz}"),
            Self::InvalidPageNumber(pg) => write!(f, "invalid 1-based page number: {pg}"),
            Self::InvalidPageType(ty) => write!(f, "unknown B-tree page type: 0x{ty:02x}"),
            Self::InvalidVarint => write!(f, "truncated or malformed SQLite varint"),
            Self::OutOfBounds { offset, len } => {
                write!(f, "slice out of bounds at offset {offset} (len {len})")
            }
        }
    }
}

impl std::error::Error for DecodeError {}

/// Validate an SQLite page size (power of two in `512..=65536`).
pub fn validate_page_size(size: u32) -> Result<usize, DecodeError> {
    if (512..=65536).contains(&size) && size.is_power_of_two() {
        Ok(size as usize)
    } else {
        Err(DecodeError::InvalidPageSize(size))
    }
}

pub(crate) fn read_u16_be(buf: &[u8], off: usize) -> Result<u16, DecodeError> {
    let end = off.checked_add(2).ok_or(DecodeError::OutOfBounds {
        offset: off,
        len: buf.len(),
    })?;
    let bytes: [u8; 2] = buf
        .get(off..end)
        .ok_or(DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?
        .try_into()
        .map_err(|_| DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?;
    Ok(u16::from_be_bytes(bytes))
}

pub(crate) fn read_u32_be(buf: &[u8], off: usize) -> Result<u32, DecodeError> {
    let end = off.checked_add(4).ok_or(DecodeError::OutOfBounds {
        offset: off,
        len: buf.len(),
    })?;
    let bytes: [u8; 4] = buf
        .get(off..end)
        .ok_or(DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?
        .try_into()
        .map_err(|_| DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?;
    Ok(u32::from_be_bytes(bytes))
}

pub(crate) fn read_u32_le(buf: &[u8], off: usize) -> Result<u32, DecodeError> {
    let end = off.checked_add(4).ok_or(DecodeError::OutOfBounds {
        offset: off,
        len: buf.len(),
    })?;
    let bytes: [u8; 4] = buf
        .get(off..end)
        .ok_or(DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?
        .try_into()
        .map_err(|_| DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?;
    Ok(u32::from_le_bytes(bytes))
}

pub(crate) fn read_u16_le(buf: &[u8], off: usize) -> Result<u16, DecodeError> {
    let end = off.checked_add(2).ok_or(DecodeError::OutOfBounds {
        offset: off,
        len: buf.len(),
    })?;
    let bytes: [u8; 2] = buf
        .get(off..end)
        .ok_or(DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?
        .try_into()
        .map_err(|_| DecodeError::OutOfBounds {
            offset: off,
            len: buf.len(),
        })?;
    Ok(u16::from_le_bytes(bytes))
}
