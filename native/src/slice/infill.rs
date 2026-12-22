use super::{Loops, Pattern, Road, Role, inset, loops};
use anyhow::{Result, ensure};
use clipper2_rust::PathsD;
use glam::DVec2;
use std::{
    collections::BTreeMap,
    f64::consts::{PI, SQRT_2, TAU},
};

const LIMIT: usize = 1_000_000;

#[derive(Clone, Copy)]
struct Crossing {
    u: f64,
    edge: usize,
}

// Count crossings on a half-open interval so a vertex shared by two
// edges is counted once. Pair across all loops to leave holes empty.
pub(super) fn scan_edges(
    polygons: &Loops,
    spacing: f64,
    axis: usize,
    offset: f64,
    mut emit: impl FnMut(i64, [DVec2; 2], [usize; 2]) -> Result<()>,
) -> Result<()> {
    let mut rows = BTreeMap::<i64, Vec<Crossing>>::new();
    let mut offset_edge = 0;
    let mut count = 0;
    for path in polygons {
        let Some(&last) = path.last() else { continue };
        let mut a = last;
        for (j, &b) in path.iter().enumerate() {
            let edge = offset_edge + j;
            let lo = a[axis].min(b[axis]);
            let hi = a[axis].max(b[axis]);
            let mut i = ((lo - offset) / spacing).ceil() as i64;
            while (i as f64) * spacing + offset < hi {
                count += 1;
                ensure!(count <= LIMIT, "Layer is too complex.");
                let t = (i as f64 * spacing + offset - a[axis]) / (b[axis] - a[axis]);
                rows.entry(i).or_default().push(Crossing {
                    u: a[1 - axis] + t * (b[1 - axis] - a[1 - axis]),
                    edge,
                });
                i += 1;
            }
            a = b;
        }
        offset_edge += path.len();
    }
    for (i, mut row) in rows {
        row.sort_unstable_by(|a, b| a.u.total_cmp(&b.u));
        let v = i as f64 * spacing + offset;
        let point = |u| {
            if axis == 0 {
                DVec2::new(v, u)
            } else {
                DVec2::new(u, v)
            }
        };
        for pair in row.as_chunks::<2>().0 {
            if pair[1].u - pair[0].u >= 0.0001 {
                emit(i, pair.map(|c| point(c.u)), pair.map(|c| c.edge))?;
            }
        }
    }
    Ok(())
}

pub(super) fn scan(
    polygons: &Loops,
    spacing: f64,
    axis: usize,
    offset: f64,
    mut emit: impl FnMut(DVec2, DVec2) -> Result<()>,
) -> Result<()> {
    scan_edges(polygons, spacing, axis, offset, |_, [a, b], _| emit(a, b))
}

// Edges are numbered by their end vertex, just as in scan_edges.
pub(super) fn edges(polygons: &Loops) -> Vec<[DVec2; 2]> {
    polygons
        .iter()
        .flat_map(|p| {
            p.iter()
                .enumerate()
                .map(|(i, &b)| [p[(i + p.len() - 1) % p.len()], b])
        })
        .collect()
}

// Stay on one contour until the next row. A reversal or a long detour
// starts a new road instead of bridging a hole or a separate island.
pub(super) fn solid(
    polygons: &Loops,
    spacing: f64,
    degrees: f64,
    roads: &mut Vec<Road>,
) -> Result<()> {
    let rotation = DVec2::from_angle(degrees.to_radians());
    let flat = rotate_back(polygons, rotation);
    let boundary = edges(&flat);
    let mut adjacent = Vec::new();
    for p in &flat {
        let base = adjacent.len();
        for i in 0..p.len() {
            adjacent.push([base + (i + p.len() - 1) % p.len(), base + (i + 1) % p.len()]);
        }
    }
    let mut ends = BTreeMap::<usize, (i64, usize, Vec<DVec2>)>::new();
    scan_edges(&flat, spacing, 1, 0., |row, points, edges| {
        let start = row.rem_euclid(2) as usize;
        let a = rotation.rotate(points[start]);
        let b = rotation.rotate(points[1 - start]);
        let index = if let Some((prev, id, turn)) = ends.remove(&edges[start])
            && prev == row - 1
        {
            roads[id].points.extend(turn);
            roads[id].points.extend([a, b]);
            id
        } else {
            roads.push(Road::new(vec![a, b], Role::Dense));
            roads.len() - 1
        };
        let mut edge = edges[1 - start];
        let mut from = points[1 - start];
        let target = (row + 1) as f64 * spacing;
        let mut turn = Vec::new();
        let mut budget = 2. * spacing;
        let up = usize::from(boundary[edge][1].y > boundary[edge][0].y);
        loop {
            let tip = boundary[edge][up];
            if tip.y < from.y {
                break;
            }
            if tip.y > target {
                let next = from.lerp(tip, (target - from.y) / (tip.y - from.y));
                if from.distance(next) <= budget {
                    ends.insert(edge, (row, index, turn));
                }
                break;
            }
            budget -= tip.distance(from);
            if budget <= 0. {
                break;
            }
            if tip != from {
                turn.push(rotation.rotate(tip));
            }
            from = tip;
            edge = adjacent[edge][up];
        }
        Ok(())
    })
}

fn rotate_back(polygons: &Loops, rotation: DVec2) -> Loops {
    let inverse = DVec2::new(rotation.x, -rotation.y);
    polygons
        .iter()
        .map(|poly| poly.iter().map(|p| inverse.rotate(*p)).collect())
        .collect()
}

pub(super) fn angled(
    polygons: &Loops,
    spacing: f64,
    degrees: f64,
    offset: f64,
    mut emit: impl FnMut(Vec<DVec2>),
) -> Result<()> {
    let rotation = DVec2::from_angle(degrees.to_radians());
    let flat = rotate_back(polygons, rotation);
    scan(&flat, spacing, 1, offset, |a, b| {
        emit(vec![rotation.rotate(a), rotation.rotate(b)]);
        Ok(())
    })
}

fn knots(a: f64, b: f64, step: f64) -> impl Iterator<Item = f64> {
    let direction = (b - a).signum();
    let first = (direction * a / step).floor() as i64 + 1;
    (first..)
        .take_while(move |&i| (i as f64) * step < direction * b)
        .map(move |i| direction * i as f64 * step)
}

// Flatten both branches of the gyroid into scan lines. Subdivide the
// boundary at each wave knot before clipping, then undo the deformation.
fn gyroid(polygons: &Loops, spacing: f64, z: f64, mut emit: impl FnMut(Vec<DVec2>)) -> Result<()> {
    let period = 2.45 * spacing;
    let (s, c) = (z * TAU / period).sin_cos();
    let swap = s.abs() > c.abs();
    let orient = |v: DVec2| if swap { DVec2::new(v.y, v.x) } else { v };
    const N: usize = 24;
    let step = period / N as f64;
    for branch in [false, true] {
        let wave: [f64; N] = std::array::from_fn(|i| {
            let (sin, cos) = (i as f64 * TAU / N as f64).sin_cos();
            let (a, b, d) = if swap {
                (cos, s, -c * sin)
            } else {
                (c, sin, -s * cos)
            };
            let angle = (d / a.hypot(b)).clamp(-1., 1.).asin();
            let phase = if !swap && c < 0. {
                PI + (b / a).atan()
            } else {
                b.atan2(a)
            };
            ((if branch { PI - angle } else { angle }) - phase) * period / TAU
        });
        let shift = |x: f64| {
            let t = x / step;
            let i = (t.floor() as i64).rem_euclid(N as i64) as usize;
            wave[i] + (t - t.floor()) * (wave[(i + 1) % N] - wave[i])
        };
        let mut flat = Vec::new();
        let mut vertices = 0;
        for poly in polygons {
            let Some(&last) = poly.last() else { continue };
            let mut a = orient(last);
            let mut line = Vec::new();
            for &p in poly {
                let b = orient(p);
                for x in knots(a.x, b.x, step) {
                    vertices += 1;
                    ensure!(vertices <= LIMIT, "Layer is too complex.");
                    line.push(DVec2::new(
                        x,
                        a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x) - shift(x),
                    ));
                }
                line.push(DVec2::new(b.x, b.y - shift(b.x)));
                a = b;
            }
            flat.push(line);
        }
        scan(&flat, period, 1, 0., |a, b| {
            let point = |x| orient(DVec2::new(x, a.y + shift(x)));
            let mut line = vec![point(a.x)];
            for x in knots(a.x, b.x, step) {
                vertices += 1;
                ensure!(vertices <= LIMIT, "Layer is too complex.");
                line.push(point(x));
            }
            line.push(point(b.x));
            emit(line);
            Ok(())
        })?;
    }
    Ok(())
}

pub(super) fn fill(
    core: &PathsD,
    pattern: Pattern,
    spacing: f64,
    layer: usize,
    z: f64,
    roads: &mut Vec<Road>,
) -> Result<()> {
    if core.is_empty() {
        return Ok(());
    }
    let polygons = loops(core);
    let mut emit = |points| roads.push(Road::new(points, Role::Infill));
    use Pattern::*;
    match pattern {
        Concentric => {
            let mut distance = spacing / 2.;
            loop {
                let rings = inset(core, distance);
                if rings.is_empty() {
                    break;
                }
                for points in loops(&rings) {
                    roads.push(Road::new(points, Role::Ring));
                }
                distance += spacing;
            }
        }
        Gyroid => gyroid(&polygons, spacing, z, emit)?,
        Rectilinear | Aligned | Grid => {
            let pitch = if pattern == Grid {
                spacing * 2.
            } else {
                spacing
            };
            for axis in 0..=1 {
                if pattern == Rectilinear && axis != layer % 2 || pattern == Aligned && axis != 0 {
                    continue;
                }
                scan(&polygons, pitch, axis, 0., |a, b| {
                    emit(vec![a, b]);
                    Ok(())
                })?;
            }
        }
        Stars | Cubic | Triangles => {
            for angle in [0., 120., 240.] {
                let offset = match pattern {
                    Cubic => z / SQRT_2,
                    Stars if angle == 0. => 1.5 * spacing,
                    _ => 0.,
                };
                angled(&polygons, spacing * 3., angle, offset, &mut emit)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rect(x: f64, y: f64, w: f64, h: f64) -> Vec<DVec2> {
        [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
            .map(DVec2::from_array)
            .to_vec()
    }

    #[test]
    fn solid_rows_alternate_in_a_single_run() -> Result<()> {
        let mut roads = vec![];
        solid(&vec![rect(0., -0.1, 10., 4.)], 0.5, 0., &mut roads)?;
        assert_eq!(roads.len(), 1);
        assert_eq!(roads[0].points.len(), 16);
        for (row, span) in roads[0].points.as_chunks::<2>().0.iter().enumerate() {
            assert_eq!(span[0].y, row as f64 * 0.5);
            assert_eq!(span[0].x < span[1].x, row % 2 == 0);
        }
        Ok(())
    }

    #[test]
    fn turns_follow_hole_boundaries_and_never_jump_between_islands() -> Result<()> {
        let polygons = vec![
            rect(0., 0., 10., 10.),
            rect(3., 3., 4., 4.),
            rect(10.1, 0., 2., 10.),
        ];
        for angle in [0., 45., -45.] {
            let mut roads = vec![];
            solid(&polygons, 0.4, angle, &mut roads)?;
            assert!(roads.iter().any(|r| r.points.len() > 2));
            for road in roads {
                for edge in road.points.windows(2) {
                    let steps = (edge[0].distance(edge[1]) / 0.025).ceil() as usize;
                    for i in 0..steps {
                        let p = edge[0].lerp(edge[1], i as f64 / steps as f64);
                        assert!(!(10.001..10.099).contains(&p.x));
                        assert!((p - DVec2::splat(5.)).abs().max_element() >= 1.999, "{p:?}");
                    }
                }
            }
        }
        Ok(())
    }
    #[test]
    fn gyroid_tracks_both_periodic_branches() -> Result<()> {
        let square = vec![vec![
            DVec2::new(-10., -10.),
            DVec2::new(10., -10.),
            DVec2::new(10., 10.),
            DVec2::new(-10., 10.),
        ]];
        let period = 2.45 * 3.;
        let k = TAU / period;
        for i in 0..32 {
            let z = period * i as f64 / 32.;
            let mut length = 0.;
            gyroid(&square, 3., z, |points| {
                for edge in points.windows(2) {
                    length += edge[0].distance(edge[1]);
                    let p = (edge[0] + edge[1]) * k / 2.;
                    let error = p.x.sin() * p.y.cos()
                        + p.y.sin() * (k * z).cos()
                        + (k * z).sin() * p.x.cos();
                    assert!(error.abs() < 0.06);
                }
            })?;
            assert!((90.0..180.).contains(&length));
        }
        Ok(())
    }
}
