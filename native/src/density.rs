//! Storage shared by the browser and native density passes.
use glam::DVec3;

pub const GRID: u32 = 160;

#[derive(Clone, Copy, PartialEq)]
pub struct Layout {
    pub cells: [u32; 3],
    pub pitch: f64,
    pub words: u32,
}

impl Layout {
    pub fn same_grid(self, other: Self) -> bool {
        self.cells == other.cells && self.pitch == other.pitch
    }

    pub fn new(extent: DVec3, transmitting: bool, columns: u32, single: bool) -> Self {
        let extent = extent.max(DVec3::ONE);
        let pitch = extent.max_element() / f64::from(GRID);
        // Opaque surfaces only need two guard cells per side and one for rounding.
        let cells = if transmitting {
            [GRID; 3]
        } else {
            extent
                .to_array()
                .map(|n| ((n / pitch).ceil() as u32).min(GRID) + 5)
        };
        let planes = if single && columns == 0 { 1 } else { 2 };
        // ColorMix reuses the deposit buffer for twelve packed layers per column.
        let words = (planes * cells.iter().product::<u32>()).max(12 * columns * columns);
        Self {
            cells,
            pitch,
            words,
        }
    }
}

#[test]
fn thin_grid_preserves_guard_cells_and_column_storage() {
    let extent = DVec3::new(80., 41.1, 1.);
    let flat = Layout::new(extent, false, 0, true);
    assert_eq!(flat.cells, [165, 88, 7]);
    assert_eq!(flat.words, 165 * 88 * 7);
    assert_eq!(Layout::new(extent, false, 768, false).words, 12 * 768 * 768);
    assert_eq!(Layout::new(extent, true, 0, false).cells, [160; 3]);
}
