use crate::layout::{inclusions, material, medium, scene};
use anyhow::{Result, ensure};
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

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

#[derive(Deserialize, Default, Clone, Copy, PartialEq, Eq, Hash)]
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
    code: String,
    color: String,
    aliases: Vec<String>,
    clear: f64,
    reference: Option<f64>,
    scatter: f64,
    roughness: f32,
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
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Finish {
    roughness: f32,
    #[serde(default)]
    transmission: f32,
    #[serde(default)]
    glitter: bool,
    #[serde(default)]
    silk: bool,
    #[serde(default)]
    particles: bool,
}
static FINISHES: LazyLock<HashMap<Preset, Finish>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/presets.json")).expect("embedded material presets")
});
static PROFILES: LazyLock<Vec<Profile>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("shared/colormix.json")).expect("embedded mixing profiles")
});
static INCLUSIONS: LazyLock<[Inclusion; scene::INCLUSIONS_COUNT]> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/materials.json")).expect("embedded inclusions")
});
impl Material {
    pub(crate) fn inclusions(data: &mut [f32]) {
        for (p, out) in INCLUSIONS
            .iter()
            .zip(data.as_chunks_mut::<{ scene::INCLUSIONS_STRIDE }>().0)
        {
            let [r, g, b] = rgb(&p.color).map(|c| c as f32 / 255.);
            out[inclusions::TINT..inclusions::TINT + 4].copy_from_slice(&[r, g, b, p.diameter]);
            out[inclusions::DISTRIBUTION..inclusions::DISTRIBUTION + 4].copy_from_slice(&[
                p.density,
                p.variation,
                p.opacity,
                p.softness,
            ]);
        }
    }
    pub(crate) fn uniforms(
        &self,
        color: [u8; 3],
        blend: bool,
        alias: Option<&str>,
    ) -> Result<([f32; material::FLOATS], [f32; medium::FLOATS])> {
        use Preset::*;
        let color = self.color.unwrap_or(color);
        let profile = PROFILES.iter().find(|p| {
            blend
                && self.preset == Mix
                && (rgb(&p.color) == color
                    || (alias.is_none_or(|code| code == p.code)
                        && p.aliases.iter().any(|s| rgb(s) == color)))
        });
        let defaults = &FINISHES[&self.preset];
        let glitter_profile = profile.is_some_and(|p| p.glitter);
        let rough = self
            .roughness
            .unwrap_or_else(|| profile.map_or(defaults.roughness, |p| p.roughness) / 100.);
        let clear = self
            .transmission
            .unwrap_or_else(|| profile.map_or(defaults.transmission, |p| p.clear as f32) / 100.);
        ensure!(
            (0.0..=1.).contains(&rough) && (0.0..=1.).contains(&clear),
            "invalid roughness or transmission"
        );
        let tint = profile.map_or(color, |p| rgb(&p.color));
        let [r, g, b] = tint.map(|c| c as f32 / 255.);
        let glitter = self.glitter.unwrap_or(defaults.glitter || glitter_profile);
        let flags = glitter as u8
            + 2 * (self.preset == Carbon) as u8
            + 4 * blend as u8
            + 8 * profile.is_some() as u8;
        let silk = self.silk.unwrap_or(defaults.silk);
        let particles = self.particles.unwrap_or(defaults.particles);
        let mut material = [0.; material::FLOATS];
        material[material::TINT..material::TINT + 4].copy_from_slice(&[r, g, b, rough]);
        material[material::FINISH..material::FINISH + 4].copy_from_slice(&[
            clear,
            silk as u8 as f32,
            particles as u8 as f32,
            flags as f32,
        ]);
        let mut optical = [0.; medium::FLOATS];
        if blend || clear > 0. {
            let reference = profile.map_or(0., |p| p.reference.unwrap_or(p.clear));
            let scatter = profile.map_or(1., |p| p.scatter);
            let amount = if clear == 0. && self.preset != Mix {
                30.
            } else {
                clear as f64 * 100.
            };
            optical = super::material::medium(tint, amount, reference, scatter).map(|n| n as f32);
            optical[medium::SCATTER_PER_MM] = if profile.is_some() {
                scatter as f32
            } else {
                0.
            };
        }
        Ok((material, optical))
    }
}

pub(crate) fn write_materials<'a>(
    data: &mut [f32],
    slots: impl Iterator<Item = (&'a Material, [u8; 3], Option<&'a str>)>,
    blend: bool,
    tools: &[u8],
    stacks: &HashMap<u8, Vec<(u8, f64)>>,
) -> Result<()> {
    ensure!(tools.len() <= scene::MEDIA_COUNT, "too many scene tools");
    data[scene::INCLUSIONS..scene::BEAD_PROFILE].fill(0.);
    data[scene::TRANSMITTING] = 0.;
    crate::Material::inclusions(
        &mut data[scene::INCLUSIONS
            ..scene::INCLUSIONS + scene::INCLUSIONS_COUNT * scene::INCLUSIONS_STRIDE],
    );

    for (i, (material, color, alias)) in slots.enumerate() {
        ensure!(i < scene::MATERIALS_COUNT, "too many scene materials");
        let (finish, medium) = material.uniforms(color, blend, alias)?;
        let k = scene::MATERIALS + i * scene::MATERIALS_STRIDE;
        data[k..k + scene::MATERIALS_STRIDE].copy_from_slice(&finish);
        let k = scene::MEDIA + i * scene::MEDIA_STRIDE;
        data[k..k + scene::MEDIA_STRIDE].copy_from_slice(&medium);
        if finish[material::FINISH] > 0. {
            data[scene::TRANSMITTING] = 1.;
        }
    }

    for (&id, parts) in stacks {
        ensure!(
            (id as usize) + 1 < scene::STACKS_COUNT,
            "invalid scene stack"
        );
        if parts.iter().any(|(tool, _)| !tools.contains(tool)) {
            continue;
        }
        let color = crate::material::stack(parts.iter().filter_map(|&(tool, ratio)| {
            let slot = tools.iter().position(|&t| t == tool)?;
            let offset = scene::MEDIA + slot * scene::MEDIA_STRIDE;
            Some((
                ratio,
                data[offset..offset + scene::MEDIA_STRIDE]
                    .try_into()
                    .unwrap(),
            ))
        }));
        let offset = scene::STACKS + (id as usize + 1) * scene::STACKS_STRIDE;
        data[offset..offset + 3].copy_from_slice(&color);
    }

    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn calibrated(color: [u8; 3]) -> bool {
    PROFILES
        .iter()
        .any(|p| rgb(&p.color) == color || p.aliases.iter().any(|s| rgb(s) == color))
}

#[test]
fn clear_material_has_reflection_extinction_without_color_mixing() -> Result<()> {
    let material = Material {
        transmission: Some(0.6),
        ..Default::default()
    };
    let color = [42, 116, 185];
    let (_, optical) = material.uniforms(color, false, None)?;
    let (_, mixed) = material.uniforms(color, true, None)?;
    assert_eq!(optical, mixed);
    assert!(optical[medium::ABSORPTION] > optical[medium::ABSORPTION + 2]);
    Ok(())
}

#[test]
fn presets_pack_percentages_and_preserve_explicit_overrides() -> Result<()> {
    let presets: serde_json::Value = serde_json::from_str(include_str!("../../src/presets.json"))?;
    for (key, p) in presets.as_object().unwrap() {
        let material: Material = serde_json::from_value(serde_json::json!({"preset": key}))?;
        let (finish, _) = material.uniforms([1, 2, 3], false, None)?;
        assert_eq!(finish[3], p["roughness"].as_f64().unwrap() as f32 / 100.);
        assert_eq!(
            finish[4],
            p["transmission"].as_f64().unwrap_or(0.) as f32 / 100.
        );
        assert_eq!(finish[5] > 0., key == "silk");
        assert_eq!(finish[6] > 0., key == "marble");
        assert_eq!(
            finish[7] as u8,
            match key.as_str() {
                "galaxy" => 1,
                "carbon" => 2,
                _ => 0,
            }
        );
    }
    let gold = rgb("#DDCAA9");
    let mut mix = Material {
        preset: Preset::Mix,
        ..Default::default()
    };
    let (finish, _) = mix.uniforms(gold, true, None)?;
    assert_eq!(finish[3], 0.38);
    mix.roughness = Some(0.5);
    mix.transmission = Some(0.);
    mix.glitter = Some(false);
    let (finish, _) = mix.uniforms(gold, true, None)?;
    assert_eq!(&finish[3..], &[0.5, 0., 0., 0., 12.]);
    Ok(())
}
