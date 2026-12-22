/// Balance the last strip with its neighbours. Both arguments must be positive.
pub fn span(length: u32, edge: u32) -> u32 {
    length.div_ceil(length.div_ceil(edge))
}

#[derive(Clone, Copy, Debug)]
pub struct Tile {
    pub origin: [u32; 2],
    pub extent: [u32; 2],
    pub crop: [u32; 2],
    pub size: [u32; 2],
}

// Keep a constant render target size even at the far edges, sliding the
// last tile inward so that derivatives never sample beyond the real image.
pub fn plan(width: u32, height: u32, edge: u32, border: u32) -> impl Iterator<Item = Tile> {
    fn axis(length: u32, edge: u32, border: u32) -> impl Iterator<Item = [u32; 4]> + Clone {
        let span = span(length, edge);
        let extent = length.min(span.saturating_add(border.saturating_mul(2)));
        (0..length).step_by(span as usize).map(move |start| {
            let origin = start.saturating_sub(border).min(length - extent);
            [origin, extent, start - origin, span.min(length - start)]
        })
    }
    axis(height, edge, border).flat_map(move |[y, h, dy, rows]| {
        axis(width, edge, border).map(move |[x, w, dx, cols]| Tile {
            origin: [x, y],
            extent: [w, h],
            crop: [dx, dy],
            size: [cols, rows],
        })
    })
}

#[test]
fn tiles_cover_odd_images_once_with_matching_borders() {
    const BORDER: u32 = 64;
    for (w, h) in [(1, 1), (253, 507), (887, 513), (1201, 1)] {
        let mut hits = vec![0; (w * h) as usize];
        for t in plan(w, h, 256, BORDER) {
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
