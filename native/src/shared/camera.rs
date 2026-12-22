// Right, up and eye directions for a Z-up orbit, with angles in degrees.
pub fn axes(azimuth: f64, elevation: f64) -> [[f64; 3]; 3] {
    let (sa, ca) = azimuth.to_radians().sin_cos();
    let (se, ce) = elevation.to_radians().sin_cos();
    [
        [-sa, ca, 0.],
        [-ca * se, -sa * se, ce],
        [ca * ce, sa * ce, se],
    ]
}

// Orthographic half-extents with the shorter side fixed across aspect ratios.
pub fn extent([width, height]: [f64; 2], half: f64, zoom: f64) -> [f64; 2] {
    let short = half / zoom;
    [
        short * (width / height).max(1.),
        short * (height / width).max(1.),
    ]
}

/// Downsample floor reflections by four for glass and eight for paper.
/// Cap the long edge while keeping partial pixels on the short edge.
pub fn reflection_size(size: [u32; 2], glass: bool) -> [u32; 2] {
    let divisor = if glass { 4 } else { 8 };
    let longest = size[0].max(size[1]).max(1920);
    size.map(|n| (u64::from(n) * (1920 / divisor)).div_ceil(u64::from(longest)) as u32)
}

// Both dimensions are capped at 480, so they fit in one WASM return value.
#[cfg(target_arch = "wasm32")]
#[unsafe(export_name = "reflection_size")]
pub extern "C" fn packed_reflection_size(width: u32, height: u32, glass: bool) -> u32 {
    let [w, h] = reflection_size([width, height], glass);
    w | (h << 16)
}

// Preserve world-space pan and the shorter side when exporting another aspect ratio.
pub fn frame(viewport: [f64; 2], output: [f64; 2], [x, y]: [f64; 2], zoom: f64) -> [f64; 4] {
    let half = if viewport[1] < 380. { 0.91 } else { 0.772 };
    let [w, h] = extent(output, half, zoom);
    let [source_x, source_y] = extent(viewport, 1., 1.);
    let [target_x, target_y] = extent(output, 1., 1.);
    [w, h, x * source_x / target_x, y * source_y / target_y]
}

// The browser and the embedded page both call this with CSS viewport dimensions.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn fit_zoom(span: f64, width: f64, height: f64, w: f64, h: f64) -> f64 {
    if w <= 0. || h <= 0. || width <= 0. || height <= 0. {
        return 1.;
    }
    let [x, y, _, _] = frame([w, h], [w, h], [0.; 2], 1.);
    let fill = if h < 450. { 0.76 } else { 0.82 };
    (fill * 2. * span.max(1.) * (x / width).min(y / height)).clamp(0.25, 15.)
}

// Center sample zero, then use the base-2 and base-3 Halton sequences in pixel units.
pub fn jitter(mut sample: u32, radius: f64, vertical: bool) -> f64 {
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

/// Running average in linear light. The first sample replaces any old frame.
pub fn sample_weight(index: u32) -> f64 {
    1. / (f64::from(index) + 1.)
}

/// Offsets in output pixels for the standard still filter.
pub fn still_offset(index: u32) -> [f64; 2] {
    [false, true].map(|vertical| jitter(index, 0.75, vertical))
}

#[cfg(test)]
mod tests {
    use super::*;
    use glam::DVec3;

    #[test]
    fn floor_reflections_keep_the_same_budget_in_portrait() {
        assert_eq!(reflection_size([720, 481], false), [90, 61]);
        assert_eq!(reflection_size([2160, 3840], true), [270, 480]);
        assert_eq!(reflection_size([3840, 2160], false), [240, 135]);
    }

    #[test]
    fn orbit_keeps_a_right_handed_frame_at_the_poles() {
        assert_eq!(axes(0., 0.), [[0., 1., 0.], [0., 0., 1.], [1., 0., 0.]]);
        for el in [-90., -37., 0., 60., 90.] {
            let [right, up, eye] = axes(-128., el).map(DVec3::from_array);
            assert!(right.cross(up).abs_diff_eq(eye, 1e-14));
            assert!((eye.length() - 1.).abs() < 1e-14);
        }
    }

    #[test]
    fn zoom_scales_both_sides_with_the_same_pixel_pitch() {
        assert_eq!(extent([480., 320.], 1., 2.), [0.75, 0.5]);
        assert_eq!(extent([320., 480.], 1., 2.), [0.5, 0.75]);
        assert_eq!(extent([320., 320.], 0.71, 1.), [0.71; 2]);
    }

    #[test]
    fn still_samples_start_centered_and_follow_halton_offsets() {
        assert_eq!(still_offset(0), [0.; 2]);
        assert_eq!(still_offset(1)[0], 0.);
        assert!((still_offset(1)[1] + 0.25).abs() < 1e-12);
        assert_eq!(still_offset(2)[0], -0.375);
        assert!((still_offset(2)[1] - 0.25).abs() < 1e-12);
    }

    #[test]
    fn repeated_blends_give_each_sample_equal_weight() {
        let mut mean = -1.;
        for index in 0..256 {
            let value = f64::from(index);
            mean += (value - mean) * sample_weight(index);
            assert!((mean - value / 2.).abs() < 1e-12);
            assert!(still_offset(index).iter().all(|v| v.abs() <= 0.75));
            assert_eq!(jitter(index, 0., true), 0.);
        }
    }
}
