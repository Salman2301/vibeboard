#!/bin/sh
# Build native/pixels into src/board/pixels.wasm. Needs Rust with the wasm32-unknown-unknown target
# (rustup target add wasm32-unknown-unknown). Commit the result.
set -e
cd "$(dirname "$0")"
RUSTFLAGS="-C target-feature=+simd128,+bulk-memory --remap-path-prefix=$PWD=pixels" cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/vibeboard_pixels.wasm ../../src/board/pixels.wasm
ls -l ../../src/board/pixels.wasm
