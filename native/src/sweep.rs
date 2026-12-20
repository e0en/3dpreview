use super::{Feature, Model};
use anyhow::{Result, ensure};
pub(super) use fdm_core::sweep::Station;
use fdm_core::sweep::{Profile, bisector, rounded, seam};
use glam::DVec3;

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
            let profile = match feature {
                Feature::Wall | Feature::Outer => Profile::Wall,
                Feature::Skin => Profile::Skin,
                _ => Profile::Straight,
            };
            rounded(closed.as_deref().unwrap_or(path), profile, emit);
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
        // The camera must include the sides of each bead. Joins and the
        // closing seam can change both endpoint directions during emission.
        for segment in &self.segments[start..] {
            for (i, width, angle) in [(0, segment[6], segment[9]), (3, segment[13], segment[10])] {
                let x = f64::from(segment[i]);
                let y = f64::from(segment[i + 1]);
                let radius = 0.5 * f64::from(width);
                if x - radius >= self.low.x
                    && x + radius <= self.high.x
                    && y - radius >= self.low.y
                    && y + radius <= self.high.y
                {
                    continue;
                }
                let (sin, cos) = f64::from(angle).sin_cos();
                let dx = radius * sin.abs();
                let dy = radius * cos.abs();
                self.low.x = self.low.x.min(x - dx);
                self.low.y = self.low.y.min(y - dy);
                self.high.x = self.high.x.max(x + dx);
                self.high.y = self.high.y.max(y + dy);
            }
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

#[test]
fn camera_bounds_follow_the_swept_width_at_each_end() -> Result<()> {
    let mut model = Model::default();
    let path = [(2., 3., 0.4), (5., 7., 0.8)].map(|(x, y, w)| Station {
        p: DVec3::new(x, y, 0.3),
        w,
        h: 0.2,
    });
    let mut distance = 0.;
    model.sweep(&path, 0, Feature::Other, true, Some(&mut distance))?;
    // A 3-4-5 segment has a lateral unit vector of (-0.8, 0.6).
    assert!(model.low.abs_diff_eq(DVec3::new(1.84, 2.88, 0.1), 1e-6));
    assert!(model.high.abs_diff_eq(DVec3::new(5.32, 7.24, 0.3), 1e-6));
    Ok(())
}
