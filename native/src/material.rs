use crate::{color::srgb_to_linear, layout::medium, optics};

// Convert the editor's percentages to fractions and pack Medium for scene.wgsl.
pub(crate) fn medium(
    rgb: [u8; 3],
    clear: f64,
    reference: f64,
    scatter: f64,
) -> [f64; medium::FLOATS] {
    let pigment = rgb.map(|c| srgb_to_linear(f64::from(c) / 255.));
    let transmission = clear / 100.;
    // Uncalibrated display colors can clip channels that still transmit light.
    let dye_floor = if reference > 0. && reference < 100. {
        1e-6
    } else {
        0.04
    };
    let coefficients = optics::coefficients(
        pigment,
        transmission,
        reference / 100.,
        [scatter; 3],
        0.,
        dye_floor,
    );
    let mut out = [0.; medium::FLOATS];
    out[medium::ABSORPTION..medium::ABSORPTION + 3].copy_from_slice(&coefficients.absorption);
    out[medium::SCATTERING..medium::SCATTERING + 3].copy_from_slice(&coefficients.scattering);
    out[medium::BLEND_TRANSMISSION] = transmission;
    out[medium::SCATTER_PER_MM] = if reference > 0. { scatter } else { 0. };
    out
}

pub(crate) fn stack(parts: impl Iterator<Item = (f64, [f32; medium::FLOATS])>) -> [f32; 3] {
    optics::stack(parts.map(|(ratio, data)| {
        let channels = |offset: usize| std::array::from_fn(|i| f64::from(data[offset + i]));
        let coefficients = optics::Coefficients {
            absorption: channels(medium::ABSORPTION),
            scattering: channels(medium::SCATTERING),
        };
        (ratio, coefficients)
    }))
    .map(|c| c as f32)
}
