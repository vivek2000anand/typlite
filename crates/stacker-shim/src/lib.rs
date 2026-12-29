//! Pure-Rust shim for `stacker` when building with stock `x86_64-pc-windows-gnu`
//! without an external MinGW C/ASM toolchain.
//!
//! `typlite` executes all Typst compilation on a dedicated worker thread with a
//! 64 MiB reserved OS stack, which exceeds Typst's internal call-depth limit by
//! more than an order of magnitude.

#[inline]
pub fn maybe_grow<R, F: FnOnce() -> R>(_red_zone: usize, _stack_size: usize, callback: F) -> R {
    callback()
}

#[inline]
pub fn grow<R, F: FnOnce() -> R>(_stack_size: usize, callback: F) -> R {
    callback()
}

#[inline]
pub fn remaining_stack() -> Option<usize> {
    // Report generous headroom since compilation runs on a 64 MiB stack.
    Some(16 * 1024 * 1024)
}
