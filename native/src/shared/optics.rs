// Linear RGB Kubelka–Munk coefficients per millimetre.
#[derive(Clone, Copy, Default)]
pub struct Coefficients {
    pub absorption: [f64; 3],
    pub scattering: [f64; 3],
}

// Invert a 1 mm slab. Near white, use the pure scattering limit.
pub fn invert(reflectance: [f64; 3], transmission: [f64; 3], white_limit: f64) -> Coefficients {
    let mut result = Coefficients::default();
    for (i, (r, t)) in reflectance.into_iter().zip(transmission).enumerate() {
        let u = 1. - r * r;
        let b = ((u + u.hypot(2. * r * t)) / (2. * t)).max(1.).ln();
        result.absorption[i] = b * (1. - r) / (1. + r);
        result.scattering[i] = if u < white_limit {
            1. / t - 1.
        } else {
            2. * r * b / u
        };
    }
    result
}

// Transmission and reference are fractions. The reference fixes the dye
// calibration independently of the current transmission slider.
pub fn coefficients(
    pigment: [f64; 3],
    transmission: f64,
    reference: f64,
    scatter: [f64; 3],
    bubbles: f64,
    dye_floor: f64,
) -> Coefficients {
    let peak = pigment.into_iter().fold(1e-6, f64::max);
    let k = if reference > 0. && reference < 1. {
        -reference.max(1e-6).ln()
    } else {
        0.
    };
    let dye = pigment.map(|c| (c / peak).max(1e-6));
    let t = dye.map(|d| (transmission * d.max(dye_floor)).clamp(1e-6, 1.));
    let r = std::array::from_fn(|i| {
        let albedo = if k > 0. {
            pigment[i] * k / (k - dye[i].ln())
        } else {
            pigment[i]
        };
        let s = scatter[i];
        let odds = (1. - t[i]) * s + t[i] * (1. - albedo + s * albedo);
        (s * albedo / odds.max(1e-8)).min(1.)
    });
    let mut result = invert(r, t, 0.001);
    // Half of the light scattered by bubbles enters the opposite hemisphere.
    for s in &mut result.scattering {
        *s += 0.5 * bubbles;
    }
    result
}

// Weights can be thicknesses or normalized mixing ratios.
pub fn stack(parts: impl Iterator<Item = (f64, Coefficients)>) -> [f64; 3] {
    let mut total = Coefficients::default();
    for (weight, medium) in parts {
        for i in 0..3 {
            total.absorption[i] += weight * medium.absorption[i];
            total.scattering[i] += weight * medium.scattering[i];
        }
    }
    std::array::from_fn(|i| {
        let (k, s) = (total.absorption[i], total.scattering[i]);
        let den = k + s + (k * (k + 2. * s)).sqrt();
        if den > 0. { s / den } else { 1. }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bubbles_add_only_backscatter() {
        let slab = |bubbles| coefficients([0., 0.4, 1.], 0.5, 0.3, [1., 2., 3.], bubbles, 1e-6);
        let base = slab(0.);
        let bubbly = slab(0.8);
        assert_eq!(base.absorption, bubbly.absorption);
        assert_eq!(base.scattering.map(|s| s + 0.4), bubbly.scattering);
        assert_eq!(base.scattering[2], 1.);
        assert_eq!(base.scattering[0], 0.);
    }

    #[test]
    fn optical_depth_ratios_preserve_bulk_color() {
        let black = coefficients([0.; 3], 0., 0., [1.; 3], 0., 0.04);
        let white = coefficients([1.; 3], 0.5, 0., [1.; 3], 0., 0.04);
        let mix = |scale| stack([(scale, black), (3. * scale, white)].into_iter());
        assert_eq!(mix(1.), mix(0.25));
        assert!(mix(1.).iter().all(|c| *c > 0. && *c < 1.));
        assert_eq!(stack([(1., Coefficients::default())].into_iter()), [1.; 3]);
    }
}
