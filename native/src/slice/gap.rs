//! Contour reinforcement and centerlines for narrow shells.
use super::{Layer, PRECISION, Road, Role, infill, inset, loops};
use anyhow::Result;
use clipper2_rust::{FillRule, PathsD, difference_d, intersect_d};
use glam::DVec2;
use std::collections::VecDeque;

// An inward offset removes narrow channels. Restore the wider regions without
// extending the mitered corners beyond the original contour.
pub(super) fn opening(region: &PathsD, radius: f64) -> PathsD {
    restore(region, &inset(region, radius), radius)
}

fn restore(region: &PathsD, seed: &PathsD, radius: f64) -> PathsD {
    if seed.is_empty() {
        return vec![];
    }
    intersect_d(region, &inset(seed, -radius), FillRule::NonZero, PRECISION)
}

struct Strand {
    points: Vec<DVec2>,
    widths: Vec<f64>,
}

impl Strand {
    fn finish(self, layer: &mut Layer) {
        if self.points.len() < 4 {
            return;
        }

        // The last scan can hit an end cap instead of the opposite wall.
        // Drop the resulting hook before rounding the ends of the bead.
        let hook = |a: DVec2, b: DVec2, c: DVec2| (a - 2. * b + c).length() > 0.01;
        let p = &self.points;
        let n = p.len();
        let first = usize::from(hook(p[0], p[1], p[2]));
        let last = n - usize::from(hook(p[n - 1], p[n - 2], p[n - 3]));
        let mut road = Road::new(vec![], Role::Gap);
        for i in first..last {
            let left = self.widths[i.saturating_sub(1)];
            let right = self.widths[i.min(n - 2)];
            road.sample(p[i], (left + right) / 2.);
        }
        layer.roads.push(road);
    }
}

// Below one and a half pitches a pair of beads would overlap too much.
pub(super) fn split(region: &PathsD, pitch: f64, layer: &mut Layer) -> Result<PathsD> {
    let wide = opening(region, pitch * 0.75);
    fill(region, &wide, pitch, layer)?;
    Ok(wide)
}

fn fill(region: &PathsD, wide: &PathsD, pitch: f64, layer: &mut Layer) -> Result<()> {
    let channels = loops(&difference_d(region, wide, FillRule::NonZero, PRECISION));
    let start = layer.roads.len();
    let step = pitch * 0.5;
    // Trace the middle of each slot along its dominant axis. Project the scan
    // width onto the local normal so diagonal channels get the same flow.
    for axis in 0..2 {
        let mut active = VecDeque::<Strand>::new();
        let other = 1 - axis;
        // Give exact 45 degree segments to the X sweep only.
        let limit = step * if axis == 0 { 1.00001 } else { 0.99999 };
        infill::scan(&channels, step, axis, 0., |a, b| {
            let p = (a + b) * 0.5;
            let span = b[other] - a[other];
            if span < pitch * 0.5 || span > pitch * 2.2 {
                return Ok(());
            }
            while let Some(strand) = active.front() {
                let prev = *strand.points.last().unwrap();
                let advance = p[axis] - prev[axis];
                if advance < step * 0.5 {
                    break;
                }
                let delta = p[other] - prev[other];
                if advance < step * 1.5 && delta < -limit {
                    break;
                }
                let mut strand = active.pop_front().unwrap();
                if advance < step * 1.5 && delta.abs() <= limit {
                    let projected = span * step / step.hypot(delta);
                    if projected < step {
                        strand.finish(layer);
                        return Ok(());
                    }
                    let width = projected + layer.width - pitch;
                    strand
                        .widths
                        .push(width.clamp(layer.height, layer.width * 1.5));
                    strand.points.push(p);
                    active.push_back(strand);
                    return Ok(());
                }
                strand.finish(layer);
            }
            active.push_back(Strand {
                points: vec![p],
                widths: vec![],
            });
            Ok(())
        })?;
        for strand in active {
            strand.finish(layer);
        }
    }
    if layer.roads.len() > start + 1 {
        connect(layer, start, &channels, pitch);
    }
    Ok(())
}

// The two sweeps exchange responsibility near 45 degrees. Join their ends
// only along the strand tangent and entirely inside the same channel.
fn connect(layer: &mut Layer, start: usize, channels: &super::Loops, pitch: f64) {
    let mut pending = layer.roads.split_off(start);
    let edges = infill::edges(channels);
    let clear = |a: DVec2, b: DVec2| {
        edges.iter().all(|&[c, d]| {
            let ab = b - a;
            let cd = d - c;
            ab.perp_dot(c - a) * ab.perp_dot(d - a) > 0.
                || cd.perp_dot(a - c) * cd.perp_dot(b - c) > 0.
        })
    };
    let reverse = |r: &mut Road| {
        r.points.reverse();
        r.widths.reverse();
    };
    // Bound the optional search even for layers with many isolated slivers.
    let mut budget = 1_000_000usize;
    while let Some(mut road) = pending.pop() {
        for _ in 0..2 {
            reverse(&mut road);
            loop {
                let p = &road.points;
                let a = p[p.len() - 1];
                let dir = (a - p[p.len() - 2]).normalize_or_zero();
                if a == p[0] || budget == 0 {
                    break;
                }
                let mut best = None;
                // Each sweep may lose its final sample to end-cap trimming.
                let mut distance = pitch * 2.7;
                for (i, other) in pending.iter().chain([&road]).enumerate() {
                    let q = &other.points;
                    budget = budget.saturating_sub(1);
                    if budget == 0 {
                        break;
                    }
                    for (flip, b, next) in
                        [(false, q[0], q[1]), (true, q[q.len() - 1], q[q.len() - 2])]
                    {
                        if flip && i == pending.len() {
                            continue;
                        }
                        let d = b - a;
                        let len = d.length();
                        if len >= distance
                            || d.dot(dir) < 0.6 * len
                            || d.dot((next - b).normalize_or_zero()) < 0.6 * len
                        {
                            continue;
                        }
                        budget = budget.saturating_sub(edges.len());
                        if budget > 0 && clear(a, b) {
                            distance = len;
                            best = Some((i, flip));
                        }
                    }
                }
                let Some((i, flip)) = best else { break };
                if i == pending.len() {
                    road.points.push(road.points[0]);
                    road.widths.push(road.widths[0]);
                    break;
                }
                let mut next = pending.swap_remove(i);
                if flip {
                    reverse(&mut next);
                }
                road.points.extend(next.points);
                road.widths.extend(next.widths);
            }
        }
        layer.roads.push(road);
    }
}

// A narrow branch ends in one open centerline. Only the wider part of
// the same contour gets a closed pair, so the two never occupy the same slot.
pub(super) fn perimeters(
    region: &PathsD,
    role: Role,
    pitch: f64,
    layer: &mut Layer,
) -> Result<PathsD> {
    let start = layer.roads.len();
    let wide = split(region, pitch, layer)?;
    // A tiny island may fit a loop but be too short to trace a stable
    // centerline. Keep its original perimeter when the layer would vanish.
    let centers = if role == Role::Outer && wide.is_empty() && layer.roads.len() == start {
        region
    } else {
        &wide
    };
    let rings = inset(centers, pitch / 2.);
    super::wall::rings(
        loops(&clipper2_rust::simplify_paths(&rings, 0.01, true)),
        role,
        pitch,
        layer,
    )?;
    Ok(wide)
}

// Narrow shells follow the wall. Leave the middle of broad solid patches
// for the normal alternating hatch.
pub(super) fn shell(mut region: PathsD, pitch: f64, layer: &mut Layer) -> Result<PathsD> {
    for _ in 0..super::CONFIG.skin_layers {
        if region.is_empty() {
            break;
        }
        let wide = perimeters(&region, Role::Shell, pitch, layer)?;
        region = inset(&wide, pitch);
    }
    Ok(region)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::slice::{SliceSettings, paths};

    fn strip(width: f64, angle: f64) -> PathsD {
        let rotation = DVec2::from_angle(angle);
        paths(&vec![
            [
                [-5., -width / 2.],
                [5., -width / 2.],
                [5., width / 2.],
                [-5., width / 2.],
            ]
            .map(|p| rotation.rotate(DVec2::from_array(p)))
            .to_vec(),
        ])
    }

    #[test]
    fn tiny_triangle_keeps_a_printable_outline() -> Result<()> {
        let section = paths(&vec![vec![DVec2::ZERO, DVec2::X * 0.9, DVec2::Y * 0.9]]);
        let layer = SliceSettings::default().plan(0, 1., &section, std::iter::empty())?;
        assert_eq!(layer.roads.len(), 1);
        assert!(layer.roads[0].role == Role::Outer);
        Ok(())
    }

    #[test]
    fn narrow_break_separates_collinear_single_walls() -> Result<()> {
        let mut section = strip(0.55, 0.);
        let mut other = section[0].clone();
        for p in &mut other {
            p.x += 10.15;
        }
        section.push(other);
        let layer = SliceSettings::default().plan(5, 4., &section, std::iter::once(&section))?;
        assert_eq!(layer.roads.len(), 2);
        for r in layer.roads {
            assert!(r.role == Role::Gap);
            assert!(r.points.iter().all(|p| p.x <= 5.) || r.points.iter().all(|p| p.x >= 5.15));
        }
        Ok(())
    }

    #[test]
    fn diagonal_rib_keeps_the_same_pass_count() -> Result<()> {
        for angle in [0., std::f64::consts::FRAC_PI_4] {
            for (width, expected) in [(0.55, 1), (1.03, 2), (1.4, 3), (1.55, 4)] {
                let section = strip(width, angle);
                let layer =
                    SliceSettings::default().plan(5, 4., &section, std::iter::once(&section))?;
                let passes: usize = layer
                    .roads
                    .iter()
                    .map(|r| if r.role == Role::Gap { 1 } else { 2 })
                    .sum();
                assert_eq!(passes, expected, "width {width}, angle {angle}");
            }
        }
        Ok(())
    }

    #[test]
    fn thin_annulus_has_one_continuous_middle_wall() -> Result<()> {
        let circle = |r: f64, sign: f64| {
            (0..96)
                .map(|i| DVec2::from_angle(sign * std::f64::consts::TAU * i as f64 / 96.) * r)
                .collect()
        };
        let section = paths(&vec![circle(3., 1.), circle(1.65, -1.)]);
        let layer = SliceSettings::default().plan(5, 4., &section, std::iter::once(&section))?;
        assert_eq!(layer.roads.len(), 3);
        let center = layer.roads.iter().find(|r| r.role == Role::Gap).unwrap();
        assert_eq!(center.points.first(), center.points.last());
        assert!(
            center
                .points
                .iter()
                .all(|p| (p.length() - 2.325).abs() < 0.06)
        );
        Ok(())
    }

    #[test]
    fn thin_fins_and_residual_slots_get_one_centerline() -> Result<()> {
        let settings = SliceSettings::default();
        for angle in [0., std::f64::consts::FRAC_PI_4, std::f64::consts::FRAC_PI_2] {
            for width in [0.32, 1.2, 2.05] {
                let section = strip(width, angle);
                let layer = settings.plan(5, 4., &section, std::iter::once(&section))?;
                let gaps: Vec<_> = layer
                    .roads
                    .iter()
                    .filter_map(|road| match road.role {
                        Role::Gap => Some((road.widths[0], &road.points)),
                        _ => None,
                    })
                    .collect();
                assert_eq!(gaps.len(), 1, "width {width}, angle {angle}");
                let (bead, line) = gaps[0];
                assert!((0.28..=0.5).contains(&bead));
                assert!(line[0].distance(*line.last().unwrap()) > 7.);
                assert!(
                    line.iter()
                        .all(|p| p.dot(DVec2::from_angle(angle).perp()).abs() < 0.02)
                );
            }
        }
        Ok(())
    }

    #[test]
    fn sloping_surface_reserves_wall_space_without_filling_the_center() -> Result<()> {
        let settings = SliceSettings {
            infill_density: 0,
            ..Default::default()
        };
        let section = strip(10., 0.);
        let vertical = settings.plan(5, 4., &section, std::iter::once(&section))?;
        assert_eq!(vertical.roads.len(), 2);
        let narrower = strip(8., 0.);
        let slope = settings.plan(5, 4., &section, std::iter::once(&narrower))?;
        assert!(slope.roads.iter().any(|r| r.role == Role::Shell));
        assert!(
            slope
                .roads
                .iter()
                .flat_map(|r| &r.points)
                .all(|p| p.y.abs() > 3.3 || p.x.abs() > 4.)
        );
        Ok(())
    }
}
