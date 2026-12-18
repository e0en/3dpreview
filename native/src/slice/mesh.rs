use super::{Role, SKINS, SliceSettings, Window, paths, spiral, texture};
use crate::{Feature, Model, Station};
use anyhow::{Result, ensure};
use clipper2_rust::{FillRule, PathsD, union_subjects_d};
use glam::{DVec2, DVec3};
use std::collections::BTreeMap;

pub type Triangle = [[f64; 3]; 3];
pub(super) const MAX_FACES: usize = 4_000_000;

fn min_z(t: &Triangle) -> f64 {
    t[0][2].min(t[1][2]).min(t[2][2])
}
fn max_z(t: &Triangle) -> f64 {
    t[0][2].max(t[1][2]).max(t[2][2])
}

// Retry only failed contours. A single missing triangle must account for
// the entire boundary, and all three edges must fit within 0.2 mm.
fn sliver(mesh: &[Triangle]) -> Option<Triangle> {
    use std::collections::HashSet;
    let mut boundary = HashSet::new();
    for triangle in mesh {
        let key = triangle.map(|v| v.map(|x| if x == 0. { 0 } else { x.to_bits() }));
        for i in 0..3 {
            let mut edge = [key[i], key[(i + 1) % 3]];
            edge.sort_unstable();
            if edge[0] != edge[1] && !boundary.remove(&edge) {
                boundary.insert(edge);
            }
        }
    }
    if boundary.len() != 3 {
        return None;
    }
    let vertices: std::collections::BTreeSet<_> = boundary.into_iter().flatten().collect();
    let points: [_; 3] = vertices.into_iter().collect::<Vec<_>>().try_into().ok()?;
    let tri = points.map(|v| v.map(f64::from_bits));
    let [a, b, c] = tri.map(DVec3::from_array);
    (a.distance(b).max(b.distance(c)).max(c.distance(a)) <= 0.2).then_some(tri)
}

// Sweep the slicing plane upwards. Only triangles straddling the current
// plane participate, even when several thousand layers are requested.
struct Planes<'a> {
    mesh: &'a [Triangle],
    patch: Option<Triangle>,
    pending: Vec<&'a Triangle>,
    active: Vec<&'a Triangle>,
}
impl<'a> Planes<'a> {
    fn new(mesh: &'a [Triangle]) -> Self {
        let mut pending: Vec<_> = mesh.iter().filter(|t| min_z(t) < max_z(t)).collect();
        pending.sort_unstable_by(|a, b| min_z(b).total_cmp(&min_z(a)));
        Self {
            mesh,
            patch: None,
            pending,
            active: vec![],
        }
    }
    fn at(&mut self, z: f64) -> Result<PathsD> {
        while self.pending.last().is_some_and(|t| min_z(t) <= z) {
            self.active.push(self.pending.pop().unwrap());
        }
        self.active.retain(|t| max_z(t) > z);
        // Use the same precision as the polygon offsets. Traverse the graph
        // without relying on STL facet winding or the input triangle order.
        type Key = [i64; 2];
        let mut links = BTreeMap::<Key, Vec<Key>>::new();
        for tri in self
            .active
            .iter()
            .copied()
            .chain(self.patch.iter().filter(|t| min_z(t) <= z && max_z(t) > z))
        {
            let mut hits = [[0; 2]; 2];
            let mut count = 0;
            for i in 0..3 {
                let mut a = DVec3::from_array(tri[i]);
                let mut b = DVec3::from_array(tri[(i + 1) % 3]);
                if (a.z > z) == (b.z > z) {
                    continue;
                }
                if a.z > b.z {
                    std::mem::swap(&mut a, &mut b);
                }
                let p = a + (b - a) * ((z - a.z) / (b.z - a.z));
                hits[count] = (p.truncate() * 1e6).round().as_i64vec2().to_array();
                count += 1;
            }
            let [a, b] = hits;
            if a != b {
                links.entry(a).or_default().push(b);
                links.entry(b).or_default().push(a);
            }
        }
        if links.values().any(|v| v.len() % 2 != 0) {
            if self.patch.is_none()
                && let Some(t) = sliver(self.mesh)
            {
                self.patch = Some(t);
                drop(links);
                return self.at(z);
            }
            anyhow::bail!("Open mesh contour at Z={z:.5} mm.");
        }
        let mut rings = vec![];
        while let Some((&first, _)) = links.first_key_value() {
            let mut current = first;
            let mut ring = Vec::new();
            loop {
                ring.push(DVec2::new(current[0] as f64, current[1] as f64) / 1e6);
                let edges = links.get_mut(&current).unwrap();
                let next = edges.pop().unwrap();
                if edges.is_empty() {
                    links.remove(&current);
                }
                let edges = links.get_mut(&next).unwrap();
                let i = edges.iter().position(|&p| p == current).unwrap();
                edges.swap_remove(i);
                if edges.is_empty() {
                    links.remove(&next);
                }
                current = next;
                if current == first {
                    break;
                }
            }
            if ring.len() >= 3 {
                rings.push(ring);
            }
        }
        Ok(union_subjects_d(
            &paths(&rings),
            FillRule::EvenOdd,
            super::PRECISION,
        ))
    }
}

// Leave room for the rounded caps. Imported G-code already includes the
// slicer's extrusion stops, so only generated open spans need this inset.
fn reserve(points: &mut Vec<DVec2>, width: f64) {
    let length: f64 = points.windows(2).map(|p| p[0].distance(p[1])).sum();
    let inset = length.min(width) / 3.;
    for _ in 0..2 {
        let mut remaining = inset;
        let mut i = 0;
        while i + 1 < points.len() {
            let d = points[i].distance(points[i + 1]);
            if remaining < d {
                points[i] = points[i].lerp(points[i + 1], remaining / d);
                break;
            }
            remaining -= d;
            i += 1;
        }
        points.drain(..i);
        points.reverse();
    }
}

pub(super) struct Volume<'a> {
    pub meshes: Vec<&'a [Triangle]>,
    pub fuzzy: Option<super::FuzzySkin>,
    pub tool: u8,
    pub paint: Option<super::paint::Paint>,
}
impl Model {
    /// Slice a solid triangle soup in mm. XY is preserved and the lowest
    /// point becomes Z=0. Returns preview geometry, never printer commands.
    pub fn slice_mesh(mesh: &[Triangle], settings: SliceSettings) -> Result<Self> {
        Self::default().slice_volumes(
            &[Volume {
                meshes: vec![mesh],
                fuzzy: None,
                tool: 0,
                paint: None,
            }],
            settings,
        )
    }
    pub(super) fn slice_volumes(
        self,
        volumes: &[Volume<'_>],
        settings: SliceSettings,
    ) -> Result<Self> {
        let total: usize = volumes
            .iter()
            .flat_map(|v| &v.meshes)
            .map(|m| m.len())
            .sum();
        ensure!(
            !settings.spiral_vase
                || (volumes.len() == 1 && volumes[0].paint.is_none() && !self.mixing.active()),
            "Spiral vase requires a single unpainted solid."
        );
        ensure!(
            (1..=MAX_FACES).contains(&total),
            "Expected between 1 and 4,000,000 triangles."
        );
        let mut min = DVec3::splat(f64::INFINITY);
        let mut max = -min;
        for &xyz in volumes
            .iter()
            .flat_map(|v| v.meshes.iter().copied())
            .flatten()
            .flatten()
        {
            let p = DVec3::from_array(xyz);
            ensure!(
                p.is_finite() && p.abs().max_element() <= 1e7,
                "Invalid mesh coordinate."
            );
            min = min.min(p);
            max = max.max(p);
        }
        let extent = max - min;
        ensure!(
            extent.min_element() > 0. && extent.max_element() <= 2000.,
            "Expected a solid up to 2 m per axis."
        );
        let count = settings.layer_count(extent.z)?;
        let mut stacks: Vec<_> = volumes
            .iter()
            .map(|v| {
                (
                    v.meshes
                        .iter()
                        .map(|mesh| Planes::new(mesh))
                        .collect::<Vec<_>>(),
                    Window::default(),
                    v.tool,
                    &v.paint,
                    settings.fuzzy.or(v.fuzzy),
                )
            })
            .collect();
        let mut model = self;
        let mut previous = vec![];
        let mut distance = 0.;
        let mut seed = 1;
        for i in 0..count {
            let mut first = true;
            for (planes, window, tool, paint, fuzzy) in &mut stacks {
                let layer = window.layer(settings, i, extent.z, |j| {
                    let lower = j as f64 * settings.layer_height;
                    let upper = extent.z.min((j + 1) as f64 * settings.layer_height);
                    let z = min.z + (lower + upper) / 2.;
                    let mut paths = planes[0].at(z)?;
                    if planes.len() > 1 {
                        for other in &mut planes[1..] {
                            paths.extend(other.at(z)?);
                        }
                        // Each component already has oriented outer and hole rings.
                        paths = union_subjects_d(&paths, FillRule::NonZero, super::PRECISION);
                    }
                    Ok(paths)
                })?;

                for road in layer.roads {
                    let mut points = road.points;
                    let wall = matches!(road.role, Role::Outer | Role::Inner);
                    let closed = wall || road.role == Role::Ring;
                    let dense = matches!(road.role, Role::Dense | Role::Top);
                    let width = if dense { layer.skin_width } else { layer.width };
                    let station = |p: DVec2, z| Station {
                        p: p.extend(z),
                        h: layer.height,
                        w: width,
                    };
                    if settings.spiral_vase && wall {
                        if i >= SKINS {
                            let turn = spiral(&previous, &mut points, layer.z, layer.height)?;
                            let span: Vec<_> = turn
                                .points
                                .into_iter()
                                .zip(turn.spiral_z)
                                .map(|(p, z)| station(p, z))
                                .collect();
                            model.sweep(
                                &span,
                                *tool,
                                Feature::Other,
                                Some(true),
                                Some(&mut distance),
                            )?;
                            previous = points;
                            continue;
                        }
                        previous = points.clone();
                    } else if i > 0
                        && wall
                        && let Some(fuzzy) = fuzzy
                        && (road.role == Role::Outer || fuzzy.all)
                    {
                        points = texture(&points, fuzzy.spacing, fuzzy.thickness, &mut seed)?;
                    }
                    points.dedup_by(|a, b| a.distance(*b) < 0.0001);
                    if points.len() < 2 {
                        continue;
                    }
                    if closed {
                        points.push(points[0]);
                    } else {
                        reserve(&mut points, width);
                    }
                    points.dedup_by(|a, b| a.distance(*b) < 0.0001);
                    if points.len() < 2 {
                        continue;
                    }
                    let feature = if closed {
                        Feature::Wall
                    } else if road.role == Role::Top {
                        Feature::Skin
                    } else {
                        Feature::Other
                    };
                    let span: Vec<_> = points.into_iter().map(|p| station(p, layer.z)).collect();
                    if let Some(paint) = paint
                        && (wall || dense)
                    {
                        for (id, run) in paint.runs(&span, *tool, min.z, closed) {
                            model.deposit(&run, id, feature, first)?;
                            first = false;
                        }
                    } else {
                        model.deposit(&span, *tool, feature, first)?;
                        first = false;
                    }
                }
            }
        }
        ensure!(
            !model.segments.is_empty(),
            "No printable paths. The model may be too thin."
        );
        model.low = min.truncate().extend(0.);
        model.high = max.truncate().extend(extent.z);
        Ok(model)
    }
}

#[test]
fn repairs_only_a_single_small_triangular_gap() {
    let a = [0., 0., 0.];
    let b = [0.1, 0., 0.];
    let c = [0., 0., 0.1];
    let d = [0., 1., 0.];
    let mut faces = [[a, b, d], [d, b, c], [a, c, d]];
    assert_eq!(Planes::new(&faces).at(0.05).unwrap().len(), 1);
    assert!(Planes::new(&faces[..2]).at(0.05).is_err());
    faces[1][2][2] = 0.5;
    faces[2][1][2] = 0.5;
    assert!(Planes::new(&faces).at(0.05).is_err());
}
