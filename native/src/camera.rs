use fdm_core::camera as orbit;

use crate::layout::scene;
use glam::DVec3;

pub(crate) use orbit::frame;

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

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn jitter(sample: u32, radius: f64, vertical: bool) -> f64 {
    orbit::jitter(sample, radius, vertical)
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn sample_weight(sample: u32) -> f64 {
    orbit::sample_weight(sample)
}

// Both dimensions are capped at 480, so they fit in one WASM return value.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn reflection_size(width: u32, height: u32, glass: bool) -> u32 {
    let [w, h] = orbit::reflection_size([width, height], glass);
    w | (h << 16)
}

// Each endpoint sweeps a circle. Include the bead width and both layer faces.
pub(crate) fn rotation_bounds(
    low: [f64; 3],
    high: [f64; 3],
    segments: &[[f32; 15]],
    look_inside: bool,
) -> [f64; 3] {
    let [cx, cy, cz] = [0, 1, 2].map(|i| (low[i] + high[i]) / 2.);
    let flat = high[2] - low[2] < 0.35 * (high[0] - low[0]).max(high[1] - low[1]);
    let el: f64 = if flat || look_inside { 38. } else { 22. };
    let (sin, cos) = el.to_radians().sin_cos();
    let (mut width, mut height) = (0_f64, 0_f64);
    for path in segments {
        for (point, section) in [(0, 6), (3, 13)] {
            let x = f64::from(path[point]) - cx;
            let y = f64::from(path[point + 1]) - cy;
            let z = f64::from(path[point + 2]) - cz;
            let radius = (x * x + y * y).sqrt() + f64::from(path[section]) / 2.;
            let vertical = z.abs().max((z - f64::from(path[section + 1])).abs());
            width = width.max(2. * radius);
            height = height.max(2. * (vertical * cos + radius * sin));
        }
    }
    [el, width, height]
}
