//! Diddy's shared Rust core: the matrix-rust-sdk backend ([`backend`]) and the
//! stdio protocol of the `diddy-backend` sidecar ([`protocol`]). No shell
//! dependency — the Electron shell spawns the sidecar (docs/rust-backend.md).

pub mod backend;
pub mod devices;
mod diag;
pub mod media;
pub mod rtc;
pub mod protocol;
