use crate::layout::medium;
// Invert the Kubelka–Munk slab at 1 mm using linear swatch reflectance.
// Layout matches Medium in scene.wgsl.
pub(crate) fn medium(
    rgb: [u8; 3],
    clear: f64,
    reference: f64,
    scatter: f64,
) -> [f64; medium::FLOATS] {
    let pigment = rgb.map(|c| {
        let c = c as f64 / 255.;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    });
    let peak = pigment.into_iter().fold(1e-6, f64::max);
    let k = if reference > 0. && reference < 100. {
        -(reference / 100.).ln()
    } else {
        0.
    };
    let mut out = [0.; medium::FLOATS];
    for (i, c) in pigment.into_iter().enumerate() {
        let dye = (c / peak).max(1e-6);
        let albedo = if k > 0. { c * k / (k - dye.ln()) } else { c };
        let t = (clear / 100. * if k > 0. { dye } else { dye.max(0.04) }).max(1e-6);
        let r = (scatter * albedo / (scatter + t * (1. - albedo) * (1. - scatter))).min(1.);
        let u = 1. - r * r;
        let b = ((u + u.hypot(2. * r * t)) / (2. * t)).max(1.).ln();
        out[medium::ABSORPTION + i] = b * (1. - r) / (1. + r);
        out[medium::SCATTERING + i] = if u < 0.001 {
            1. / t - 1.
        } else {
            2. * r * b / u
        };
    }
    out[medium::BLEND_TRANSMISSION] = clear / 100.;
    out[medium::SCATTER_PER_MM] = if reference > 0. { scatter } else { 0. };
    out
}

// Each physical medium uses the same eight floats as the WGSL scene buffer.
pub(crate) fn stack(parts: impl Iterator<Item = (f64, [f32; medium::FLOATS])>) -> [f32; 3] {
    let mut absorption = [0.; 3];
    let mut scatter = [0.; 3];
    for (ratio, medium) in parts {
        for c in 0..3 {
            absorption[c] += ratio * medium[medium::ABSORPTION + c] as f64;
            scatter[c] += ratio * medium[medium::SCATTERING + c] as f64;
        }
    }
    std::array::from_fn(|c| {
        let (k, s) = (absorption[c], scatter[c]);
        let den = k + s + (k * (k + 2. * s)).sqrt();
        if den > 0. { (s / den) as f32 } else { 1. }
    })
}
