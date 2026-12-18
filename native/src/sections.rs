// FDMSEC01 carries the desktop's deformed eight-corner sections in bed mm.
// Adjacent segments share a ring. Ordinary models never allocate this table.
use crate::Model;
use anyhow::{Result, ensure};
use glam::Vec3;
use std::io::Read;

type Ring = [[f32; 6]; 8];
#[derive(Default)]
pub(crate) struct Sections {
    rings: Vec<Ring>,
    starts: Vec<u32>,
}

impl Sections {
    pub(crate) fn is_empty(&self) -> bool {
        self.starts.is_empty()
    }
    // One range per path upload. Zero offsets select ordinary analytic segments
    // appended with push_path. Offsets are measured in f32 words.
    pub(crate) fn words(&self, first: usize, count: usize) -> Vec<u32> {
        let mut data = vec![0; count];
        if first < self.starts.len() {
            let starts = &self.starts[first..(first + count).min(self.starts.len())];
            let base = starts[0];
            for (offset, &ring) in data.iter_mut().zip(starts) {
                *offset = count as u32 + (ring - base) * 48;
            }
            data.extend_from_slice(bytemuck::cast_slice(
                &self.rings[base as usize..*starts.last().unwrap() as usize + 2],
            ));
        }
        data
    }
}

struct Profile {
    top: Vec3,
    width: f32,
    height: f32,
    heading: f32,
}

impl Profile {
    fn new(ring: &Ring) -> Self {
        let p = |i: usize| Vec3::from_slice(&ring[i]);
        let side = (p(0) - p(4)).truncate();
        Self {
            top: p(2),
            width: side.length().max(0.0001),
            height: (p(2).z - p(6).z).abs().max(0.0001),
            heading: (-side.x).atan2(side.y),
        }
    }
}

impl Model {
    /// Import a sequence of little-endian section records. The supplied mesh
    /// drives visibility, while its centreline and dimensions drive density.
    pub fn from_sections(mut reader: impl Read) -> Result<Self> {
        let mut magic = [0; 8];
        reader.read_exact(&mut magic)?;
        ensure!(&magic == b"FDMSEC01", "invalid section header");
        let mut m = Model {
            low: glam::DVec3::splat(f64::INFINITY),
            high: glam::DVec3::splat(f64::NEG_INFINITY),
            ..Default::default()
        };
        let mut previous: Option<Profile> = None;
        let mut along = 0.;
        let mut run_start = 0;
        loop {
            let mut header = [0; 4];
            reader.read_exact(&mut header)?;
            let [tool, flags, lo, hi] = header;
            if header == [0, 64, 0, 0] {
                break;
            }
            if flags == 128 && previous.is_none() {
                let mut bytes = vec![0; u16::from_le_bytes([lo, hi]) as usize];
                reader.read_exact(&mut bytes)?;
                m.palette.comment(std::str::from_utf8(&bytes)?);
                continue;
            }
            let new_run = flags & 16 != 0;
            let new_layer = flags & 32 != 0;
            ensure!(
                flags < 64
                    && lo == 0
                    && hi == 0
                    && (!new_layer || new_run)
                    && (!m.layers.is_empty() || new_layer),
                "invalid section flags"
            );
            let mut ring: Ring = [[0.; 6]; 8];
            reader.read_exact(bytemuck::bytes_of_mut(&mut ring))?;
            for v in &mut ring {
                for x in &mut *v {
                    *x = f32::from_le_bytes(x.to_ne_bytes());
                    ensure!(x.is_finite() && x.abs() <= 1e9, "invalid section vertex");
                }
                let p = Vec3::from_slice(v).as_dvec3();
                m.low = m.low.min(p);
                m.high = m.high.max(p);
            }
            let b = Profile::new(&ring);
            let slot = match m.tools.iter().position(|&t| t == tool) {
                Some(slot) => slot,
                None => {
                    ensure!(m.tools.len() < 32, "Up to 32 filaments are supported.");
                    m.tools.push(tool);
                    m.tools.len() - 1
                }
            };
            if new_run {
                ensure!(
                    previous.is_none() || m.segments.len() > run_start,
                    "incomplete section run"
                );
                if new_layer {
                    m.layers.push(m.segments.len());
                }
                run_start = m.segments.len();
                m.run += 1;
                along = 0.;
            } else if let Some(a) = previous {
                let [x, y, z] = a.top.to_array();
                let [u, v, w] = b.top.to_array();
                let packed = slot as u32 + u32::from(flags & 14) * 16;
                let run = if flags & 1 != 0 {
                    -((m.run - 1) as f32)
                } else {
                    (m.run - 1) as f32
                };
                m.segments.push([
                    x,
                    y,
                    z,
                    u,
                    v,
                    w,
                    a.width,
                    a.height,
                    packed as f32,
                    a.heading,
                    b.heading,
                    along,
                    run,
                    b.width,
                    b.height,
                ]);
                along += a.top.distance(b.top);
                m.sections.starts.push((m.sections.rings.len() - 1) as u32);
                *m.layers.last_mut().unwrap() = m.segments.len();
            }
            m.sections.rings.push(ring);
            previous = Some(b);
        }
        ensure!(
            m.segments.len() > run_start,
            "empty or incomplete section run"
        );
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Vec<u8> {
        let mut out = b"FDMSEC01".to_vec();
        let comment = b"filament_colour=#112233";
        out.extend([0, 128, comment.len() as u8, 0]);
        out.extend(comment);
        for (x, flags) in [(0., 49), (5., 1), (10., 1), (0., 49), (10., 1)] {
            out.extend([0, flags, 0, 0]);
            for corner in 0..8 {
                let (s, c) = (corner as f32 * std::f32::consts::FRAC_PI_4).sin_cos();
                for value in [x, c * 0.25, 0.1 * (1. + s), 0., c, s] {
                    out.extend(value.to_le_bytes());
                }
            }
        }
        out.extend([0, 64, 0, 0]);
        out
    }
    #[test]
    fn records_preserve_layers_and_reject_truncation() -> Result<()> {
        let bytes = sample();
        let model = Model::from_sections(bytes.as_slice())?;
        assert_eq!(model.layers(), [2, 3]);
        assert_eq!(model.sections.starts, [0, 1, 3]);
        assert_eq!(&model.sections.words(1, 3)[..3], &[3, 99, 0]);
        assert_eq!(model.colors()[0].as_deref(), Some("#112233"));
        for len in [0, 8, 70, bytes.len() - 4, bytes.len() - 1] {
            assert!(Model::from_sections(&bytes[..len]).is_err());
        }
        Ok(())
    }

    #[test]
    #[ignore = "requires a wgpu adapter"]
    fn deformed_ring_changes_pixels_with_identical_centerlines() -> Result<()> {
        let gpu = pollster::block_on(crate::Renderer::new())?;
        let view = crate::View {
            width: 300,
            height: 200,
            layers: Some(1),
            ..Default::default()
        };
        let bytes = sample();
        let mut m = Model::from_sections(bytes.as_slice())?;
        let before = gpu.render(&m, &view)?;
        assert!(before.as_chunks::<4>().0.iter().any(|p| p[3] > 0));
        let path = m.segments.clone();
        m.sections.rings[1][1][2] += 0.7;
        m.sections.rings[1][3][2] += 0.7;
        std::sync::Arc::make_mut(&mut m.revision);
        let changed = gpu.render(&m, &view)?;
        assert_eq!(path, m.segments);
        assert_ne!(before, changed);
        m.push_path(
            &[[0., 1., 0.2], [10., 1., 0.2]],
            0.45,
            0.2,
            0,
            crate::Feature::Wall,
            2,
        )?;
        let motion = crate::View {
            moving: true,
            layers: None,
            ..view
        };
        let mixed = gpu.render(&m, &motion)?;
        assert!(
            mixed.as_chunks::<4>().0.iter().filter(|p| p[3] > 0).count()
                > changed
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .filter(|p| p[3] > 0)
                    .count()
        );
        Ok(())
    }
}
