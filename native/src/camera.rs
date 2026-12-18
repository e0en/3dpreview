use fdm_core::camera as orbit;

use crate::layout::scene;
use glam::DVec3;

// Preserve world-space pan and the shorter side when exporting another aspect ratio.
pub(crate) fn frame(viewport: [f64; 2], output: [f64; 2], [x, y]: [f64; 2], zoom: f64) -> [f64; 4] {
    let half = if viewport[1] < 380. { 0.91 } else { 0.772 };
    let [w, h] = orbit::extent(output, half, zoom);
    let [source_x, source_y] = orbit::extent(viewport, 1., 1.);
    let [target_x, target_y] = orbit::extent(output, 1., 1.);
    [w, h, x * source_x / target_x, y * source_y / target_y]
}

pub(crate) fn write(
    data: &mut [f32],
    [az, el]: [f64; 2],
    [half_width, half_height, x, y]: [f64; 4],
    low: DVec3,
    high: DVec3,
    grid: u32,
    column_width: u32,
) {
    let [cx, cy, cz] = ((high + low) * 0.5).to_array();
    let extent = (high - low).max(DVec3::ONE);
    let span = extent.max_element();
    let [right, up, eye] = orbit::axes(az, el);
    let mut vector = |offset: usize, value: [f64; 4]| {
        data[offset..offset + 4].copy_from_slice(&value.map(|v| v as f32))
    };
    let axis = |[x, y, z]: [f64; 3], scale| [x, y, z, span * scale];
    vector(scene::RIGHT, axis(right, half_width));
    vector(scene::UP, axis(up, half_height));
    vector(scene::EYE, axis(eye, 5.));
    vector(scene::CENTER, [cx, cy, cz, (span + 4.) / (grid - 6) as f64]);
    data[scene::PAN..scene::PAN + 2].copy_from_slice(&[x as f32, y as f32]);
    data[scene::HALF_XY..scene::HALF_XY + 2]
        .copy_from_slice(&[(extent.x * 0.5) as f32, (extent.y * 0.5) as f32]);
    data[scene::SIZE + 2] = (extent.z * 0.5) as f32;
    data[scene::SIZE + 3] = grid as f32;
    if column_width > 0 {
        data[scene::COLUMN_EXTENT] =
            (extent.x.max(extent.y) + 2.).max(column_width as f64 * 0.08) as f32;
        data[scene::COLUMN_STEP] = (extent.z / 262142.).max(0.001) as f32;
    } else {
        data[scene::COLUMN_EXTENT] = 0.;
        data[scene::COLUMN_STEP] = 0.;
    }
}

// Center sample zero, then use the base-2 and base-3 Halton sequences in pixel units.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn jitter(mut sample: u32, radius: f64, vertical: bool) -> f64 {
    if sample == 0 {
        return 0.;
    }
    let base = if vertical { 3 } else { 2 };
    let mut weight = 1.;
    let mut value = 0.;
    while sample > 0 {
        weight /= f64::from(base);
        value += weight * f64::from(sample % base);
        sample /= base;
    }
    (value - 0.5) * 2. * radius
}

#[test]
fn still_samples_start_centered_and_follow_halton_offsets() {
    let offset = |i| [false, true].map(|vertical| jitter(i, 0.75, vertical));
    assert_eq!(offset(0), [0.; 2]);
    assert_eq!(offset(1)[0], 0.);
    assert!((offset(1)[1] + 0.25).abs() < 1e-12);
    assert_eq!(offset(2)[0], -0.375);
    assert!((offset(2)[1] - 0.25).abs() < 1e-12);
}
