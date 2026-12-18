//! Preview slicing in millimetres. The web worker supplies repaired contours
//! and the native importer intersects triangles directly.
mod infill;
mod mesh;
pub(crate) mod output;
pub use mesh::Triangle;
pub(crate) mod import;
pub(crate) mod paint;
pub(crate) mod project;
#[cfg(target_arch = "wasm32")]
pub(crate) mod repair;
use anyhow::{Result, ensure};
use clipper2_rust::{
    EndType, FillRule, JoinType, PathsD, PointD, difference_d, inflate_paths_d, intersect_d,
    simplify_paths,
};
use glam::DVec2;
use serde::{Deserialize, Serialize};
use std::{f64::consts::PI, sync::LazyLock};

const PRECISION: i32 = 6;
pub(crate) type Loops = Vec<Vec<DVec2>>;

#[derive(Clone, Copy, Deserialize, Debug, PartialEq)]
pub enum Pattern {
    Rectilinear,
    Grid,
    Aligned,
    Triangles,
    Stars,
    Cubic,
    Concentric,
    Gyroid,
}

#[derive(Clone, Copy, Deserialize, Debug)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SliceSettings {
    pub fuzzy: Option<FuzzySkin>,
    pub nozzle: f64,
    pub layer_height: f64,
    pub spiral_vase: bool,
    pub infill_pattern: Pattern,
    pub infill_density: u8,
}

// Read the complete preset separately so partial user settings can use
// SliceSettings::default() without recursing during deserialization.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Defaults {
    nozzle: f64,
    layer_height: f64,
    spiral_vase: bool,
    infill_pattern: Pattern,
    infill_density: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    defaults: Defaults,
    nozzles: Vec<f64>,
    min_layer_height: f64,
    max_layer_height_ratio: f64,
    height_steps_per_mm: f64,
    skin_layers: usize,
}

static CONFIG: LazyLock<Config> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../src/slicing.json"))
        .expect("embedded slice settings")
});

impl Default for SliceSettings {
    fn default() -> Self {
        let d = &CONFIG.defaults;
        Self {
            nozzle: d.nozzle,
            fuzzy: None,
            layer_height: d.layer_height,
            spiral_vase: d.spiral_vase,
            infill_pattern: d.infill_pattern,
            infill_density: d.infill_density,
        }
    }
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
pub(crate) enum Role {
    Outer,
    Inner,
    Infill,
    Ring,
    Dense,
    Top,
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Road {
    pub points: Vec<DVec2>,
    pub role: Role,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Layer {
    pub z: f64,
    pub height: f64,
    pub width: f64,
    pub skin_width: f64,
    pub roads: Vec<Road>,
}

pub(crate) fn paths(loops: &Loops) -> PathsD {
    loops
        .iter()
        .map(|p| p.iter().map(|v| PointD::new(v.x, v.y)).collect())
        .collect()
}
fn loops(paths: &PathsD) -> Loops {
    paths
        .iter()
        .filter(|p| p.len() >= 3)
        .map(|p| p.iter().map(|v| DVec2::new(v.x, v.y)).collect())
        .collect()
}
fn inset(p: &PathsD, distance: f64) -> PathsD {
    inflate_paths_d(
        p,
        -distance,
        JoinType::Miter,
        EndType::Polygon,
        2.,
        PRECISION,
        0.,
    )
}
pub(crate) fn max_height(nozzle: f64) -> f64 {
    let steps = CONFIG.height_steps_per_mm;
    (nozzle * (CONFIG.max_layer_height_ratio * steps)).floor() / steps
}

pub(crate) fn validate(nozzle: f64, height: f64, density: f64) -> Result<()> {
    ensure!(CONFIG.nozzles.contains(&nozzle), "Invalid nozzle diameter.");
    let steps = CONFIG.height_steps_per_mm;
    ensure!(
        (CONFIG.min_layer_height..=max_height(nozzle)).contains(&height)
            && (height * steps).round() / steps == height,
        "Invalid layer height."
    );
    ensure!(
        (0.0..=100.).contains(&density) && density.fract() == 0.,
        "Enter a whole infill percentage from 0 to 100."
    );
    Ok(())
}
impl SliceSettings {
    pub(crate) fn check_volumes(&self, count: usize, painted: bool) -> Result<()> {
        ensure!(
            !self.spiral_vase || (count == 1 && !painted),
            "Spiral vase requires one unpainted solid taller than three layers."
        );
        Ok(())
    }
    pub fn layer_count(&self, height: f64) -> Result<usize> {
        validate(self.nozzle, self.layer_height, self.infill_density as f64)?;
        ensure!(
            height > 0. && height <= 2000.,
            "Expected a solid up to 2 m per axis."
        );
        let count = (((height / self.layer_height) - 1e-5).ceil() as usize).max(1);
        ensure!(
            !self.spiral_vase || count > CONFIG.skin_layers,
            "Spiral vase requires one unpainted solid taller than three layers."
        );
        Ok(count)
    }

    fn plan<'a>(
        &self,
        index: usize,
        total_height: f64,
        section: &PathsD,
        neighbors: impl Iterator<Item = &'a PathsD>,
    ) -> Result<Layer> {
        let count = self.layer_count(total_height)?;
        ensure!(index < count, "Invalid layer index.");
        let z = total_height.min((index + 1) as f64 * self.layer_height);
        let height = z - index as f64 * self.layer_height;
        let width = self.nozzle * 1.125;
        let top = index + 1 == count;
        let skin_width = if top { self.nozzle * 1.05 } else { width };
        let mut layer = Layer {
            z,
            height,
            width,
            skin_width,
            roads: vec![],
        };
        let walls = if self.spiral_vase { 1 } else { 2 };
        // A compressed strand has a rectangular middle and semicircular ends.
        let overlap = height * (1. - PI / 4.);
        for wall in 0..walls {
            let offset = width / 2. + wall as f64 * (width - overlap);
            let rings = loops(&simplify_paths(&inset(section, offset), 0.01, true));
            ensure!(
                !self.spiral_vase || rings.len() == 1,
                "Spiral vase needs a single continuous contour on every layer. Check for holes, separate parts or thin walls."
            );
            for points in rings {
                layer.roads.push(Road {
                    points,
                    role: if wall == 0 { Role::Outer } else { Role::Inner },
                });
            }
        }
        if self.spiral_vase && index >= CONFIG.skin_layers {
            return Ok(layer);
        }
        let inside = inset(section, walls as f64 * (width - overlap) - 0.15 * width);
        let dense = if self.needs_neighbors(index, count) {
            let mut core = inside.clone();
            for neighbor in neighbors {
                if core.is_empty() {
                    break;
                }
                core = intersect_d(&core, neighbor, FillRule::NonZero, PRECISION);
            }
            if self.infill_density > 0 {
                infill::fill(
                    &core,
                    self.infill_pattern,
                    width / (self.infill_density as f64 / 100.),
                    index,
                    z,
                    &mut layer.roads,
                )?;
            }
            difference_d(&inside, &core, FillRule::NonZero, PRECISION)
        } else {
            inside
        };
        infill::angled(
            &loops(&dense),
            skin_width - overlap,
            if index.is_multiple_of(2) { 45. } else { -45. },
            0.,
            |points| {
                layer.roads.push(Road {
                    points,
                    role: if top { Role::Top } else { Role::Dense },
                });
            },
        )?;
        Ok(layer)
    }
    fn needs_neighbors(&self, index: usize, count: usize) -> bool {
        !self.spiral_vase
            && self.infill_density < 100
            && index >= CONFIG.skin_layers
            && index + CONFIG.skin_layers < count
    }
}

// Retain only the neighbours required to detect exposed surfaces.
#[derive(Default)]
pub(crate) struct Window {
    first: usize,
    sections: std::collections::VecDeque<PathsD>,
}
impl Window {
    pub fn layer(
        &mut self,
        settings: SliceSettings,
        index: usize,
        height: f64,
        mut section: impl FnMut(usize) -> Result<PathsD>,
    ) -> Result<Layer> {
        let count = settings.layer_count(height)?;
        ensure!(index < count, "Invalid layer index.");
        let reach = if settings.spiral_vase || settings.infill_density == 100 {
            0
        } else {
            CONFIG.skin_layers
        };
        let first = index.saturating_sub(reach);
        if self.sections.is_empty() {
            self.first = first;
        }
        ensure!(first >= self.first, "Layers must be processed in order.");
        while self.first < first {
            self.sections.pop_front();
            self.first += 1;
        }
        for i in first + self.sections.len()..=(index + reach).min(count - 1) {
            self.sections.push_back(section(i)?);
        }
        let center = index - first;
        settings.plan(
            index,
            height,
            &self.sections[center],
            self.sections
                .iter()
                .enumerate()
                .filter_map(|(i, p)| (i != center).then_some(p)),
        )
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Turn {
    pub points: Vec<DVec2>,
    pub spiral_z: Vec<f64>,
}
/// Join adjacent vase contours by normalized perimeter distance.
pub(crate) fn spiral(
    previous: &[DVec2],
    current: &mut [DVec2],
    z: f64,
    height: f64,
) -> Result<Turn> {
    ensure!(
        previous.len() >= 3 && current.len() >= 3,
        "Invalid vase contour."
    );
    let start = current
        .iter()
        .enumerate()
        .min_by(|(_, a), (_, b)| {
            a.distance_squared(previous[0])
                .total_cmp(&b.distance_squared(previous[0]))
        })
        .unwrap()
        .0;
    current.rotate_left(start);
    let arc = |p: &[DVec2]| {
        let mut distances = vec![0.];
        for i in 0..p.len() {
            distances.push(distances[i] + p[i].distance(p[(i + 1) % p.len()]));
        }
        distances
    };
    let before = arc(previous);
    let after = arc(current);
    let mut points = vec![previous[0]];
    let mut spiral_z = vec![z - height];
    let mut j = 0;
    for i in 1..current.len() {
        let t = after[i] / after[current.len()];
        let target = t * before[previous.len()];
        while j + 1 < previous.len() && before[j + 1] < target {
            j += 1;
        }
        let fraction = (target - before[j]) / (before[j + 1] - before[j]);
        let p = previous[j].lerp(previous[(j + 1) % previous.len()], fraction);
        points.push(p.lerp(current[i], t));
        spiral_z.push(z - height * (1. - t));
    }
    points.push(current[0]);
    spiral_z.push(z);
    Ok(Turn { points, spiral_z })
}

pub(crate) fn texture(
    points: &[DVec2],
    spacing: f64,
    thickness: f64,
    seed: &mut u32,
) -> Result<Vec<DVec2>> {
    ensure!(
        (0.01..=10.).contains(&spacing) && (0.01..=10.).contains(&thickness),
        "Invalid fuzzy skin."
    );
    let mut random = || {
        *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        *seed as f64 / 4294967296.
    };
    let mut out = Vec::new();
    let mut next = spacing * (0.25 + 0.5 * random());
    for (i, &a) in points.iter().enumerate() {
        let d = points[(i + 1) % points.len()] - a;
        let length = d.length();
        out.push(a);
        while next < length {
            ensure!(out.len() < 1_000_000, "Layer is too complex.");
            let offset = (2. * random() - 1.) * thickness;
            out.push(a + (d * next + d.perp() * offset) / length);
            next += spacing * (0.75 + 0.5 * random());
        }
        next -= length;
    }
    Ok(out)
}

#[derive(Clone, Copy, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct FuzzySkin {
    pub spacing: f64,
    pub thickness: f64,
    #[serde(default)]
    pub all: bool,
}
