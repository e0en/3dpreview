//! Preview slicing in millimetres. The web worker supplies repaired contours
//! and the native importer intersects triangles directly.
mod gap;
mod infill;
mod mesh;
pub(crate) mod output;
pub(crate) mod seam;
mod wall;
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
    Gap,
    Shell,
    Infill,
    Ring,
    Dense,
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Road {
    pub points: Vec<DVec2>,
    pub role: Role,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    widths: Vec<f64>,
}

impl Road {
    fn new(points: Vec<DVec2>, role: Role) -> Self {
        Self {
            points,
            role,
            widths: vec![],
        }
    }

    // Discard redundant samples only when both position and flow interpolate.
    fn sample(&mut self, p: DVec2, width: f64) {
        let n = self.points.len();
        if n >= 2 {
            let a = self.points[n - 2];
            let b = self.points[n - 1];
            let t = a.distance(b) / a.distance(p);
            let w = self.widths[n - 2];
            if t < 1.
                && a.lerp(p, t).distance(b) < 0.005
                && (w + (width - w) * t - self.widths[n - 1]).abs() < 0.005
            {
                self.points.pop();
                self.widths.pop();
            }
        }
        self.points.push(p);
        self.widths.push(width);
    }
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
        let pitch = width - overlap;
        if self.spiral_vase {
            let centers = inset(section, width / 2.);
            let rings = loops(&simplify_paths(&centers, 0.01, true));
            ensure!(
                rings.len() == 1,
                "Spiral vase needs a single continuous contour on every layer. Check for holes, separate parts or thin walls."
            );
            layer
                .roads
                .push(Road::new(rings.into_iter().next().unwrap(), Role::Outer));
            if index >= CONFIG.skin_layers {
                return Ok(layer);
            }
        } else {
            // Work in pitches. Only the two exposed edges need the extra
            // half-overlap of the rounded extrusion profile.
            for (depth, role) in [Role::Outer, Role::Inner].into_iter().enumerate() {
                let free = inset(section, overlap / 2. + depth as f64 * pitch);
                gap::perimeters(&free, role, pitch, &mut layer)?;
            }
        }
        let hatch_depth = walls as f64 * pitch - 0.15 * width;
        let wall_depth = walls as f64 * pitch + overlap / 2.;
        let inside = inset(section, wall_depth);
        let dense = if self.needs_neighbors(index, count) {
            let mut core = section.clone();
            for neighbor in neighbors {
                if core.is_empty() {
                    break;
                }
                core = intersect_d(&core, neighbor, FillRule::NonZero, PRECISION);
            }
            // Keep sparse lines away from sloping walls within the skin window.
            // Leave half a pitch of tolerance for small shifts between slices.
            core = intersect_d(
                &inside,
                &inset(&core, wall_depth - 0.5 * pitch),
                FillRule::NonZero,
                PRECISION,
            );
            // Narrow islands get contours instead of disconnected infill.
            // With zero infill preserve cavities that can fit a pair of roads.
            let radius = if self.infill_density == 0 {
                0.75 * pitch
            } else {
                3. * pitch
            };
            core = gap::opening(&core, radius);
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
            let shell = difference_d(&inside, &core, FillRule::NonZero, PRECISION);
            gap::shell(shell, pitch, &mut layer)?
        } else if self.spiral_vase {
            inset(section, hatch_depth)
        } else {
            let wide = gap::split(&inside, pitch, &mut layer)?;
            let hatch = inset(section, hatch_depth);
            intersect_d(
                &hatch,
                &inset(&wide, hatch_depth - wall_depth),
                FillRule::NonZero,
                PRECISION,
            )
        };
        // Leave space for the turnarounds next to the inner perimeter.
        infill::solid(
            &loops(&inset(&dense, skin_width * 0.2)),
            skin_width - overlap,
            if index.is_multiple_of(2) { 45. } else { -45. },
            &mut layer.roads,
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

fn texture(road: &mut Road, spacing: f64, thickness: f64, seed: &mut u32) -> Result<()> {
    ensure!(
        (0.01..=10.).contains(&spacing) && (0.01..=10.).contains(&thickness),
        "Invalid fuzzy skin."
    );
    let mut random = || {
        *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        *seed as f64 / 4294967296.
    };
    let mut out = Vec::new();
    let points = &road.points;
    let mut widths = Vec::new();
    let mut next = spacing * (0.25 + 0.5 * random());
    for (i, &a) in points.iter().enumerate() {
        let d = points[(i + 1) % points.len()] - a;
        let length = d.length();
        out.push(a);
        if !road.widths.is_empty() {
            widths.push(road.widths[i]);
        }
        while next < length {
            ensure!(out.len() < 1_000_000, "Layer is too complex.");
            let offset = (2. * random() - 1.) * thickness;
            out.push(a + (d * next + d.perp() * offset) / length);
            if !road.widths.is_empty() {
                let w = road.widths[i];
                widths.push(w + (road.widths[(i + 1) % points.len()] - w) * next / length);
            }
            next += spacing * (0.75 + 0.5 * random());
        }
        next -= length;
    }
    road.points = out;
    road.widths = widths;
    Ok(())
}

#[derive(Clone, Copy, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct FuzzySkin {
    pub spacing: f64,
    pub thickness: f64,
    #[serde(default)]
    pub all: bool,
}
