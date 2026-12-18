//! Native FDM preview. Distances are in millimetres.
mod bgcode;
mod container;
#[cfg(not(target_arch = "wasm32"))]
mod ffi;
#[cfg(not(target_arch = "wasm32"))]
mod finish;
mod gcode;
mod material;
mod mixing;
#[cfg(target_arch = "wasm32")]
mod wasm;
#[cfg(not(target_arch = "wasm32"))]
pub use finish::{Material, Preset};
#[cfg(not(target_arch = "wasm32"))]
mod gpu;
pub mod slice;
mod sweep;
use anyhow::{Result, ensure};
use glam::DVec3;
#[cfg(not(target_arch = "wasm32"))]
pub use gpu::{Renderer, View};
use sweep::Station;

#[derive(Default, Clone, Copy, PartialEq, serde::Deserialize)]
pub enum Feature {
    #[default]
    Other,
    Wall,
    Skin,
    Support,
    Tower,
    Brim,
}

impl Feature {
    // Must match the feature mask consumed by both WGSL passes.
    fn mask(self) -> u32 {
        match self {
            Self::Support => 1,
            Self::Tower => 2,
            Self::Brim => 4,
            _ => 0,
        }
    }
}

#[derive(Default)]
pub struct Model {
    // path() in print.wgsl and deposit() in density.wgsl share this layout.
    segments: Vec<[f32; 15]>,
    emitted: usize,
    layers: Vec<usize>,
    tools: Vec<u8>,
    palette: Palette,
    mixing: mixing::Mixing,
    low: DVec3,
    high: DVec3,
    level: f64,
    run: usize,
}

impl Model {
    pub fn from_gcode(input: impl std::io::BufRead) -> Result<Self> {
        gcode::parse(input, Palette::default())
    }
    pub fn segments(&self) -> &[[f32; 15]] {
        &self.segments
    }
    /// Cumulative segment counts, one per layer.
    pub fn layers(&self) -> &[usize] {
        &self.layers
    }
    /// Physical tool numbers in material slot order.
    pub fn tools(&self) -> &[u8] {
        &self.tools
    }

    /// Append one continuous extrusion. Z is the bead top. Repeat the first
    /// point to close a loop. Pass the same layer index for adjacent paths.
    pub fn push_path(
        &mut self,
        points: &[[f64; 3]],
        width: f64,
        height: f64,
        tool: u8,
        feature: Feature,
        layer: usize,
    ) -> Result<()> {
        ensure!(
            layer == self.layers.len() || layer.checked_add(1) == Some(self.layers.len()),
            "expected zero-based, consecutive layers"
        );
        ensure!(
            width > 0. && height > 0. && width <= 20. && height <= 20.,
            "invalid dimensions"
        );
        let mut wall = Vec::<Station>::new();
        for &xyz in points {
            let p = DVec3::from_array(xyz);
            ensure!(
                p.is_finite() && p.abs().max_element() <= 1e9,
                "invalid point"
            );
            if wall.last().is_none_or(|a| a.distance(p) >= 0.0001) {
                wall.push(Station {
                    p,
                    w: width,
                    h: height,
                });
            }
        }
        ensure!(wall.len() > 1, "path requires XY movement");
        self.append(&wall, tool, feature, Some(layer == self.layers.len()))
    }
}

#[derive(Default)]
struct Palette {
    filament: Vec<Option<String>>,
    extruder: Vec<Option<String>>,
}
impl Palette {
    fn comment(&mut self, comment: &str) {
        let Some((key, value)) = comment.split_once([':', '=']) else {
            return;
        };
        let dest = match key.trim().to_ascii_lowercase().as_str() {
            "filament_colour" | "filament_color" => &mut self.filament,
            "extruder_colour" | "extruder_color" => &mut self.extruder,
            _ => return,
        };
        for (i, s) in value.split([';', ',']).take(255).enumerate() {
            Self::set(dest, i, s);
        }
    }
    fn set(dest: &mut Vec<Option<String>>, i: usize, s: &str) {
        let s = s.trim();
        let s = s.strip_prefix('#').unwrap_or(s);
        if matches!(s.len(), 6 | 8) && s.bytes().all(|c| c.is_ascii_hexdigit()) {
            if i >= dest.len() {
                dest.resize(i + 1, None);
            }
            dest[i] = Some(format!("#{}", &s[..6]));
        }
    }
    fn resolve(&self) -> Vec<Option<String>> {
        let mut colors = self.filament.clone();
        if self.extruder.len() >= colors.len() || self.extruder.len() > 1 {
            colors.resize(colors.len().max(self.extruder.len()), None);
            for (i, c) in self.extruder.iter().enumerate() {
                if c.is_some() {
                    colors[i] = c.clone();
                }
            }
        }
        colors
    }
}
impl Model {
    /// File colors indexed by physical tool number.
    pub fn colors(&self) -> Vec<Option<String>> {
        self.palette.resolve()
    }
}

#[cfg(test)]
#[path = "shared/compatibility.rs"]
mod compatibility;

#[test]
fn gcode_compatibility() -> Result<()> {
    compatibility::check(|input| {
        let model = Model::from_gcode(input)?;
        Ok((model.tools().to_vec(), model.layers().len()))
    })?;
    assert_eq!(
        Model::from_gcode(compatibility::ABSOLUTE)?.segments(),
        Model::from_gcode(compatibility::MIXED)?.segments()
    );
    // The web parser currently skips G01 and unsupported plane/unit changes
    // and clamps an impossible radius to half the chord length.
    assert!(Model::from_gcode(compatibility::PADDED).is_err());
    for input in compatibility::UNSUPPORTED {
        Model::from_gcode(input)?;
    }
    Ok(())
}
