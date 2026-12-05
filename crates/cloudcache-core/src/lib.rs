//! Pure, I/O-free concurrency core for CloudCache.
//!
//! Kept free of `tokio::net`/`tokio::fs` so `RUSTFLAGS="--cfg loom" cargo test -p cloudcache-core`
//! instruments BOTH this crate's primitives AND `tokio::sync` internals under Loom's deterministic
//! thread/future scheduler.

pub mod lru;
pub mod singleflight;
pub mod sync;

#[cfg(all(test, loom))]
mod loom_tests;

use anyhow::{Context, Result, bail};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct BlobHash(pub [u8; 32]);

impl BlobHash {
    pub const EMPTY: Self = Self([0u8; 32]);

    pub fn to_hex(self) -> String {
        let mut s = String::with_capacity(64);
        for b in self.0 {
            use std::fmt::Write as _;
            let _ = write!(&mut s, "{b:02x}");
        }
        s
    }

    pub fn from_hex(s: &str) -> Result<Self> {
        if s.len() != 64 {
            bail!("invalid blob hash length: {}", s.len());
        }
        let mut out = [0u8; 32];
        for i in 0..32 {
            out[i] = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16)
                .with_context(|| format!("invalid hex in hash {s}"))?;
        }
        Ok(Self(out))
    }
}

impl std::fmt::Debug for BlobHash {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "BlobHash({})", &self.to_hex()[..12])
    }
}
