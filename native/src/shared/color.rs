// IEC sRGB transfer function for normalized channels.
pub fn srgb_to_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

#[test]
fn transfer_curve_switches_between_byte_values_ten_and_eleven() {
    for (input, expected) in [
        (0., 0.),
        (10. / 255., 0.003035269835488375),
        (0.04045, 0.04045 / 12.92),
        (11. / 255., 0.003346535763899161),
        (1., 1.),
    ] {
        assert!((srgb_to_linear(input) - expected).abs() < 1e-15);
    }
}
