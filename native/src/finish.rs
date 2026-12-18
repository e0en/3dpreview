use anyhow::{Result, ensure};
use serde::Deserialize;
use std::sync::LazyLock;

#[derive(Deserialize, Default, Clone)]
#[serde(default, deny_unknown_fields)]
pub struct Material {
    pub color: Option<[u8; 3]>,
    pub preset: Preset,
    pub roughness: Option<f32>,
    pub transmission: Option<f32>,
    pub glitter: Option<bool>,
    pub silk: Option<bool>,
    pub particles: Option<bool>,
}

#[derive(Deserialize, Default, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Preset {
    #[default]
    Pla,
    Matte,
    Glossy,
    Silk,
    Galaxy,
    Marble,
    Clear,
    Carbon,
    Mix,
}

#[derive(Deserialize)]
struct Profile {
    color: String,
    aliases: Vec<String>,
    clear: f64,
    reference: Option<f64>,
    scatter: Option<f64>,
    #[serde(default)]
    glitter: bool,
}
pub(crate) fn rgb(hex: &str) -> [u8; 3] {
    let [_, r, g, b] = u32::from_str_radix(&hex[1..], 16)
        .expect("validated RGB swatch")
        .to_be_bytes();
    [r, g, b]
}
#[derive(Deserialize)]
struct Inclusion {
    color: String,
    diameter: f32,
    density: f32,
    variation: f32,
    opacity: f32,
    softness: f32,
    roughness: f32,
    transmission: f32,
}
static PROFILES: LazyLock<Vec<Profile>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/colormix.json")).expect("embedded mixing profiles")
});
static INCLUSIONS: LazyLock<[Inclusion; 2]> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/materials.json")).expect("embedded inclusions")
});
impl Material {
    pub(crate) fn inclusions(data: &mut [f32]) {
        for (p, out) in INCLUSIONS.iter().zip(data.chunks_mut(8)) {
            let [r, g, b] = rgb(&p.color).map(|c| c as f32 / 255.);
            out.copy_from_slice(&[
                r,
                g,
                b,
                p.diameter,
                p.density,
                p.variation,
                p.opacity,
                p.softness,
            ]);
        }
    }
    pub(crate) fn uniforms(&self, color: [u8; 3], blend: bool) -> Result<([f32; 8], [f32; 8])> {
        use Preset::*;
        let color = self.color.unwrap_or(color);
        let profile = PROFILES.iter().find(|p| {
            blend
                && self.preset == Mix
                && (rgb(&p.color) == color || p.aliases.iter().any(|s| rgb(s) == color))
        });
        let rough = self.roughness.unwrap_or(match self.preset {
            Pla => 0.45,
            Matte => 0.88,
            Glossy => 0.23,
            Silk => 0.27,
            Galaxy => INCLUSIONS[1].roughness / 100.,
            Marble => INCLUSIONS[0].roughness / 100.,
            Clear => 0.14,
            Carbon => 0.70,
            Mix if profile.is_some_and(|p| p.glitter) => 0.38,
            Mix => 0.16,
        });
        let clear = self.transmission.unwrap_or(match self.preset {
            Clear => 0.90,
            Marble => INCLUSIONS[0].transmission / 100.,
            _ => profile.map_or(0., |p| p.clear as f32 / 100.),
        });
        ensure!(
            (0.0..=1.).contains(&rough) && (0.0..=1.).contains(&clear),
            "invalid roughness or transmission"
        );
        let tint = profile.map_or(color, |p| rgb(&p.color));
        let [r, g, b] = tint.map(|c| c as f32 / 255.);
        let glitter = self
            .glitter
            .unwrap_or(self.preset == Galaxy || profile.is_some_and(|p| p.glitter));
        let flags = glitter as u8
            + 2 * (self.preset == Carbon) as u8
            + 4 * blend as u8
            + 8 * profile.is_some() as u8;
        let silk = self.silk.unwrap_or(self.preset == Silk);
        let particles = self.particles.unwrap_or(self.preset == Marble);
        let material = [
            r,
            g,
            b,
            rough,
            clear,
            silk as u8 as f32,
            particles as u8 as f32,
            flags as f32,
        ];
        let mut optical = [0.; 8];
        if blend {
            let reference = profile.map_or(0., |p| p.reference.unwrap_or(p.clear));
            let scatter = profile.and_then(|p| p.scatter).unwrap_or(1.);
            let amount = if clear == 0. && self.preset != Mix {
                30.
            } else {
                clear as f64 * 100.
            };
            optical = super::material::medium(tint, amount, reference, scatter).map(|n| n as f32);
            optical[7] = if profile.is_some() {
                scatter as f32
            } else {
                0.
            };
        }
        Ok((material, optical))
    }
}

pub(crate) fn calibrated(color: [u8; 3]) -> bool {
    PROFILES
        .iter()
        .any(|p| rgb(&p.color) == color || p.aliases.iter().any(|s| rgb(s) == color))
}
