// depthSlope probes twice the largest fitted radius (18 + 2 * 6 pixels).
pub(crate) const BORDER: u32 = 64;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use fdm_core::tiles::Tile;

pub(crate) fn plan(
    width: u32,
    height: u32,
    edge: u32,
) -> impl Iterator<Item = fdm_core::tiles::Tile> {
    fdm_core::tiles::plan(width, height, edge, BORDER)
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
