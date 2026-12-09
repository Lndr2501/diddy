//! Diddy's shared Rust core: the matrix-rust-sdk backend ([`backend`]) and the
//! stdio protocol of the `diddy-backend` sidecar ([`protocol`]). No shell
//! dependency — the Electron shell spawns the sidecar (docs/rust-backend.md).

mod account;
mod account_settings;
pub mod backend;
mod command_error;
pub mod devices;
mod directory;
mod diag;
pub mod media;
mod moderation;
mod presence;
mod room_tools;
pub mod rtc;
pub mod protocol;
mod threads;
pub use command_error::{ApiFailure, CommandError};
