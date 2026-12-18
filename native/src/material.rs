// Invert the Kubelka–Munk slab at 1 mm using linear swatch reflectance.
// Layout matches Medium in scene.wgsl.
pub(crate) fn medium(rgb: [u8; 3], clear: f64, reference: f64, scatter: f64) -> [f64; 8] {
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
    let mut out = [0.; 8];
    for (i, c) in pigment.into_iter().enumerate() {
        let dye = (c / peak).max(1e-6);
        let albedo = if k > 0. { c * k / (k - dye.ln()) } else { c };
        let t = (clear / 100. * if k > 0. { dye } else { dye.max(0.04) }).max(1e-6);
        let r = (scatter * albedo / (scatter + t * (1. - albedo) * (1. - scatter))).min(1.);
        let u = 1. - r * r;
        let b = ((u + u.hypot(2. * r * t)) / (2. * t)).max(1.).ln();
        out[i] = b * (1. - r) / (1. + r);
        out[i + 4] = if u < 0.001 {
            1. / t - 1.
        } else {
            2. * r * b / u
        };
    }
    out[3] = clear / 100.;
    out[7] = if reference > 0. { scatter } else { 0. };
    out
}
