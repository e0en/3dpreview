use super::{Feature, Model};
use anyhow::{Result, ensure};
use fdm_core::bend::{self, CAP_ANGLES, STEP};
use glam::DVec3;
use std::f64::consts::PI;

#[derive(Clone, Copy)]
pub(super) struct Station {
    pub p: DVec3,
    pub w: f64,
    pub h: f64,
}
impl Station {
    pub fn distance(self, p: DVec3) -> f64 {
        (self.p - p).truncate().length()
    }
    fn mix(self, b: Self, t: f64) -> Self {
        Self {
            p: self.p + (b.p - self.p) * t,
            w: self.w + (b.w - self.w) * t,
            h: self.h + (b.h - self.h) * t,
        }
    }
    fn cap(self, b: Self, angle: f64) -> Self {
        let axis = (self.p - b.p).truncate().normalize();
        let h = self.h * angle.cos();
        Self {
            p: self.p + (axis * (0.5 * self.w * angle.sin())).extend(0.5 * (h - self.h)),
            h,
            w: self.w * angle.cos(),
        }
    }
    fn collar(self, b: Self) -> Self {
        self.mix(b, bend::collar_fraction(self.w, self.distance(b.p)))
    }
}

// The restart recess and stop ridge are sampled by distance,
// independent of how the slicer splits the wall into moves.
fn seam(path: &[Station]) -> Option<Vec<Station>> {
    let a = path[0];
    let b = path[path.len() - 1];
    let w = a.w.min(b.w);
    let gap = a.distance(b.p);
    if path.len() < 4 || gap > w / 2. || path.iter().any(|v| v.p.z != a.p.z) {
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
    let shape = |mut p: Station, s: f64| {
        let arc = if s < length / 2. { s } else { s - length - gap };
        let profile = |x: f64| {
            let t = x.abs().min(1.);
            (1. - t).powi(2) * (1. + 2. * t)
        };
        let ridge = 0.16 * profile((arc + gap + 0.28 * w) / (0.7 * w));
        let recess = (0.13 + 0.5 * gap / w) * profile((arc - 0.12 * w) / (0.44 * w));
        p.p.z += p.h * 0.55 * ridge;
        p.h *= 1. + 0.55 * ridge - 0.48 * recess;
        p.w *= 1. + ridge - recess;
        p
    };
    let mut result = vec![shape(a, 0.)];
    let mut s = 0.;
    for pair in path.windows(2) {
        let d = pair[0].distance(pair[1].p);
        while let Some(t) = cuts.next_if(|t| *t <= s + d) {
            if (t - s).min(s + d - t) >= 0.0001 {
                result.push(shape(pair[0].mix(pair[1], (t - s) / d), t));
            }
        }
        s += d;
        if s < length || gap >= 0.0001 {
            result.push(shape(pair[1], s));
        }
    }
    result.push(result[0]);
    Some(result)
}

fn rounded(path: &[Station], feature: Feature, mut emit: impl FnMut(Station)) {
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
            Feature::Skin if corner.angle < PI => corner.surface_steps(),
            Feature::Wall | Feature::Outer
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
            let mut sample = p.mix(q, radius * (2. * t - 1.).abs() / p.distance(q.p));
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

fn bisector(a: f32, b: f64) -> f32 {
    let turn = b - a as f64;
    if turn.cos() < -0.999999 {
        b as f32
    } else {
        (b - 0.5 * turn.sin().atan2(turn.cos())) as f32
    }
}

impl Model {
    pub(super) fn append(
        &mut self,
        path: &[Station],
        tool: u8,
        feature: Feature,
        new_layer: bool,
    ) -> Result<()> {
        self.sweep(path, tool, feature, new_layer, None)
    }

    pub(crate) fn sweep(
        &mut self,
        path: &[Station],
        tool: u8,
        feature: Feature,
        new_layer: bool,
        spiral: Option<&mut f64>,
    ) -> Result<()> {
        let slot = match self.tools.iter().position(|&t| t == tool) {
            Some(i) => i,
            None => {
                ensure!(self.tools.len() < 32, "Up to 32 filaments are supported.");
                self.tools.push(tool);
                self.tools.len() - 1
            }
        };
        let role = feature.mask() as usize;
        let closed = if matches!(feature, Feature::Wall | Feature::Outer) && spiral.is_none() {
            seam(path)
        } else {
            None
        };
        let start = self.segments.len();
        let mut previous = None::<Station>;
        let mut along = spiral.as_deref().copied().unwrap_or(0.);
        let continuing = along > 0.;
        let mut last_end = None;
        let mut run = if continuing { self.run - 1 } else { self.run };
        let emit = |b: Station| {
            let Some(a) = previous.replace(b) else { return };
            if a.distance(b.p) < 0.0001 {
                return;
            }
            let d = b.p - a.p;
            let angle = d.y.atan2(d.x);
            let mut incoming = angle as f32;
            if last_end.is_some_and(|point| point != a.p) {
                // A skipped short move separates two otherwise adjacent sweeps.
                run += 1;
                along = 0.;
            } else if continuing || self.segments.len() > start {
                let prior = self.segments.last_mut().unwrap();
                incoming = bisector(prior[10], angle);
                prior[10] = incoming;
            }
            last_end = Some(b.p);
            if self.layers.is_empty() || (new_layer && self.segments.len() == start) {
                self.layers.push(0);
            }
            let low = (a.p - DVec3::Z * a.h).min(b.p - DVec3::Z * b.h);
            let high = a.p.max(b.p);
            if self.emitted == 0 && self.segments.is_empty() {
                self.low = low;
                self.high = high;
            }
            self.low = self.low.min(low);
            self.high = self.high.max(high);
            let [x, y, z] = a.p.as_vec3().to_array();
            let [u, v, w] = b.p.as_vec3().to_array();
            self.segments.push([
                x,
                y,
                z,
                u,
                v,
                w,
                a.w as f32,
                a.h as f32,
                (slot + role * 32) as f32,
                incoming,
                angle as f32,
                along as f32,
                // Preserve the run ID magnitude, including zero, for particle coordinates.
                if matches!(feature, Feature::Outer | Feature::OuterSpan) {
                    -(run as f32)
                } else {
                    run as f32
                },
                b.w as f32,
                b.h as f32,
            ]);
            *self.layers.last_mut().unwrap() = self.emitted + self.segments.len();
            along += d.length();
        };
        if let Some(distance) = spiral {
            path.iter().copied().for_each(emit);
            *distance = along;
        } else {
            rounded(closed.as_deref().unwrap_or(path), feature, emit);
        }
        ensure!(self.segments.len() > start, "empty extrusion");
        if closed.is_some() {
            let angle = bisector(
                self.segments.last().unwrap()[10],
                self.segments[start][9] as f64,
            );
            self.segments[start][9] = angle;
            self.segments.last_mut().unwrap()[10] = angle;
        }
        self.run = run + 1;
        Ok(())
    }
}

#[test]
fn skipped_submicron_move_breaks_continuity() -> Result<()> {
    let mut model = Model::default();
    let path = [(0., 0.), (1., 0.), (1.00001, 0.), (1., 2.)].map(|(x, y)| Station {
        p: DVec3::new(x, y, 0.2),
        w: 0.45,
        h: 0.2,
    });
    model.append(&path, 0, Feature::Other, true)?;
    let pair = model
        .segments()
        .windows(2)
        .find(|s| s[0][12] != s[1][12])
        .unwrap();
    assert_eq!(pair[1][11], 0.);
    assert_eq!(pair[0][10], 0.);
    assert!(pair[1][9] > 1.5);
    Ok(())
}

#[test]
fn outer_run_sign_survives_zero_and_inner_wall_switches() -> Result<()> {
    let m = Model::from_gcode(&b"M83\n;TYPE:External perimeter\nG1 X10 E1\nG0 Y1\n;TYPE:Perimeter\nG1 X0 E1\nG0 Y2\n;TYPE:Outer wall\nG1 X10 E1"[..])?;
    for (i, path) in m.segments().chunks(7).enumerate() {
        assert!(
            path.iter()
                .all(|s| s[12].abs() == i as f32 && s[12].is_sign_negative() == (i != 1))
        );
    }
    assert_eq!(m.segments().len(), 21);
    Ok(())
}
