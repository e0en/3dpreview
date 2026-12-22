//! Share a thin rib between its two opposing wall passes.
use super::{Layer, Loops, Road, Role, infill};
use anyhow::Result;

// Move the center by half the change in width to keep the exterior fixed.
// Only face-to-face walls participate. At wider spacings gap fill takes over.
pub(super) fn rings(rings: Loops, role: Role, pitch: f64, layer: &mut Layer) -> Result<()> {
    let edges = infill::edges(&rings);
    let normals: Vec<_> = edges
        .iter()
        .map(|[a, b]| (*b - *a).normalize_or_zero().perp())
        .collect();
    let mut samples = vec![Vec::new(); edges.len()];
    for axis in 0..2 {
        infill::scan_edges(&rings, pitch * 0.5, axis, 0., |_, p, ids| {
            let [a, b] = ids.map(|id| normals[id]);
            if a.dot(b) > -0.9 {
                return Ok(());
            }
            let normal = (a - b).normalize();
            if usize::from(normal.x.abs() > normal.y.abs()) != axis {
                return Ok(());
            }
            let distance = (p[1] - p[0]).dot(normal).abs();
            if distance >= 1.5 * pitch {
                return Ok(());
            }
            let change = ((distance - pitch) * 0.5).max(-0.3 * layer.width);
            for i in 0..2 {
                let id = ids[i];
                let [from, to] = edges[id];
                let t = p[i].distance(from);
                let end = p[i].distance(to);
                // Taper back to nominal flow at corners.
                let taper = (t.min(end) / pitch).min(1.);
                let delta = change * taper;
                if delta.abs() > 0.005 {
                    samples[id].push((t, p[i], delta));
                }
            }
            Ok(())
        })?;
    }
    let mut base = 0;
    for ring in rings {
        let count = ring.len();
        if samples[base..base + count].iter().all(Vec::is_empty) {
            layer.roads.push(Road::new(ring, role));
        } else {
            let mut road = Road::new(Vec::new(), role);
            for id in base..base + count {
                let [a, b] = edges[id];
                let points = &mut samples[id];
                points.sort_unstable_by(|x, y| x.0.total_cmp(&y.0));
                let mut prev = a;
                let direction = (b - a).normalize_or_zero();
                for &(_, p, delta) in points.iter() {
                    if p.distance(prev) > pitch * 2.1 {
                        if prev != a {
                            road.sample(prev + direction * pitch, layer.width);
                        }
                        road.sample(p - direction * pitch, layer.width);
                    }
                    road.sample(p + normals[id] * delta * 0.5, layer.width + delta);
                    prev = p;
                }
                if prev != a && prev.distance(b) > pitch * 1.6 {
                    road.sample(prev + direction * pitch, layer.width);
                }
                road.sample(b, layer.width);
            }
            layer.roads.push(road);
        }
        base += count;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::slice::{Role, SliceSettings, paths};
    use anyhow::Result;
    use glam::DVec2;

    #[test]
    fn one_taper_transitions_from_one_to_four_passes() -> Result<()> {
        // At the four probes the rib is 0.55, 1.00, 1.35 and 1.60 mm wide.
        let section = paths(&vec![
            [[0., 0.], [30., 0.], [30., 1.85], [0., 0.35]]
                .map(DVec2::from_array)
                .to_vec(),
        ]);
        let layer = SliceSettings::default().plan(5, 4., &section, std::iter::once(&section))?;
        for (x, count) in [(4., 1), (13., 2), (20., 3), (25., 4)] {
            let mut passes = 0;
            for road in &layer.roads {
                let n = road.points.len();
                let closed = road.role != Role::Gap;
                for i in 0..if closed { n } else { n - 1 } {
                    let a = road.points[i];
                    let b = road.points[(i + 1) % n];
                    if (a.x <= x) != (b.x <= x) {
                        passes += 1;
                    }
                }
            }
            assert_eq!(passes, count, "x={x}");
        }
        Ok(())
    }

    #[test]
    fn tapered_wall_changes_flow_and_keeps_the_outside_edge() -> Result<()> {
        // Both sides of the rib must fit between y=0 and y=0.65..0.98.
        let section = paths(&vec![
            [[0., 0.], [20., 0.], [20., 0.98], [0., 0.65]]
                .map(DVec2::from_array)
                .to_vec(),
        ]);
        let layer = SliceSettings::default().plan(5, 4., &section, std::iter::once(&section))?;
        let outer = layer.roads.iter().find(|r| r.role == Role::Outer).unwrap();
        assert_eq!(outer.widths.len(), outer.points.len());
        let mut thin = false;
        let mut thick = false;
        for (p, &w) in outer.points.iter().zip(&outer.widths) {
            if p.y < 0.3 {
                assert!((p.y - w / 2.).abs() < 0.001, "{p:?} {w}");
                thin |= w < 0.4;
                thick |= w > 0.47;
            }
        }
        assert!(thin && thick);
        Ok(())
    }

    #[test]
    fn tapered_gap_has_local_widths() -> Result<()> {
        let section = paths(&vec![
            [[0., 0.], [20., 0.], [20., 1.235], [0., 1.05]]
                .map(DVec2::from_array)
                .to_vec(),
        ]);
        let layer = SliceSettings::default().plan(5, 4., &section, std::iter::once(&section))?;
        let gap = layer.roads.iter().find(|r| r.role == Role::Gap).unwrap();
        let min = gap.widths.iter().copied().fold(f64::INFINITY, f64::min);
        let max = gap.widths.iter().copied().fold(0., f64::max);
        assert!(max - min > 0.12);
        Ok(())
    }
}
