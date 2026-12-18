use super::{Triangle, mesh::MAX_FACES};

use anyhow::{Context, Result, ensure};
use glam::DVec3;

#[derive(Clone, Copy)]
pub(super) enum Encoding {
    Standard,
    Prusa2,
    Bambu,
}
pub(crate) struct Face(pub(crate) [DVec3; 3], pub(crate) u8);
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
        ensure!(depth <= 32 && out.len() < MAX_FACES * 2, INVALID);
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

// Partition once at import. Workers receive faces in this order and only
// rebuild bounding boxes, without sorting or copying faces into leaves.
pub(crate) struct Paint {
    faces: Vec<Face>,
    root: Node,
}
const LEAF: usize = 8;

fn bounds(faces: &[Face]) -> (DVec3, DVec3) {
    let mut lo = DVec3::splat(f64::INFINITY);
    let mut hi = -lo;
    for p in faces.iter().flat_map(|f| f.0) {
        lo = lo.min(p);
        hi = hi.max(p);
    }
    (lo, hi)
}

impl Paint {
    pub(crate) fn order(faces: &mut [Face]) {
        if faces.len() <= LEAF {
            return;
        }
        let (lo, hi) = bounds(faces);
        let axis = (hi - lo).max_position();
        let center = |f: &Face| f.0.iter().map(|p| p[axis]).sum::<f64>();
        let mid = faces.len() / 2;
        faces.select_nth_unstable_by(mid, |a, b| center(a).total_cmp(&center(b)));
        let (left, right) = faces.split_at_mut(mid);
        Self::order(left);
        Self::order(right);
    }
    pub(super) fn new(mut faces: Vec<Face>) -> Self {
        Self::order(&mut faces);
        Self::from_ordered(faces)
    }
    pub(crate) fn from_ordered(faces: Vec<Face>) -> Self {
        Self {
            root: Node::new(&faces),
            faces,
        }
    }
}

struct Node {
    lo: DVec3,
    hi: DVec3,
    children: Option<Box<[Node; 2]>>,
}
impl Node {
    fn new(faces: &[Face]) -> Self {
        if faces.len() <= LEAF {
            let (lo, hi) = bounds(faces);
            return Self {
                lo,
                hi,
                children: None,
            };
        }
        let (left, right) = faces.split_at(faces.len() / 2);
        let a = Self::new(left);
        let b = Self::new(right);
        Self {
            lo: a.lo.min(b.lo),
            hi: a.hi.max(b.hi),
            children: Some(Box::new([a, b])),
        }
    }
    fn nearest(&self, faces: &[Face], p: DVec3, best: &mut (f64, u8)) {
        match &self.children {
            None => {
                for f in faces {
                    let d = f.distance_squared(p);
                    if d < best.0 {
                        *best = (d, f.1);
                    }
                }
            }
            Some(children) => {
                let (left, right) = faces.split_at(faces.len() / 2);
                let distance = |child: &Self| p.distance_squared(p.clamp(child.lo, child.hi));
                let [a, b] = children.as_ref();
                let da = distance(a);
                let db = distance(b);
                let order = if da < db {
                    [(da, a, left), (db, b, right)]
                } else {
                    [(db, b, right), (da, a, left)]
                };
                for (d, child, part) in order {
                    if d < best.0 {
                        child.nearest(part, p, best)
                    }
                }
            }
        }
    }
}

impl super::output::Lookup for Paint {
    fn lookup(&self, p: DVec3, depth: f64, base: u8) -> u8 {
        let mut hit = (depth * depth, base);
        self.root.nearest(&self.faces, p, &mut hit);
        hit.1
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
