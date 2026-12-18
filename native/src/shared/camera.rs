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

#[cfg(test)]
mod tests {
    use super::*;
    use glam::DVec3;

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
}
