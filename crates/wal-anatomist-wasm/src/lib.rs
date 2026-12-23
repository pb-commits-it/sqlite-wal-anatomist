//! Pure-Rust SQLite 3 binary format decoders and instrumented WASM VFS bridge.

#![deny(unsafe_code)]

pub mod btree;
pub mod engine;
pub mod error;
pub mod record;
pub mod shm;
pub mod wal;
pub mod wasm_api;

use serde::{Deserialize, Serialize};

/// Virtual arena files tracked by the instrumented VFS.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ArenaFile {
    MainDb = 0,
    Wal = 1,
    Shm = 2,
}

impl ArenaFile {
    /// Convert a raw FFI integer discriminant into an [`ArenaFile`].
    pub fn from_u8(raw: u8) -> Option<Self> {
        match raw {
            0 => Some(Self::MainDb),
            1 => Some(Self::Wal),
            2 => Some(Self::Shm),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ArenaFile;

    #[test]
    fn arena_file_discriminants_round_trip() {
        assert_eq!(ArenaFile::from_u8(0), Some(ArenaFile::MainDb));
        assert_eq!(ArenaFile::from_u8(1), Some(ArenaFile::Wal));
        assert_eq!(ArenaFile::from_u8(2), Some(ArenaFile::Shm));
        assert_eq!(ArenaFile::from_u8(3), None);
    }
}
