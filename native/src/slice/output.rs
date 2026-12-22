//! Shared path preparation for native meshes and browser contour batches.
use super::{CONFIG, FuzzySkin, Layer, Role, spiral, texture};
use crate::{Feature, Model, Station};
use anyhow::Result;
use glam::{DVec2, DVec3};

pub(crate) trait Lookup {
    fn lookup(&self, p: DVec3, depth: f64, base: u8) -> u8;
}
pub(crate) struct Source<'a> {
    pub index: usize,
    pub tool: u8,
    pub min_z: f64,
    pub spiral: bool,
    pub paint: Option<&'a dyn Lookup>,
}
pub(crate) struct Output {
    previous: Vec<DVec2>,
    distance: f64,
    pub seed: u32,
    last: Option<usize>,
    pub defer: bool,
    pending: Vec<(Vec<Station>, u8, Feature, bool)>,
}
impl Default for Output {
    fn default() -> Self {
        Self {
            previous: vec![],
            distance: 0.,
            seed: 1,
            last: None,
            defer: false,
            pending: vec![],
        }
    }
}
impl Output {
    fn push(
        &mut self,
        model: &mut Model,
        mut span: Vec<Station>,
        tool: u8,
        feature: Feature,
        index: usize,
    ) -> Result<()> {
        if span.len() < 2 {
            return Ok(());
        }
        if span[0].p != span.last().unwrap().p {
            reserve(&mut span);
        }
        let first = self.last != Some(index);
        self.last = Some(index);
        if self.defer {
            self.pending.push((span, tool, feature, first));
            Ok(())
        } else {
            model.deposit(&span, tool, feature, first)
        }
    }
    #[cfg(target_arch = "wasm32")]
    pub fn flush(&mut self, model: &mut Model) -> Result<()> {
        for (path, tool, feature, first) in self.pending.drain(..) {
            model.deposit(&path, tool, feature, first)?;
        }
        Ok(())
    }
    pub fn texture(&mut self, layer: &mut Layer, index: usize, fuzzy: FuzzySkin) -> Result<()> {
        if index > 0 {
            for road in &mut layer.roads {
                if road.role == Role::Outer || (road.role == Role::Inner && fuzzy.all) {
                    texture(road, fuzzy.spacing, fuzzy.thickness, &mut self.seed)?;
                }
            }
        }
        Ok(())
    }
    pub fn layer(
        &mut self,
        model: &mut Model,
        mut layer: Layer,
        source: Source<'_>,
        fuzzy: Option<FuzzySkin>,
    ) -> Result<()> {
        let Source {
            index: i,
            tool,
            min_z,
            spiral: spiral_vase,
            paint,
        } = source;
        if !spiral_vase && let Some(fuzzy) = fuzzy {
            self.texture(&mut layer, i, fuzzy)?;
        }
        for road in layer.roads {
            let mut points = road.points;
            let wall = matches!(road.role, Role::Outer | Role::Inner);
            let closed = wall || matches!(road.role, Role::Ring | Role::Shell);
            let dense = matches!(road.role, Role::Dense | Role::Gap | Role::Shell);
            let width = match road.role {
                Role::Dense => layer.skin_width,
                _ => layer.width,
            };
            let station = |p: DVec2, z| Station {
                p: p.extend(z),
                h: layer.height,
                w: width,
            };
            if spiral_vase && wall {
                if i >= CONFIG.skin_layers {
                    let turn = spiral(&self.previous, &mut points, layer.z, layer.height)?;
                    let span: Vec<_> = turn
                        .points
                        .into_iter()
                        .zip(turn.spiral_z)
                        .map(|(p, z)| station(p, z))
                        .collect();
                    model.sweep(
                        &span,
                        tool,
                        Feature::OuterSpan,
                        true,
                        Some(&mut self.distance),
                    )?;
                    self.previous = points;
                    continue;
                }
                self.previous = points.clone();
            }
            let mut span: Vec<_> = points
                .into_iter()
                .enumerate()
                .map(|(i, p)| Station {
                    w: road.widths.get(i).copied().unwrap_or(width),
                    ..station(p, layer.z)
                })
                .collect();
            if closed && !span.is_empty() {
                span.push(span[0]);
            }
            span.dedup_by(|a, b| a.distance(b.p) < 0.0001);
            if span.len() < 2 {
                continue;
            }
            let feature = if road.role == Role::Outer {
                Feature::Outer
            } else if closed {
                Feature::Wall
            } else if road.role == Role::Dense {
                Feature::Skin
            } else {
                Feature::Other
            };

            if let Some(paint) = paint
                && (wall || dense)
            {
                let painted = runs(paint, &span, tool, min_z, closed);
                let split = closed && painted.len() > 1;
                for (id, run) in painted {
                    self.push(
                        model,
                        run,
                        id,
                        if split && feature == Feature::Outer {
                            Feature::OuterSpan
                        } else if split {
                            Feature::Other
                        } else {
                            feature
                        },
                        i,
                    )?;
                }
            } else {
                self.push(model, span, tool, feature, i)?;
            }
        }

        Ok(())
    }
}

fn runs(
    paint: &dyn Lookup,
    path: &[Station],
    base: u8,
    min_z: f64,
    closed: bool,
) -> Vec<(u8, Vec<Station>)> {
    let mut runs: Vec<(u8, Vec<Station>)> = vec![];
    for pair in path.windows(2) {
        let [a, b] = [pair[0], pair[1]];
        let steps = (a.distance(b.p) / 0.2).ceil().max(1.) as usize;
        for i in 0..steps {
            let mut p = a.p + (b.p - a.p) * ((i as f64 + 0.5) / steps as f64);
            p.z = min_z + a.p.z - a.h / 2.;
            let width = a.w + (b.w - a.w) * (i as f64 + 0.5) / steps as f64;
            let tool = paint.lookup(p, (2. * width).max(3. * a.h), base);
            if runs.last().is_none_or(|r| r.0 != tool) {
                let start = Station {
                    p: a.p + (b.p - a.p) * i as f64 / steps as f64,
                    w: a.w + (b.w - a.w) * i as f64 / steps as f64,
                    ..a
                };
                if i != 0 {
                    runs.last_mut().unwrap().1.push(start);
                }
                runs.push((tool, vec![start]));
            }
        }
        runs.last_mut().unwrap().1.push(b);
    }
    // A closed loop holds its first run until the last color is known.
    // Keep extrusion order stable for inclusion noise and ring sampling.
    if closed && runs.len() > 1 {
        let first = runs.remove(0);
        if first.0 == runs.last().unwrap().0 {
            runs.last_mut().unwrap().1.extend_from_slice(&first.1[1..]);
        } else {
            runs.insert(runs.len() - 1, first);
        }
    }
    runs
}

// Trim open roads after paint splitting, leaving room for rounded ends.
fn reserve(points: &mut Vec<Station>) {
    let length: f64 = points.windows(2).map(|p| p[0].distance(p[1].p)).sum();
    let inset = (length / 3.).min(points[0].w / 3.);
    let mut start = 0;
    let mut end = points.len() - 1;
    let mut left = inset;
    let mut right = inset;
    while start + 1 < end && points[start].distance(points[start + 1].p) <= left + 0.0001 {
        left -= points[start].distance(points[start + 1].p);
        start += 1;
    }
    while end > start + 1 && points[end].distance(points[end - 1].p) <= right + 0.0001 {
        right -= points[end].distance(points[end - 1].p);
        end -= 1;
    }
    let at = |a: Station, b: Station, d: f64| Station {
        p: a.p + (b.p - a.p) * (d / a.distance(b.p)),
        ..a
    };
    let a = at(points[start], points[start + 1], left);
    let b = at(points[end], points[end - 1], right);
    if end == start + 1 && a.distance(b.p) < 0.0001 {
        return;
    }
    points[start] = a;
    points[end] = b;
    points.truncate(end + 1);
    points.drain(..start);
}

#[test]
fn painted_loop_joins_across_the_start_vertex() {
    struct Split;
    impl Lookup for Split {
        fn lookup(&self, p: DVec3, _: f64, _: u8) -> u8 {
            u8::from(p.x > 1.)
        }
    }
    let path = [[0., 0.], [2., 0.], [2., 2.], [0., 2.], [0., 0.]].map(|[x, y]| Station {
        p: DVec3::new(x, y, 0.2),
        w: 0.45,
        h: 0.2,
    });
    let paths = runs(&Split, &path, 0, 0., true);
    assert_eq!(paths.len(), 2);
    let left = &paths.iter().find(|r| r.0 == 0).unwrap().1;
    assert_eq!(
        left.iter()
            .map(|s| s.p.truncate().to_array())
            .collect::<Vec<_>>(),
        [[1., 2.], [0., 2.], [0., 0.], [1., 0.]]
    );
    assert!(paths.iter().all(|(_, p)| p[0].p != p.last().unwrap().p));
}

#[test]
fn color_boundary_at_seam_keeps_intermediate_runs_first() {
    struct Quadrants;
    impl Lookup for Quadrants {
        fn lookup(&self, p: DVec3, _: f64, _: u8) -> u8 {
            if p.y == 0. {
                0
            } else if p.x == 2. {
                1
            } else {
                2
            }
        }
    }
    let path = [[0., 0.], [2., 0.], [2., 2.], [0., 2.], [0., 0.]].map(|[x, y]| Station {
        p: DVec3::new(x, y, 0.2),
        w: 0.45,
        h: 0.2,
    });
    let order: Vec<_> = runs(&Quadrants, &path, 0, 0., true)
        .into_iter()
        .map(|r| r.0)
        .collect();
    assert_eq!(order, [1, 0, 2]);
}
