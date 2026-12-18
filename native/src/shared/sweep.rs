//! Cross-sections in millimetres. The path follows the *top* of each bead.
use crate::bend::{self, CAP_ANGLES, STEP};
use glam::{DVec2, DVec3, Vec3};
use std::{f64::consts::PI, sync::LazyLock};

pub static CIRCLE: LazyLock<[DVec2; 8]> =
    LazyLock::new(|| std::array::from_fn(|j| DVec2::from_angle(PI * j as f64 / 4.)));

#[derive(Clone, Copy)]
pub enum Profile {
    Wall,
    Skin,
    Straight,
}

/// Signed progress from the incoming trim through the apex to the outgoing trim.
#[inline]
pub fn bend_fraction(step: usize, steps: usize) -> f64 {
    if steps == 0 {
        0.
    } else {
        2. * step as f64 / steps as f64 - 1.
    }
}

// The compact representation scales width and height. Detailed meshes apply
// the same transform to all eight points, preserving asymmetric deformation.
#[inline]
pub fn cap_transform(outward: DVec2, width: f64, angle: f64) -> (DVec2, f64) {
    (outward * (0.5 * width * angle.sin()), angle.cos())
}

pub struct Seam {
    pub length: f64,
    pub gap: f64,
    pub width: f64,
    pub start_flow: f64,
    pub end_flow: f64,
    pub wipe: f64,
}

impl Seam {
    pub fn shape(&self, mut p: Station, s: f64) -> Station {
        let Self {
            width,
            gap,
            length,
            start_flow,
            end_flow,
            wipe,
        } = *self;
        let arc = if s < length / 2. {
            s + gap / 2.
        } else {
            s - length - gap / 2.
        };
        let footprint = |x: f64, r: f64| {
            let t = (x.abs() / r).min(1.);
            (1. - t).powi(2) * (1. + 2. * t)
        };
        let shoulder = footprint(arc + gap / 2. + (0.28 - 0.16 * wipe) * width, 0.70 * width);
        let crease = footprint(arc - gap / 2. - 0.12 * width, 0.44 * width);
        let ridge = (0.16 + 0.42 * (end_flow - 1.)) * (1. - 0.6 * wipe) * shoulder;
        let recess = (0.13 + 0.5 * gap / width + 0.53 * (1. - start_flow)) * crease;
        p.w *= 1. + ridge - recess;
        let lift = p.h * 0.55 * ridge.max(0.);
        let tuck = p.h * 0.48 * recess.max(0.);
        p.p.z += lift;
        p.h += lift - tuck;
        p
    }
}

#[derive(Clone, Copy)]
pub struct Station {
    pub p: DVec3,
    pub w: f64,
    pub h: f64,
}
impl Station {
    pub fn ring(self, tangent: DVec2, tilt: f64, rise: DVec2) -> [Vec3; 8] {
        let mut ring = CIRCLE.map(|c| {
            (self.p.truncate() + tangent.perp() * (self.w * c.x / 2.))
                .extend(self.p.z + self.h * (c.y - 1.) / 2. + tilt * c.x)
                .as_vec3()
        });
        ring[1].z = (ring[1].z as f64 + rise.x) as f32;
        ring[3].z = (ring[3].z as f64 + rise.y) as f32;
        ring
    }

    #[inline]
    pub fn distance(self, p: DVec3) -> f64 {
        (self.p - p).truncate().length()
    }
    #[inline]
    fn mix(self, b: Self, t: f64) -> Self {
        Self {
            p: self.p + (b.p - self.p) * t,
            w: self.w + (b.w - self.w) * t,
            h: self.h + (b.h - self.h) * t,
        }
    }
    #[inline]
    fn cap(self, b: Self, angle: f64) -> Self {
        let axis = (self.p - b.p).truncate().normalize();
        let (offset, scale) = cap_transform(axis, self.w, angle);
        let h = self.h * scale;
        Self {
            p: self.p + offset.extend(0.5 * (h - self.h)),
            h,
            w: self.w * scale,
        }
    }
    #[inline]
    fn collar(self, b: Self) -> Self {
        self.mix(b, bend::collar_fraction(self.w, self.distance(b.p)))
    }
}

// The restart recess and stop ridge are sampled by distance,
// independent of how the slicer splits the wall into moves.
pub fn seam(path: &[Station]) -> Option<Vec<Station>> {
    if path.len() < 4 {
        return None;
    }
    let a = path[0];
    let b = path[path.len() - 1];
    let w = a.w.min(b.w);
    let gap = a.distance(b.p);
    if gap > w / 2. || path.iter().any(|v| v.p.z != a.p.z) {
        return None;
    }
    let delta = a.p - b.p;
    if delta.dot(b.p - path[path.len() - 2].p) < 0. || delta.dot(path[1].p - a.p) < 0. {
        return None;
    }
    let length: f64 = path.windows(2).map(|v| v[0].distance(v[1].p)).sum();
    if length < 3. * w {
        return None;
    }
    let mut cuts = [0.22 * w, 0.56 * w, length - 0.98 * w, length - 0.28 * w]
        .into_iter()
        .peekable();
    let seam = Seam {
        length,
        gap,
        width: w,
        start_flow: 1.,
        end_flow: 1.,
        wipe: 0.,
    };
    let mut result = vec![seam.shape(a, 0.)];
    let mut s = 0.;
    for pair in path.windows(2) {
        let d = pair[0].distance(pair[1].p);
        while let Some(t) = cuts.next_if(|t| *t <= s + d) {
            if (t - s).min(s + d - t) >= 0.0001 {
                result.push(seam.shape(pair[0].mix(pair[1], (t - s) / d), t));
            }
        }
        s += d;
        if s < length || gap >= 0.0001 {
            result.push(seam.shape(pair[1], s));
        }
    }
    result.push(result[0]);
    Some(result)
}

pub fn rounded(path: &[Station], feature: Profile, mut emit: impl FnMut(Station)) {
    if path.len() < 2 {
        return;
    }
    let last = path.len() - 1;
    let a = path[0];
    let b = path[last];
    let open = a.distance(b.p) > 0.;
    if open {
        for angle in CAP_ANGLES.into_iter().rev() {
            emit(a.cap(path[1], angle));
        }
    }
    emit(a);
    if open {
        emit(a.collar(path[1]));
    }
    for i in 1..last {
        let p = path[i];
        let prev = path[i - 1];
        let next = path[i + 1];
        let u = (prev.p - p.p).truncate();
        let v = (next.p - p.p).truncate();
        let corner = bend::Corner::new(-u, v, p.w);
        let radius = corner.trim;
        let steps = match feature {
            Profile::Skin if corner.angle < PI => corner.surface_steps(),
            Profile::Wall
                if (STEP..=2. * PI / 3.).contains(&corner.angle) && radius >= 0.5 * p.w =>
            {
                Some(corner.steps(1))
            }
            _ => None,
        };
        let Some(steps) = steps else {
            emit(p);
            continue;
        };
        for j in 0..=steps {
            let t = j as f64 / steps as f64;
            let q = if t < 0.5 { prev } else { next };
            let mut sample = p.mix(q, radius * bend_fraction(j, steps).abs() / p.distance(q.p));
            let xy = p.p.truncate()
                + radius * (u.normalize() * (1. - t).powi(2) + v.normalize() * t * t);
            sample.p = xy.extend(sample.p.z);
            emit(sample);
        }
    }
    if open {
        emit(b.collar(path[last - 1]));
    }
    emit(b);
    if open {
        for angle in CAP_ANGLES {
            emit(b.cap(path[last - 1], angle));
        }
    }
}

#[inline]
pub fn bisector(a: f32, b: f64) -> f32 {
    let turn = b - a as f64;
    if turn.cos() < -0.999999 {
        b as f32
    } else {
        (b - 0.5 * turn.sin().atan2(turn.cos())) as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cap_and_collar_keep_the_sloped_strand_centered() {
        let a = Station {
            p: DVec3::new(0., 0., 0.2),
            w: 0.4,
            h: 0.2,
        };
        let b = Station {
            p: DVec3::new(1., 0., 0.4),
            w: 0.6,
            h: 0.3,
        };
        let mut sections = vec![];
        rounded(&[a, b], Profile::Straight, |s| sections.push(s));
        assert_eq!(sections.len(), 8);
        assert!((sections[3].p.z - 0.24).abs() < 1e-12);
        assert!((sections[3].w - 0.44).abs() < 1e-12);
        for s in &sections[..2] {
            let ring = s.ring(DVec2::X, 0., DVec2::ZERO);
            assert!((0.5 * (ring[2].z + ring[6].z) - 0.1).abs() < 1e-6);
            assert!(s.p.x < 0.);
        }
    }

    #[test]
    fn closing_a_flat_loop_does_not_join_adjacent_vase_turns() {
        let mut path = [[0., 0.], [10., 0.], [0., 10.], [0., 0.]].map(|[x, y]| Station {
            p: DVec3::new(x, y, 0.2),
            w: 0.45,
            h: 0.2,
        });
        let welded = seam(&path).unwrap();
        assert_eq!(welded[0].p, welded.last().unwrap().p);
        assert!(welded[1].w < 0.45);
        assert!(welded[welded.len() - 2].w > 0.45);
        path[3].p.z += 0.2;
        assert!(seam(&path).is_none());
    }
}
