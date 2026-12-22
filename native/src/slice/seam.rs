//! Place exterior starts before texturing, painting and seam shaping.
use super::{Layer, Loops, Road, Role};
use glam::DVec2;

struct Outline<'a> {
    points: &'a [DVec2],
    low: DVec2,
    high: DVec2,
    hole: bool,
}

impl<'a> Outline<'a> {
    fn new(points: &'a [DVec2]) -> Self {
        let mut low = points[0];
        let mut high = low;
        let mut area = 0.;
        let mut prev = points[points.len() - 1];
        for &p in points {
            low = low.min(p);
            high = high.max(p);
            area += prev.perp_dot(p);
            prev = p;
        }
        Self {
            points,
            low,
            high,
            hole: area < 0.,
        }
    }
}

struct Candidate {
    point: DVec2,
    index: usize,
    fraction: Option<f64>,
    score: f64,
}

impl Candidate {
    fn compare(&self, other: &Self) -> std::cmp::Ordering {
        self.score
            .total_cmp(&other.score)
            .then(self.point.x.total_cmp(&other.point.x))
            .then(self.point.y.total_cmp(&other.point.y))
    }
}

// A centerline can extend half a bead beyond the previous centerline.
fn supported(below: &[Outline], p: DVec2, radius: f64) -> bool {
    let mut inside = false;
    for r in below {
        if (p + radius).cmplt(r.low).any() || (p - radius).cmpgt(r.high).any() {
            continue;
        }
        let mut a = r.points[r.points.len() - 1];
        for &b in r.points {
            let edge = b - a;
            let t = (p - a).dot(edge) / edge.length_squared();
            if p.distance_squared(a + edge * t.clamp(0., 1.)) <= radius * radius {
                return true;
            }
            if (a.y > p.y) != (b.y > p.y) && p.x < a.x + edge.x * (p.y - a.y) / edge.y {
                inside = !inside;
            }
            a = b;
        }
    }
    inside
}

fn place(road: &mut Road, below: &[Outline], width: f64, outer: bool) {
    let p = &road.points;
    let current = Outline::new(p);
    // Match islands by extent, independently of the polygon clipping order.
    let cost =
        |r: &Outline| current.low.distance_squared(r.low) + current.high.distance_squared(r.high);
    let last = below
        .iter()
        .filter(|r| {
            r.hole == current.hole
                && (current.high + width).cmpge(r.low).all()
                && (r.high + width).cmpge(current.low).all()
        })
        .min_by(|a, b| cost(a).total_cmp(&cost(b)));
    let anchor = last.map(|r| r.points[0]).unwrap_or(DVec2::new(
        (current.low.x + current.high.x) * 0.5,
        current.high.y,
    ));
    // Keep alignment local. A newly exposed corner across the model must
    // not pull an established seam away from its run.
    let weight = if last.is_some() {
        width
    } else {
        current.high.distance(current.low) + width
    };
    let mut candidates = Vec::with_capacity(p.len());
    for (i, &v) in p.iter().enumerate() {
        let a = p[(i + p.len() - 1) % p.len()];
        let edge = v - a;
        let outgoing = p[(i + 1) % p.len()] - v;
        // Clipper keeps material to the left on both outside and hole loops.
        let turn = edge.angle_to(outgoing);
        let rank = if !outer || turn < -0.55 {
            0.
        } else if turn > 0.55 {
            1.
        } else {
            2.
        };
        candidates.push(Candidate {
            point: v,
            index: i,
            fraction: None,
            score: v.distance(anchor) + weight * rank,
        });

        // Project onto smooth walls to avoid hopping between mesh vertices.
        if last.is_some() {
            let t = (anchor - a).dot(edge) / edge.length_squared();
            if t.min(1. - t) * edge.length() > 0.02 * width {
                let point = a + t * edge;
                candidates.push(Candidate {
                    point,
                    index: i,
                    fraction: Some(t),
                    score: point.distance(anchor) + if outer { 2. * weight } else { 0. },
                });
            }
        }
    }
    // Bound point-in-polygon tests on fully unsupported layers.
    if candidates.len() > 32 {
        candidates.select_nth_unstable_by(32, Candidate::compare);
        candidates.truncate(32);
    }
    candidates.sort_unstable_by(Candidate::compare);
    let mut choice = &candidates[0];
    if outer && last.is_some() {
        for c in &candidates {
            if c.score > choice.score + width * 2. {
                break;
            }
            if supported(below, c.point, width * 0.5) {
                choice = c;
                break;
            }
        }
    }
    let start = choice.index;
    if let Some(t) = choice.fraction {
        if !road.widths.is_empty() {
            let a = road.widths[(start + p.len() - 1) % p.len()];
            let b = road.widths[start];
            road.widths.insert(start, a + t * (b - a));
        }
        road.points.insert(start, choice.point);
    }
    road.points.rotate_left(start);
    if !road.widths.is_empty() {
        road.widths.rotate_left(start);
    }
}

// Only the last layer of each volume crosses a worker batch boundary.
pub(crate) fn align(layer: &mut Layer, previous: &mut Loops) {
    let below: Vec<_> = previous
        .iter()
        .filter(|p| p.len() >= 3)
        .map(|p| Outline::new(p))
        .collect();
    let mut next = Vec::new();
    for road in &mut layer.roads {
        if road.role == Role::Outer && road.points.len() >= 3 {
            place(road, &below, layer.width, true);
            next.push(road.points.clone());
        }
    }
    let outer: Vec<_> = next.iter().map(|p| Outline::new(p)).collect();
    for road in &mut layer.roads {
        if road.role == Role::Inner && road.points.len() >= 3 {
            place(road, &outer, layer.width, false);
        }
    }
    *previous = next;
}

#[cfg(test)]
mod tests {
    use super::*;
    use glam::dvec2;

    fn square(x: f64) -> Vec<DVec2> {
        vec![
            dvec2(x, 0.),
            dvec2(x + 10., 0.),
            dvec2(x + 10., 10.),
            dvec2(x, 10.),
        ]
    }

    #[test]
    fn first_seam_favors_a_recess_and_preserves_flow() {
        let mut road = Road::new(
            vec![
                DVec2::ZERO,
                dvec2(5., 0.),
                dvec2(5., 2.),
                dvec2(2., 2.),
                dvec2(2., 5.),
                dvec2(0., 5.),
            ],
            Role::Outer,
        );
        road.widths = vec![0.4, 0.41, 0.42, 0.43, 0.44, 0.45];
        place(&mut road, &[], 0.45, true);
        assert_eq!(road.points[0], dvec2(2., 2.));
        assert_eq!(road.widths, [0.43, 0.44, 0.45, 0.4, 0.41, 0.42]);
    }

    #[test]
    fn seam_follows_the_matching_island_across_reordered_loops() {
        let mut left = square(0.);
        left.rotate_left(1);
        let right = square(15.);
        let mut road = Road::new(square(0.), Role::Outer);
        road.points.rotate_left(3);
        place(
            &mut road,
            &[Outline::new(&right), Outline::new(&left)],
            0.45,
            true,
        );
        assert_eq!(road.points[0], left[0]);
    }

    #[test]
    fn projection_interpolates_width_on_the_closing_edge() {
        let mut prev = square(0.);
        prev.insert(0, dvec2(0., 4.));
        let mut road = Road::new(square(0.), Role::Outer);
        road.widths = vec![0.4, 0.4, 0.5, 0.5];
        place(&mut road, &[Outline::new(&prev)], 0.45, true);
        assert_eq!(road.points, prev);
        assert!((road.widths[0] - 0.44).abs() < 1e-8);
        assert_eq!(road.widths.len(), road.points.len());
    }

    #[test]
    fn nearby_supported_corner_wins_over_an_overhang() {
        let prev = square(0.);
        let mut road = Road::new(
            vec![
                dvec2(-0.3, 0.),
                dvec2(0.4, 0.),
                dvec2(10., 10.),
                dvec2(0., 10.),
            ],
            Role::Outer,
        );
        place(&mut road, &[Outline::new(&prev)], 0.45, true);
        assert_eq!(road.points[0], dvec2(0.4, 0.));
    }

    #[test]
    fn hole_in_previous_layer_only_supports_its_rim() {
        let outer = square(0.);
        let hole: Vec<_> = square(0.)
            .into_iter()
            .rev()
            .map(|p| p * 0.5 + DVec2::splat(2.))
            .collect();
        let below = [Outline::new(&outer), Outline::new(&hole)];
        assert!(!supported(&below, dvec2(4., 4.), 0.2));
        assert!(supported(&below, dvec2(2.1, 4.), 0.2));
    }
}
