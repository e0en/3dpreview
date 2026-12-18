use super::{Triangle, mesh::MAX_FACES};
use crate::Station;
use anyhow::{Context, Result, ensure};
use glam::DVec3;

#[derive(Clone, Copy)]
pub(super) enum Encoding {
    Standard,
    Prusa2,
    Bambu,
}
pub(super) struct Face([DVec3; 3], u8);
const INVALID: &str = "Invalid 3MF paint data.";

pub(super) fn decode(
    code: &str,
    triangle: Triangle,
    encoding: Encoding,
    base: u8,
    out: &mut Vec<Face>,
) -> Result<()> {
    let mut chars = code.chars().rev();
    let mut nibble = || chars.next().and_then(|c| c.to_digit(16)).context(INVALID);
    // The last child is encoded first, starting at the rightmost digit.
    let mut stack = vec![(triangle.map(DVec3::from_array), 0)];
    while let Some((p, depth)) = stack.pop() {
        ensure!(depth <= 32 && out.len() < MAX_FACES, INVALID);
        let token = nibble()?;
        let side = token >> 2;
        let split = token & 3;
        if split == 0 {
            let mut state = if side == 3 { 3 + nibble()? } else { side };
            match (encoding, state) {
                (Encoding::Prusa2, 17) => state += nibble()? + 16 * nibble()?,
                (Encoding::Bambu, 18) => loop {
                    let extra = nibble()?;
                    state += extra;
                    ensure!(state <= 255, INVALID);
                    if extra != 15 {
                        break;
                    }
                },
                _ => {}
            }
            ensure!(state <= 255, INVALID);
            out.push(Face(p, if state == 0 { base } else { (state - 1) as u8 }));
            continue;
        }
        ensure!(side < 3, INVALID);
        let mut p = p;
        p.rotate_left(side as usize);
        let [a, b, c] = p;
        let [ab, bc, ca] = [(a + b) * 0.5, (b + c) * 0.5, (c + a) * 0.5];
        let mut push = |face| stack.push((face, depth + 1));
        if split == 1 {
            push([a, b, bc]);
            push([bc, c, a]);
        } else {
            push([a, ab, ca]);
            if split == 2 {
                push([ab, b, ca]);
                push([b, c, ca]);
            } else {
                push([ab, b, bc]);
                push([bc, c, ca]);
                push([ab, bc, ca]);
            }
        }
    }
    ensure!(chars.next().is_none(), INVALID);
    Ok(())
}

impl Face {
    pub(super) fn new(t: Triangle, tool: u8) -> Self {
        Self(t.map(DVec3::from_array), tool)
    }
    fn distance_squared(&self, p: DVec3) -> f64 {
        let [a, b, c] = self.0;
        let normal = (b - a).cross(c - a);
        let mut inside = normal.length_squared() > 0.;
        let mut best = f64::INFINITY;
        for (x, y) in [(a, b), (b, c), (c, a)] {
            let d = y - x;
            inside &= d.cross(p - x).dot(normal) >= 0.;
            let t = ((p - x).dot(d) / d.length_squared()).clamp(0., 1.);
            best = best.min(p.distance_squared(x + t * d));
        }
        if inside {
            (p - a).dot(normal).powi(2) / normal.length_squared()
        } else {
            best
        }
    }
}

// Split on the longest axis. Search the nearer box first to prune distant faces.
pub(super) struct Paint {
    lo: DVec3,
    hi: DVec3,
    node: Node,
}
enum Node {
    Leaf(Vec<Face>),
    Branch(Box<[Paint; 2]>),
}
impl Paint {
    pub(super) fn new(mut faces: Vec<Face>) -> Self {
        let mut lo = DVec3::splat(f64::INFINITY);
        let mut hi = -lo;
        for p in faces.iter().flat_map(|f| f.0) {
            lo = lo.min(p);
            hi = hi.max(p);
        }
        let node = if faces.len() <= 8 {
            Node::Leaf(faces)
        } else {
            let axis = (hi - lo).max_position();
            let center = |f: &Face| f.0.iter().map(|p| p[axis]).sum::<f64>();
            let mid = faces.len() / 2;
            faces.select_nth_unstable_by(mid, |a, b| center(a).total_cmp(&center(b)));
            let right = faces.split_off(mid);
            faces.shrink_to_fit();
            Node::Branch(Box::new([Self::new(faces), Self::new(right)]))
        };
        Self { lo, hi, node }
    }
    fn nearest(&self, p: DVec3, best: &mut (f64, u8)) {
        match &self.node {
            Node::Leaf(faces) => {
                for f in faces {
                    let d = f.distance_squared(p);
                    if d < best.0 {
                        *best = (d, f.1);
                    }
                }
            }
            Node::Branch(children) => {
                let distance = |child: &Self| p.distance_squared(p.clamp(child.lo, child.hi));
                let [a, b] = children.as_ref();
                let da = distance(a);
                let db = distance(b);
                let order = if da < db {
                    [(da, a), (db, b)]
                } else {
                    [(db, b), (da, a)]
                };
                for (d, child) in order {
                    if d < best.0 {
                        child.nearest(p, best)
                    }
                }
            }
        }
    }
    pub(super) fn runs(
        &self,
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
                let mut hit = ((2. * a.w).max(3. * a.h).powi(2), base);
                let mut p = a.p.lerp(b.p, (i as f64 + 0.5) / steps as f64);
                p.z += min_z - a.h / 2.;
                self.nearest(p, &mut hit);
                if runs.last().is_none_or(|r| r.0 != hit.1) {
                    let start = Station {
                        p: a.p.lerp(b.p, i as f64 / steps as f64),
                        ..a
                    };
                    if i != 0 {
                        runs.last_mut().unwrap().1.push(start);
                    }
                    runs.push((hit.1, vec![start]));
                }
            }
            runs.last_mut().unwrap().1.push(b);
        }
        if closed && runs.len() > 1 && runs[0].0 == runs.last().unwrap().0 {
            let first = runs.remove(0);
            runs.last_mut().unwrap().1.extend_from_slice(&first.1[1..]);
        }
        runs
    }
}

#[test]
fn paint_tree_and_extended_states() -> Result<()> {
    let tri = [[0.; 3], [1., 0., 0.], [0., 1., 0.]];
    let mut out = vec![];
    decode("481", tri, Encoding::Standard, 3, &mut out)?;
    decode("10EC", tri, Encoding::Prusa2, 3, &mut out)?;
    decode("2FFC", tri, Encoding::Bambu, 3, &mut out)?;
    assert_eq!(out.iter().map(|f| f.1).collect::<Vec<_>>(), [1, 0, 32, 34]);
    for bad in ["1", "00", "F", "G", ""] {
        assert!(decode(bad, tri, Encoding::Standard, 3, &mut out).is_err());
    }
    Ok(())
}
