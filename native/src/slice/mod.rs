//! Preview slicing in millimetres. The web worker supplies repaired contours
//! and the native importer intersects triangles directly.
mod infill;
#[cfg(not(target_arch = "wasm32"))]
mod mesh;
#[cfg(not(target_arch = "wasm32"))]
pub use mesh::Triangle;
#[cfg(not(target_arch = "wasm32"))]
mod import;
#[cfg(not(target_arch = "wasm32"))]
mod paint;
#[cfg(not(target_arch = "wasm32"))]
mod project;
use anyhow::{Result, ensure};
use clipper2_rust::{
    EndType, FillRule, JoinType, PathsD, PointD, difference_d, inflate_paths_d, intersect_d,
    simplify_paths,
};
use glam::DVec2;
use serde::{Deserialize, Serialize};
use std::f64::consts::PI;

const SKINS: usize = 3;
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
impl Default for SliceSettings {
    fn default() -> Self {
        Self {
            nozzle: 0.4,
            fuzzy: None,
            layer_height: 0.2,
            spiral_vase: false,
            infill_pattern: Pattern::Cubic,
            infill_density: 15,
        }
    }
}

#[derive(Clone, Copy, Serialize, PartialEq)]
pub(crate) enum Role {
    Outer,
    Inner,
    Infill,
    Ring,
    Dense,
    Top,
}
#[derive(Serialize)]
pub(crate) struct Road {
    pub points: Vec<DVec2>,
    pub role: Role,
}
#[derive(Serialize)]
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
impl SliceSettings {
    pub fn layer_count(&self, height: f64) -> Result<usize> {
        ensure!(
            [0.25, 0.4, 0.6, 0.8].contains(&self.nozzle),
            "Invalid nozzle diameter."
        );
        let max = (self.nozzle * 75.).floor() / 100.;
        ensure!(
            (0.05..=max).contains(&self.layer_height)
                && (self.layer_height * 100.).round() / 100. == self.layer_height,
            "Invalid layer height."
        );
        ensure!(self.infill_density <= 100, "Invalid infill density.");
        ensure!(
            height > 0. && height <= 2000.,
            "Expected a solid up to 2 m per axis."
        );
        let count = (((height / self.layer_height) - 1e-5).ceil() as usize).max(1);
        ensure!(
            !self.spiral_vase || count > SKINS,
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
        if self.spiral_vase && index >= SKINS {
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
        !self.spiral_vase && self.infill_density < 100 && index >= SKINS && index + SKINS < count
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
            SKINS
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

#[derive(Serialize)]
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

#[derive(Clone, Copy, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct FuzzySkin {
    pub spacing: f64,
    pub thickness: f64,
    #[serde(default)]
    pub all: bool,
}
