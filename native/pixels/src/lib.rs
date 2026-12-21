//! The daemon's pixel work, called from src/board/pixels.ts over a plain C interface (pointers into the module's
//! own memory): undo and choose PNG row filters, compare two screenshots, scale one down.
//!
//! `diff` is a port of pixelmatch 8 (ISC, Mapbox) with the options vibeboard uses: OKLab HyAB distance, anti-aliased
//! pixels left out, checkerboard blending. Its count decides whether a capture is a new version, so it must equal the
//! JavaScript one bit for bit: the two lookup tables are filled by JavaScript, and the cube root near black is
//! JavaScript's own (`cbrt`). test/unit/board/pixels.test.ts compares the two on random images.

use std::alloc::{alloc, dealloc, Layout};
use std::arch::wasm32::*;
use std::slice::{from_raw_parts, from_raw_parts_mut};

#[link(wasm_import_module = "env")]
extern "C" {
    fn cbrt(x: f64) -> f64;
}

const CBRT_N: usize = 4096;
const CBRT_EXACT: usize = 8;
const CACHE_BITS: u32 = 12;
const CACHE_SIZE: usize = 1 << CACHE_BITS;

/// sRGB byte to linear light, with a 257th entry to interpolate against; written by JavaScript.
static mut LIN: [f64; 257] = [0.0; 257];
/// The cube root over 0..1; written by JavaScript.
static mut CBRT: [f64; CBRT_N + 2] = [0.0; CBRT_N + 2];
static mut CACHE_KEYS: [u32; CACHE_SIZE] = [0; CACHE_SIZE];
static mut CACHE_VALUES: [[f64; 4]; CACHE_SIZE] = [[0.0; 4]; CACHE_SIZE];

#[no_mangle]
pub extern "C" fn lin_table() -> *mut f64 {
    &raw mut LIN as *mut f64
}

#[no_mangle]
pub extern "C" fn cbrt_table() -> *mut f64 {
    &raw mut CBRT as *mut f64
}

/// `size` bytes, or null when the memory cannot grow that far.
#[no_mangle]
pub extern "C" fn take(size: usize) -> *mut u8 {
    unsafe { alloc(Layout::from_size_align_unchecked(size.max(1), 16)) }
}

#[no_mangle]
pub unsafe extern "C" fn give(ptr: *mut u8, size: usize) {
    dealloc(ptr, Layout::from_size_align_unchecked(size.max(1), 16));
}

// ------------------------------------------------------------------ PNG rows

#[inline(always)]
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let (ia, ib, ic) = (a as i32, b as i32, c as i32);
    let pa = (ib - ic).abs();
    let pb = (ia - ic).abs();
    let pc = (ia + ib - 2 * ic).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// Undo one row's filter in place; `prev` is the row above (zeros for the first). False for an unknown filter.
#[inline(always)]
fn unfilter_row<const BPP: usize>(filter: u8, row: &mut [u8], prev: &[u8]) -> bool {
    match filter {
        0 => {}
        1 => {
            let mut left = [0u8; BPP];
            for px in row.chunks_exact_mut(BPP) {
                for i in 0..BPP {
                    left[i] = px[i].wrapping_add(left[i]);
                    px[i] = left[i];
                }
            }
        }
        2 => {
            for (x, up) in row.iter_mut().zip(prev) {
                *x = x.wrapping_add(*up);
            }
        }
        3 => {
            let mut left = [0u8; BPP];
            for (px, up) in row.chunks_exact_mut(BPP).zip(prev.chunks_exact(BPP)) {
                for i in 0..BPP {
                    left[i] = px[i].wrapping_add(((left[i] as u16 + up[i] as u16) >> 1) as u8);
                    px[i] = left[i];
                }
            }
        }
        4 => {
            let mut left = [0u8; BPP];
            let mut corner = [0u8; BPP];
            for (px, up) in row.chunks_exact_mut(BPP).zip(prev.chunks_exact(BPP)) {
                for i in 0..BPP {
                    left[i] = px[i].wrapping_add(paeth(left[i], up[i], corner[i]));
                    corner[i] = up[i];
                    px[i] = left[i];
                }
            }
        }
        _ => return false,
    }
    true
}

fn unfilter_all<const BPP: usize>(raw: &mut [u8], width: usize, height: usize, out: &mut [u8]) -> bool {
    let stride = width * BPP;
    let zeros = vec![0u8; stride];
    let mut above: &[u8] = &zeros;
    for (line, dst) in raw.chunks_exact_mut(stride + 1).zip(out.chunks_exact_mut(width * 4)).take(height) {
        let (filter, row) = line.split_at_mut(1);
        if !unfilter_row::<BPP>(filter[0], row, above) {
            return false;
        }
        if BPP == 4 {
            dst.copy_from_slice(row);
        } else {
            for (rgba, rgb) in dst.chunks_exact_mut(4).zip(row.chunks_exact(3)) {
                rgba[0] = rgb[0];
                rgba[1] = rgb[1];
                rgba[2] = rgb[2];
                rgba[3] = 255;
            }
        }
        above = row;
    }
    true
}

/// Inflated PNG rows (8 bits per channel, `channels` 3 or 4, each with its filter byte) to RGBA. 1 when done, 0 when a
/// row has an unknown filter.
#[no_mangle]
pub unsafe extern "C" fn unfilter(raw: *mut u8, width: usize, height: usize, channels: usize, out: *mut u8) -> u32 {
    let raw = from_raw_parts_mut(raw, (width * channels + 1) * height);
    let out = from_raw_parts_mut(out, width * height * 4);
    let ok = if channels == 4 { unfilter_all::<4>(raw, width, height, out) } else { unfilter_all::<3>(raw, width, height, out) };
    ok as u32
}

/// 1 when every pixel is opaque (the PNG can leave the alpha channel out).
#[no_mangle]
pub unsafe extern "C" fn opaque(img: *const u8, len: usize) -> u32 {
    from_raw_parts(img, len * 4).chunks(4096).all(|c| c.chunks_exact(4).fold(255u8, |acc, px| acc & px[3]) == 255) as u32
}

/// RGBA to PNG rows ready to deflate, each with the cheapest of the none, sub, up and Paeth filters (least sum of
/// absolute differences). `out` holds (width * channels + 1) * height bytes.
#[no_mangle]
pub unsafe extern "C" fn filter(img: *const u8, width: usize, height: usize, channels: usize, out: *mut u8) {
    let img = from_raw_parts(img, width * height * 4);
    let stride = width * channels;
    let out = from_raw_parts_mut(out, (stride + 1) * height);
    let mut above = vec![0u8; stride];
    let mut row = vec![0u8; stride];
    let mut tries = [vec![0u8; stride], vec![0u8; stride], vec![0u8; stride]];
    for (src, dst) in img.chunks_exact(width * 4).zip(out.chunks_exact_mut(stride + 1)) {
        if channels == 4 {
            row.copy_from_slice(src);
        } else {
            for (rgb, rgba) in row.chunks_exact_mut(3).zip(src.chunks_exact(4)) {
                rgb.copy_from_slice(&rgba[..3]);
            }
        }
        let cost = |bytes: &[u8]| bytes.iter().map(|b| (*b as i8).unsigned_abs() as u32).sum::<u32>();
        // Screens are mostly flat: a row equal to the one above is all zeros under "up", and nothing beats that.
        if row == above {
            dst.fill(0);
            dst[0] = 2;
            continue;
        }
        for i in 0..stride {
            let a = if i >= channels { row[i - channels] } else { 0 };
            let c = if i >= channels { above[i - channels] } else { 0 };
            tries[0][i] = row[i].wrapping_sub(a);
            tries[1][i] = row[i].wrapping_sub(above[i]);
            tries[2][i] = row[i].wrapping_sub(paeth(a, above[i], c));
        }
        let costs = [cost(&row), cost(&tries[0]), cost(&tries[1]), cost(&tries[2])];
        let best = (0..4).min_by_key(|i| costs[*i]).unwrap_or(0);
        dst[0] = [0, 1, 2, 4][best];
        dst[1..].copy_from_slice(if best == 0 { &row } else { &tries[best - 1] });
        std::mem::swap(&mut above, &mut row);
    }
}

// ------------------------------------------------------------------ scale

/// Box filter by a whole factor, rounded half up; what is left over at the right and bottom edges is dropped. `out`
/// holds max(1, width / factor) * max(1, height / factor) RGBA pixels.
#[no_mangle]
pub unsafe extern "C" fn downscale(img: *const u8, width: usize, height: usize, factor: usize, out: *mut u8) {
    let (w, h) = ((width / factor).max(1), (height / factor).max(1));
    let img = from_raw_parts(img, width * height * 4);
    let out = from_raw_parts_mut(out, w * h * 4);
    // An image narrower or shorter than the factor averages the pixels it has.
    let (fx, fy) = (factor.min(width), factor.min(height));
    let n = (fx * fy) as u32;
    let mut sums = vec![0u32; w * 4];
    for y in 0..h {
        sums.fill(0);
        for dy in 0..fy {
            let row = &img[(y * factor + dy) * width * 4..][..width * 4];
            for (sum, block) in sums.chunks_exact_mut(4).zip(row.chunks(factor * 4)) {
                for px in block.chunks_exact(4).take(fx) {
                    for c in 0..4 {
                        sum[c] += px[c] as u32;
                    }
                }
            }
        }
        for (o, s) in out[y * w * 4..][..w * 4].iter_mut().zip(&sums) {
            *o = ((2 * s + n) / (2 * n)) as u8;
        }
    }
}

// ------------------------------------------------------------------ diff

struct Image<'a> {
    bytes: &'a [u8],
    px: &'a [u32],
}

#[inline(always)]
unsafe fn lin(x: f64) -> f64 {
    let i = x as usize;
    let table = &*(&raw const LIN);
    table[i] + (table[i + 1] - table[i]) * (x - i as f64)
}

#[inline(always)]
unsafe fn cube_root(x: f64) -> f64 {
    let t = x * CBRT_N as f64;
    let i = t as usize;
    if i < CBRT_EXACT {
        return cbrt(x);
    }
    let table = &*(&raw const CBRT);
    table[i] + (table[i + 1] - table[i]) * (t - i as f64)
}

const K1: f64 = 0.206;
const K2: f64 = 0.03;
const K3: f64 = (1.0 + K1) / (1.0 + K2);

#[inline(always)]
fn lightness(l: f64, m: f64, s: f64) -> f64 {
    let big = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    let x = K3 * big - K1;
    0.5 * (x + (x * x + 4.0 * K2 * K3 * big).sqrt())
}

/// Cube-rooted LMS and the toe-corrected lightness of a linear colour.
#[inline(always)]
unsafe fn lms(r: f64, g: f64, b: f64) -> [f64; 4] {
    let l = cube_root(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    let m = cube_root(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    let s = cube_root(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    [l, m, s, lightness(l, m, s)]
}

#[inline(always)]
unsafe fn opaque_lms(px: u32) -> [f64; 4] {
    let (r, g, b) = (px & 255, (px >> 8) & 255, (px >> 16) & 255);
    let key = (r << 16) | (g << 8) | b;
    let slot = (key.wrapping_mul(0x9e3779b1) >> (32 - CACHE_BITS)) as usize;
    let keys = &mut *(&raw mut CACHE_KEYS);
    let values = &mut *(&raw mut CACHE_VALUES);
    if keys[slot] != key + 1 {
        let table = &*(&raw const LIN);
        values[slot] = lms(table[r as usize], table[g as usize], table[b as usize]);
        keys[slot] = key + 1;
    }
    values[slot]
}

/// Whether two different pixels are further apart than `max`: 0 when not, else 1, or -1 when the second is darker.
#[inline(always)]
unsafe fn colour_delta(p1: u32, p2: u32, index: usize, max: f64) -> i32 {
    let (one, two) = if p1 >> 24 == 255 && p2 >> 24 == 255 {
        (opaque_lms(p1), opaque_lms(p2))
    } else {
        // See-through pixels are blended over one of 8 backgrounds picked by a hash of their place.
        let h = (index as u32).wrapping_mul(0x9e3779b1);
        let back = [48 + 159 * (h >> 31), 48 + 159 * ((h >> 30) & 1), 48 + 159 * ((h >> 29) & 1)];
        let blend = |px: u32| {
            let a = px >> 24;
            let c = |i: usize| lin((((px >> (8 * i)) & 255) * a + back[i] * (255 - a)) as f64 / 255.0);
            lms(c(0), c(1), c(2))
        };
        (blend(p1), blend(p2))
    };
    let dl = one[3] - two[3];
    let rest = max - dl.abs();
    if rest >= 0.0 {
        let (l, m, s) = (one[0] - two[0], one[1] - two[1], one[2] - two[2]);
        let da = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
        let db = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
        if da * da + db * db <= rest * rest {
            return 0;
        }
    }
    if dl > 0.0 {
        -1
    } else {
        1
    }
}

#[inline(always)]
fn brightness_delta(p1: u32, p2: u32) -> f64 {
    if p1 == p2 {
        return 0.0;
    }
    let ch = |p: u32, i: u32| ((p >> (8 * i)) & 255) as f64;
    let (a1, a2) = (ch(p1, 3), ch(p2, 3));
    let (mut r, mut g, mut b) = (ch(p1, 0) - ch(p2, 0), ch(p1, 1) - ch(p2, 1), ch(p1, 2) - ch(p2, 2));
    let da = a1 - a2;
    if a1 < 255.0 || a2 < 255.0 {
        r = (ch(p1, 0) * a1 - ch(p2, 0) * a2 - 255.0 * da) / 255.0;
        g = (ch(p1, 1) * a1 - ch(p2, 1) * a2 - 255.0 * da) / 255.0;
        b = (ch(p1, 2) * a1 - ch(p2, 2) * a2 - 255.0 * da) / 255.0;
        let d = r * 0.29889531 + g * 0.58662247 + b * 0.11448223;
        return if d == 0.0 && da != 0.0 { da / 2.0 } else { d };
    }
    r * 0.29889531 + g * 0.58662247 + b * 0.11448223
}

/// The neighbourhood of a pixel, clipped to the image: x0, y0, x2, y2, and whether it touches an edge.
#[inline(always)]
fn around(x: usize, y: usize, w: usize, h: usize) -> (usize, usize, usize, usize, bool) {
    let (x0, y0) = (x.saturating_sub(1), y.saturating_sub(1));
    let (x2, y2) = ((x + 1).min(w - 1), (y + 1).min(h - 1));
    (x0, y0, x2, y2, x == x0 || x == x2 || y == y0 || y == y2)
}

/// Whether a pixel has 3 or more neighbours of its own colour (an edge counts as one).
#[inline(always)]
fn many_siblings(img: &[u32], x: usize, y: usize, w: usize, h: usize) -> bool {
    let (x0, y0, x2, y2, edge) = around(x, y, w, h);
    let value = img[y * w + x];
    let mut same = edge as u32;
    for ny in y0..=y2 {
        for nx in x0..=x2 {
            same += ((nx != x || ny != y) && img[ny * w + nx] == value) as u32;
        }
    }
    same > 2
}

/// Whether a pixel is likely part of anti-aliasing (Vysniauskas 2009). Columns first, as pixelmatch: the first of equal
/// extremes counts.
fn antialiased(img: &[u32], other: &[u32], x: usize, y: usize, w: usize, h: usize) -> bool {
    let (x0, y0, x2, y2, edge) = around(x, y, w, h);
    let centre = img[y * w + x];
    let mut same = edge as u32;
    let (mut min, mut max) = (0.0, 0.0);
    let (mut darkest, mut brightest) = ((0, 0), (0, 0));
    for nx in x0..=x2 {
        for ny in y0..=y2 {
            if nx == x && ny == y {
                continue;
            }
            let delta = brightness_delta(centre, img[ny * w + nx]);
            if delta == 0.0 {
                same += 1;
                if same > 2 {
                    return false;
                }
            } else if delta < min {
                min = delta;
                darkest = (nx, ny);
            } else if delta > max {
                max = delta;
                brightest = (nx, ny);
            }
        }
    }
    if min == 0.0 || max == 0.0 {
        return false;
    }
    let both = |(px, py): (usize, usize)| many_siblings(img, px, py, w, h) && many_siblings(other, px, py, w, h);
    both(darkest) || both(brightest)
}

#[inline(always)]
fn grey(out: &mut [u8], i: usize, img: &[u8], alpha: f64) {
    let p = i * 4;
    let luma = img[p] as f64 * 0.29889531 + img[p + 1] as f64 * 0.58662247 + img[p + 2] as f64 * 0.11448223;
    let v = (255.0 + (luma - 255.0) * alpha * img[p + 3] as f64 / 255.0) as u8;
    out[p..p + 4].copy_from_slice(&[v, v, v, 255]);
}

/// How many pixels of `b` differ from `a` (RGBA, 16-byte aligned, both width x height). `mask` (may be null): one byte
/// per pixel, non-zero is ignored. `out` (may be null): the diff picture, differing pixels red, anti-aliased ones
/// yellow, the rest a pale grey copy of `a`.
#[no_mangle]
pub unsafe extern "C" fn diff(a: *const u8, b: *const u8, mask: *const u8, out: *mut u8, width: usize, height: usize, threshold: f64, alpha: f64) -> u32 {
    let len = width * height;
    let one = Image { bytes: from_raw_parts(a, len * 4), px: from_raw_parts(a as *const u32, len) };
    let two = Image { bytes: from_raw_parts(b, len * 4), px: from_raw_parts(b as *const u32, len) };
    let mask = if mask.is_null() { None } else { Some(from_raw_parts(mask, len)) };
    let mut out = if out.is_null() { None } else { Some(from_raw_parts_mut(out, len * 4)) };
    let _ = two.bytes;
    let mut count = 0;
    let mut i = 0;
    while i < len {
        // Most of two screenshots is equal: skip it 16 pixels at a time.
        if out.is_none() && i + 16 <= len {
            let (pa, pb) = (a.add(i * 4) as *const v128, b.add(i * 4) as *const v128);
            let mut differs = v128_xor(v128_load(pa), v128_load(pb));
            for k in 1..4 {
                differs = v128_or(differs, v128_xor(v128_load(pa.add(k)), v128_load(pb.add(k))));
            }
            if !v128_any_true(differs) {
                i += 16;
                continue;
            }
        }
        let end = if out.is_none() { (i + 16).min(len) } else { len };
        while i < end {
            let (p1, p2) = (one.px[i], two.px[i]);
            let ignored = mask.is_some_and(|m| m[i] != 0);
            let delta = if p1 == p2 || ignored { 0 } else { colour_delta(p1, p2, i, threshold) };
            if delta == 0 {
                if let Some(out) = out.as_deref_mut() {
                    grey(out, i, one.bytes, alpha);
                }
            } else {
                let (x, y) = (i % width, i / width);
                let soft = antialiased(one.px, two.px, x, y, width, height) || antialiased(two.px, one.px, x, y, width, height);
                if let Some(out) = out.as_deref_mut() {
                    out[i * 4..i * 4 + 4].copy_from_slice(if soft { &[255, 255, 0, 255] } else { &[255, 0, 0, 255] });
                }
                count += !soft as u32;
            }
            i += 1;
        }
    }
    count
}
