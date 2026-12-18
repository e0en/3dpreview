use crate::{Feature, Model, Palette, Station};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Default, serde::Serialize, Deserialize)]
pub(crate) struct Mixing {
    pub(crate) spectrum: HashMap<u8, Alternating>,
    pub stacks: HashMap<u8, Vec<(u8, f64)>>,
}
#[derive(Default, serde::Serialize, Deserialize)]
pub(crate) struct Alternating {
    parts: Vec<(u8, f64)>,
    balance: Vec<f64>,
    #[serde(default)]
    last: Option<f64>,
    selected: usize,
}

impl Alternating {
    // Only layers on which this virtual tool prints consume its budget.
    fn select(&mut self, z: f64) -> u8 {
        if self.last != Some(z) {
            self.last = Some(z);
            self.selected = 0;
            for (i, &(_, ratio)) in self.parts.iter().enumerate() {
                self.balance[i] += ratio;
                if self.balance[i] > self.balance[self.selected] {
                    self.selected = i;
                }
            }
            self.balance[self.selected] -= 1.;
        }
        self.parts[self.selected].0
    }
}
const INVALID: &str = "Invalid virtual filament settings.";
impl Mixing {
    pub fn active(&self) -> bool {
        !self.spectrum.is_empty() || !self.stacks.is_empty()
    }
    pub fn spectrum(&mut self, text: &str, palette: &mut Palette) -> Result<()> {
        #[derive(Deserialize)]
        struct Settings {
            physical_extruders: Vec<Physical>,
            virtual_extruders: Vec<Virtual>,
        }
        #[derive(Deserialize)]
        struct Physical {
            id: u8,
            color: String,
        }
        #[derive(Deserialize)]
        struct Virtual {
            id: u8,
            components: Vec<Part>,
        }
        #[derive(Deserialize)]
        struct Part {
            extruder: u8,
            ratio: f64,
        }
        let cfg: Settings = serde_json::from_str(text)?;
        let mut ids = HashSet::new();
        for p in cfg.physical_extruders {
            ensure!(p.id > 0 && ids.insert(p.id), INVALID);
            Palette::set(&mut palette.filament, (p.id - 1) as usize, &p.color);
            Palette::set(&mut palette.extruder, (p.id - 1) as usize, &p.color);
        }
        for v in cfg.virtual_extruders {
            let id = v.id.checked_sub(1).context(INVALID)?;
            let n = v.components.len();
            ensure!(
                !ids.contains(&v.id)
                    && !self.spectrum.contains_key(&id)
                    && n > 0
                    && n <= ids.len()
                    && v.components
                        .iter()
                        .all(|p| ids.contains(&p.extruder) && p.ratio >= 0.)
                    && (v.components.iter().map(|p| p.ratio).sum::<f64>() - 1.).abs() <= 0.0001,
                INVALID
            );
            self.spectrum.insert(
                id,
                Alternating {
                    parts: v
                        .components
                        .into_iter()
                        .map(|p| (p.extruder - 1, p.ratio))
                        .collect(),
                    balance: vec![0.; n],
                    ..Default::default()
                },
            );
        }
        Ok(())
    }

    pub fn bambu(&mut self, json: &Value, palette: &Palette) -> Result<()> {
        let number = |v: &Value| v.as_u64().or_else(|| v.as_str()?.parse().ok());
        let Some(flags) = json["filament_is_mixed"].as_array() else {
            return Ok(());
        };
        if number(&json["enable_mixed_color_sublayer"]) != Some(1) {
            return Ok(());
        }
        for (i, flag) in flags.iter().take(255).enumerate() {
            if number(flag) != Some(1) {
                continue;
            }
            ensure!(
                number(&json["filament_mixed_gradient"][i]) != Some(1),
                INVALID
            );
            let list = |key: &str| {
                json[key][i]
                    .as_str()
                    .context(INVALID)
                    .map(|s| s.split(',').map(str::trim))
            };
            let ids = list("filament_mixed_components")?;
            let mut weights = list("filament_mixed_sublayer_ratios")?;
            let mut parts = vec![];
            let mut total = 0.;
            for id in ids {
                let tool = id.parse::<u8>()?.checked_sub(1).context(INVALID)?;
                let ratio = weights.next().context(INVALID)?.parse::<f64>()?;
                ensure!(
                    parts.len() < 32
                        && ratio > 0.
                        && palette
                            .filament
                            .get(tool as usize)
                            .is_some_and(Option::is_some)
                        && flags.get(tool as usize).and_then(number) == Some(0),
                    INVALID
                );
                total += ratio;
                parts.push((tool, ratio));
            }
            ensure!(
                weights.next().is_none() && (total - 1.).abs() <= 0.001,
                INVALID
            );
            for (_, r) in &mut parts {
                *r /= total;
            }
            self.stacks.insert(i as u8, parts);
        }
        Ok(())
    }
}

impl Model {
    pub(crate) fn deposit(
        &mut self,
        path: &[Station],
        tool: u8,
        feature: Feature,
        first: bool,
    ) -> Result<()> {
        let z = path[0].p.z;
        let Some(parts) = self.mixing.stacks.get(&tool) else {
            let physical = self
                .mixing
                .spectrum
                .get_mut(&tool)
                .map_or(tool, |mix| mix.select(z));
            return self.append(path, physical, feature, first);
        };
        let parts = parts.clone();
        let start = self.segments.len();
        let mut span = path.to_vec();
        let mut top = z - path[0].h;
        for (i, &(id, ratio)) in parts.iter().enumerate() {
            let h = path[0].h * ratio;
            top = if i + 1 == parts.len() { z } else { top + h };
            for p in &mut span {
                p.p.z = top;
                p.h = h;
            }
            self.append(&span, id, feature, first && i == 0)?;
        }
        // Bits 0..8 remain the physical slot and feature flags.
        for s in &mut self.segments[start..] {
            s[8] += (tool as f32 + 1.) * 512.;
        }
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct Beads {
    rings: fdm_core::beads::Beads,
}

impl Beads {
    #[cfg(not(target_arch = "wasm32"))]
    pub fn from_segments(segments: &[[f32; 15]]) -> Self {
        let mut beads = Self::default();
        beads.add(segments, f32::NAN);
        beads
    }
    pub fn add(&mut self, segments: &[[f32; 15]], next_run: f32) {
        let mut sample = |w: f32, h: f32| {
            self.rings
                .sample(|| (h > 0.).then(|| (w as f64 / h as f64, h as f64)));
        };
        // Include the last ring of each open path even across buffer boundaries.
        for (i, s) in segments.iter().enumerate() {
            sample(s[6], s[7]);
            if segments.get(i + 1).map_or(next_run, |next| next[12]) != s[12] {
                sample(s[13], s[14]);
            }
        }
    }
    pub fn profile(self) -> [f64; 2] {
        let [aspect, height] = self
            .rings
            .statistics()
            .expect("nonempty mesh with positive bead height");
        [height * aspect, height]
    }
}

#[test]
fn split_run_counts_the_final_ring_once() {
    let mut segments = [[0.; 15]; 64];
    for s in &mut segments {
        s[6] = 0.5;
        s[7] = 0.25;
    }
    segments[63][13] = 0.5;
    segments[63][14] = 0.125;
    let mut beads = Beads::default();
    beads.add(&segments[..32], 0.);
    beads.add(&segments[32..], f32::NAN);
    assert_eq!(beads.profile(), [0.5625, 0.1875]);
}
