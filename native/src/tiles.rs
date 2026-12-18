// depthSlope probes twice the largest fitted radius (18 + 2 * 6 pixels).
pub(crate) const BORDER: u32 = 64;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Tile {
    pub origin: [u32; 2],
    pub extent: [u32; 2],
    pub crop: [u32; 2],
    pub size: [u32; 2],
}

// Keep a constant render target size even at the far edges, sliding the
// last tile inward so that derivatives never sample beyond the real image.
pub(crate) fn plan(width: u32, height: u32, edge: u32) -> impl Iterator<Item = Tile> {
    fn axis(length: u32, edge: u32) -> impl Iterator<Item = [u32; 4]> + Clone {
        let span = length.div_ceil(length.div_ceil(edge));
        let extent = length.min(span + 2 * BORDER);
        (0..length).step_by(span as usize).map(move |start| {
            let origin = start.saturating_sub(BORDER).min(length - extent);
            [origin, extent, start - origin, span.min(length - start)]
        })
    }
    axis(height, edge).flat_map(move |[y, h, dy, rows]| {
        axis(width, edge).map(move |[x, w, dx, cols]| Tile {
            origin: [x, y],
            extent: [w, h],
            crop: [dx, dy],
            size: [cols, rows],
        })
    })
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn png_tiles(width: u32, height: u32) -> *const u32 {
    use std::cell::RefCell;
    thread_local! {static TILES: RefCell<Vec<u32>> = const {RefCell::new(Vec::new())};}
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) {
        return std::ptr::null();
    }
    TILES.with_borrow_mut(|out| {
        out.clear();
        out.push(0);
        for tile in plan(width, height, 2048) {
            out.extend(tile.origin);
            out.extend(tile.extent);
            out.extend(tile.crop);
            out.extend(tile.size);
        }
        out[0] = (out.len() / 8) as u32;
        out.as_ptr()
    })
}

#[test]
fn tiles_cover_odd_images_once_with_matching_borders() {
    for (w, h) in [(1, 1), (253, 507), (887, 513), (1201, 1)] {
        let mut hits = vec![0; (w * h) as usize];
        for t in plan(w, h, 256) {
            for (axis, l) in [w, h].into_iter().enumerate() {
                assert!(t.extent[axis] <= 256 + 2 * BORDER);
                assert!(t.origin[axis] == 0 || t.crop[axis] >= BORDER);
                assert!(
                    t.origin[axis] + t.extent[axis] == l
                        || t.crop[axis] + t.size[axis] + BORDER <= t.extent[axis]
                );
            }
            let x = t.origin[0] + t.crop[0];
            let y = t.origin[1] + t.crop[1];
            for row in y..y + t.size[1] {
                for col in x..x + t.size[0] {
                    hits[(row * w + col) as usize] += 1;
                }
            }
        }
        assert!(hits.iter().all(|&n| n == 1));
    }
}
