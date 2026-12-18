use crate::layout::scene;
use glam::DVec3;

// Preserve world-space pan and the shorter side when exporting another aspect ratio.
pub(crate) fn frame(
    [w, h]: [f64; 2],
    [width, height]: [f64; 2],
    [x, y]: [f64; 2],
    zoom: f64,
) -> [f64; 4] {
    let half = if h < 380. { 0.91 } else { 0.772 } / zoom;
    let horizontal = (width / height).max(1.);
    let vertical = (height / width).max(1.);
    [
        half * horizontal,
        half * vertical,
        x * (w / h).max(1.) / horizontal,
        y * (h / w).max(1.) / vertical,
    ]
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
    let (sa, ca) = az.to_radians().sin_cos();
    let (se, ce) = el.to_radians().sin_cos();
    let mut vector = |offset: usize, value: [f64; 4]| {
        data[offset..offset + 4].copy_from_slice(&value.map(|v| v as f32))
    };
    vector(scene::RIGHT, [-sa, ca, 0., span * half_width]);
    vector(scene::UP, [-ca * se, -sa * se, ce, span * half_height]);
    vector(scene::EYE, [ca * ce, sa * ce, se, span * 5.]);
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
