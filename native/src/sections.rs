// FDMSEC02 carries the desktop's deformed eight-corner sections in bed mm.
// Adjacent segments share a ring. Ordinary models never allocate this table.
use crate::Model;
use anyhow::{Result, ensure};
use glam::Vec3;
use std::io::Read;

type Ring = [[f32; 6]; 8];
// Low two bits of an endpoint reference select the payload. The rest is
// its offset in groups of eight f32 values. Zero is reserved for later push_path additions on GPU.
const ANALYTIC: u32 = 0;
const NORMALS: u32 = 1;
const MIRRORED: u32 = 2;
const FULL: u32 = 3;
const LENGTH: [usize; 4] = [0, 24, 40, 48];

#[derive(Default)]
pub(crate) struct Sections {
    data: Vec<f32>,
    endpoints: Vec<[u32; 2]>,
}

impl Sections {
    pub(crate) fn is_empty(&self) -> bool {
        self.endpoints.is_empty()
    }

    fn push(&mut self, ring: &Ring, profile: &Profile) -> Result<u32> {
        let kind = profile.kind(ring);
        ensure!(
            self.data.len() / 8 <= (u32::MAX >> 2) as usize,
            "section data exceeds 32 GiB"
        );
        let reference = ((self.data.len() / 8) as u32) << 2 | kind;
        if kind != ANALYTIC {
            for vertex in ring {
                self.data.extend_from_slice(&vertex[3..]);
            }
            if kind == MIRRORED {
                // Bottom vertices mirror the top four in XY. Z may vary independently.
                for vertex in &ring[..4] {
                    self.data.extend_from_slice(&vertex[..2]);
                }
                self.data.extend(ring.iter().map(|v| v[2]));
            } else if kind == FULL {
                for vertex in ring {
                    self.data.extend_from_slice(&vertex[..3]);
                }
            }
        }
        Ok(reference)
    }

    // Rebase endpoint references for one upload. Each shared ring is stored
    // once, including when a segment needs only one detailed endpoint.
    pub(crate) fn upload(&self, first: usize, count: usize) -> (Vec<u32>, &[f32]) {
        let header = 2 * count;
        if first >= self.endpoints.len() {
            return (vec![0; header], &[]);
        }
        let refs = &self.endpoints[first..(first + count).min(self.endpoints.len())];
        let base = refs[0][0] >> 2;
        let last = refs[refs.len() - 1][1];
        let end = (last >> 2) as usize * 8 + LENGTH[(last & 3) as usize];
        let mut data = Vec::with_capacity(header);
        data.extend(
            refs.as_flattened()
                .iter()
                .map(|&r| (((r >> 2) - base) * 8 + header as u32) << 2 | (r & 3)),
        );
        data.resize(header, 0);
        (data, &self.data[base as usize * 8..end])
    }
}

struct Profile {
    top: Vec3,
    width: f32,
    height: f32,
    heading: f32,
}

fn corner(i: usize, width: f32, height: f32) -> glam::Vec2 {
    let patch = (1. - height / width).clamp(0.15, 0.92);
    let cut = 2. * (1. - 0.75013925) * (1. - patch) / 0.47;
    let flank = matches!(i % 4, 0 | 3);
    let x = if flank { 1. } else { 1. - cut };
    let z = if flank { 0.53 } else { 1. };
    glam::Vec2::new(
        if (2..6).contains(&i) { -x } else { x },
        if i < 4 { z } else { -z },
    )
}

impl Profile {
    fn kind(&self, ring: &Ring) -> u32 {
        if (0..4).any(|i| ring[i][..2] != ring[7 - i][..2]) {
            return FULL;
        }
        let side = (Vec3::from_slice(&ring[0]) - Vec3::from_slice(&ring[4])).truncate();
        let point = |i| {
            let c = corner(i, self.width, self.height);
            self.top + (side * c.x).extend(self.height * (c.y - 1.)) * 0.5
        };
        let mut analytic = true;
        for (i, vertex) in ring.iter().enumerate() {
            if !point(i).abs_diff_eq(Vec3::from_slice(vertex), 0.00001) {
                return MIRRORED;
            }
            let chord = point((i + 1) % 8) - point((i + 7) % 8);
            let tangent = Vec3::new(side.y, -side.x, 0.);
            let n = chord.cross(tangent).normalize_or_zero();
            analytic &= n.abs_diff_eq(Vec3::from_slice(&vertex[3..]), 0.0001);
        }
        if analytic { ANALYTIC } else { NORMALS }
    }
    fn new(ring: &Ring) -> Self {
        let p = |i: usize| Vec3::from_slice(&ring[i]);
        let side = (p(0) - p(4)).truncate();
        let top = (p(1).z + p(2).z) * 0.5;
        let bottom = (p(5).z + p(6).z) * 0.5;
        Self {
            top: ((p(0) + p(4)) * 0.5).truncate().extend(top),
            width: side.length().max(0.0001),
            height: (top - bottom).abs().max(0.0001),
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
        ensure!(&magic == b"FDMSEC02", "invalid section header");
        let mut m = Model {
            low: glam::DVec3::splat(f64::INFINITY),
            high: glam::DVec3::splat(f64::NEG_INFINITY),
            ..Default::default()
        };
        let mut previous: Option<(Profile, u32)> = None;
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
            let next = m.sections.push(&ring, &b)?;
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
            } else if let Some((a, prior)) = previous {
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
                m.sections.endpoints.push([prior, next]);
                *m.layers.last_mut().unwrap() = m.segments.len();
            }
            previous = Some((b, next));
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
        let mut out = b"FDMSEC02".to_vec();
        let comment = b"filament_colour=#112233";
        out.extend([0, 128, comment.len() as u8, 0]);
        out.extend(comment);
        for (x, flags) in [(0., 49), (5., 1), (10., 1), (0., 49), (10., 1)] {
            out.extend([0, flags, 0, 0]);
            for i in 0..8 {
                let [c, s] = corner(i, 0.5, 0.2).to_array();
                for value in [x, c * 0.25, 0.1 * (1. + s), 0., c, s] {
                    out.extend(value.to_le_bytes());
                }
            }
        }
        out.extend([0, 64, 0, 0]);
        out
    }
    #[test]
    fn regular_rings_and_arbitrary_distortion_use_independent_payloads() -> Result<()> {
        let mut ring: Ring = std::array::from_fn(|i| {
            let pt = |j| corner(j, 0.2, 0.2);
            let [c, s] = pt(i).to_array();
            let n = -(pt((i + 1) % 8) - pt((i + 7) % 8)).perp().normalize();
            [0., c * 0.1, 0.1 * (1. + s), 0., n.x, n.y]
        });
        let mut sections = Sections::default();
        let a = sections.push(&ring, &Profile::new(&ring))?;
        assert_eq!(a, ANALYTIC);
        assert!(sections.data.is_empty());
        ring[7][0] += 0.02;
        let b = sections.push(&ring, &Profile::new(&ring))?;
        sections.endpoints.push([a, b]);
        let (words, payload) = sections.upload(0, 1);
        assert_eq!(&words[..2], &[8, 11]);
        assert_eq!(payload.len(), 48);
        assert_eq!(payload[24 + 21], 0.02);
        Ok(())
    }

    #[test]
    fn records_preserve_layers_and_reject_truncation() -> Result<()> {
        let bytes = sample();
        let model = Model::from_sections(bytes.as_slice())?;
        assert_eq!(model.layers(), [2, 3]);
        assert_eq!(model.sections.data.len(), 5 * 24);
        assert_eq!(
            &model.sections.upload(1, 3).0[..6],
            &[25, 121, 217, 313, 0, 0]
        );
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
        let mut bytes = bytes;
        let ring = bytes.len() - 4 - 4 * 196;
        for i in [0, 3] {
            let z = ring + 4 + 24 * i + 8;
            bytes[z..z + 4].copy_from_slice(&0.87f32.to_le_bytes());
        }
        m = Model::from_sections(bytes.as_slice())?;
        assert_eq!(m.sections.data.len(), 4 * 24 + 40);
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
        // Compare both layer limits at identical framing and MSAA.
        let mut motion = crate::View {
            moving: true,
            ..view
        };
        let single = gpu.render(&m, &motion)?;
        motion.layers = None;
        let mixed = gpu.render(&m, &motion)?;
        assert!(
            mixed.as_chunks::<4>().0.iter().filter(|p| p[3] > 0).count()
                > single
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .filter(|p| p[3] > 0)
                    .count()
        );
        Ok(())
    }
}
