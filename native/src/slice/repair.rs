//! Topological repairs for a failed solid construction, after vertex welding.
use super::{Triangle, mesh::MAX_FACES};
use anyhow::{Context, Result, ensure};
use glam::DVec3;
use std::collections::HashMap;

const INVALID: &str = "Cannot slice this mesh. Check for open or overlapping faces.";
type Face = [u32; 3];

pub(crate) fn repair(
    mut vertices: Vec<DVec3>,
    mut faces: Vec<Face>,
    vase: bool,
    project: bool,
) -> Result<(Vec<Triangle>, &'static str)> {
    ensure!(
        !faces.is_empty()
            && faces.len() <= MAX_FACES
            && faces
                .iter()
                .flatten()
                .all(|&i| (i as usize) < vertices.len()),
        INVALID
    );
    let bottom = vertices.iter().map(|v| v.z).fold(f64::INFINITY, f64::min);
    let top = vertices
        .iter()
        .map(|v| v.z)
        .fold(f64::NEG_INFINITY, f64::max);
    let base = !project && faces.iter().any(|[a, b, c]| a == b || b == c || a == c);
    let mut area = 0.;
    if base {
        faces.retain(|f| {
            let [a, b, c] = f.map(|i| vertices[i as usize]);
            if a.z.max(b.z).max(c.z) > bottom + 0.05 {
                return true;
            }
            area += (c - a).cross(b - a).z / 2.;
            false
        });
        ensure!(area > 0. && !faces.is_empty(), INVALID);
    }

    if project && trim_flap(&vertices, &mut faces) {
        return Ok((to_triangles(&vertices, faces), "flap"));
    }

    // Each pair of adjacent triangles must traverse their edge in opposite directions.
    let mut edges = HashMap::new();
    let mut links = vec![[0i32; 3]; faces.len()];
    for (i, f) in faces.iter().enumerate() {
        for j in 0..3 {
            let (a, b) = (f[j], f[(j + 1) % 3]);
            ensure!(a != b, INVALID);
            if let Some((other, k)) = edges.insert((a.min(b), a.max(b)), (i, j)) {
                ensure!(links[other][k] == 0, INVALID);
                let sign = if faces[other][k] == a { -1 } else { 1 };
                links[i][j] = sign * (other as i32 + 1);
                links[other][k] = sign * (i as i32 + 1);
            }
        }
    }
    drop(edges);
    let mut rims = [HashMap::new(), HashMap::new()];
    for (f, neighbors) in faces.iter().zip(&links) {
        for (j, &link) in neighbors.iter().enumerate() {
            if link != 0 {
                continue;
            }
            let (a, b) = (f[j], f[(j + 1) % 3]);
            if base {
                for id in [a, b] {
                    let p = &mut vertices[id as usize];
                    ensure!(p.z <= bottom + 0.05, INVALID);
                    p.z = bottom;
                }
            }
            let p = vertices[a as usize];
            let q = vertices[b as usize];
            if project {
                ensure!(p.distance(q) <= 0.2, INVALID);
            } else {
                ensure!(p.z == q.z && (p.z == bottom || p.z == top), INVALID);
            }
            let rim = &mut rims[usize::from(!project && p.z == top)];
            ensure!(rim.insert(b, a).is_none(), INVALID);
        }
    }
    let kind = if project {
        let rim = &rims[0];
        ensure!(rim.len() == 3, INVALID);
        let (&a, &b) = rim.iter().next().context(INVALID)?;
        let c = *rim.get(&b).context(INVALID)?;
        ensure!(rim.get(&c) == Some(&a), INVALID);
        faces.push([a, b, c]);
        "gap"
    } else if rims.iter().all(HashMap::is_empty) {
        ensure!(!base, INVALID);
        orient(&mut faces, &links)?;
        "winding"
    } else {
        for (mut rim, z) in rims.into_iter().zip([bottom, top]) {
            if rim.is_empty() {
                continue;
            }
            // A partial lid or multiple loops are not an open end.
            ensure!(
                !faces
                    .iter()
                    .any(|f| f.iter().all(|&i| vertices[i as usize].z == z)),
                INVALID
            );
            let mut ids = vec![];
            let start = *rim.keys().min().context(INVALID)?;
            let mut id = start;
            loop {
                ids.push(id);
                id = rim.remove(&id).context(INVALID)?;
                if id == start {
                    break;
                }
            }
            ensure!(
                rim.is_empty() && ids.len() >= 3 && faces.len() + ids.len() - 2 <= MAX_FACES,
                INVALID
            );
            ensure!(
                vase || base,
                "Open-ended mesh. Enable Spiral vase in Slice settings to preview it."
            );
            if z == bottom {
                ids.reverse();
            }
            let points: Vec<_> = ids
                .iter()
                .map(|&i| vertices[i as usize].truncate())
                .collect();
            if base {
                let projected = points
                    .iter()
                    .zip(points.iter().cycle().skip(1))
                    .map(|(a, b)| a.perp_dot(*b) / 2.)
                    .sum::<f64>();
                ensure!((projected - area).abs() <= projected * 0.01, INVALID);
            }
            let flat: Vec<_> = points.iter().flat_map(|p| p.to_array()).collect();
            let tris = earcutr::earcut(&flat, &[], 2).map_err(|_| anyhow::anyhow!(INVALID))?;
            ensure!(tris.len() == 3 * (ids.len() - 2), INVALID);
            for tri in tris.as_chunks::<3>().0 {
                let mut face = tri.map(|i| ids[i]);
                if z == bottom {
                    face.swap(1, 2);
                }
                faces.push(face);
            }
        }
        if base { "base" } else { "vase" }
    };
    Ok((to_triangles(&vertices, faces), kind))
}

fn to_triangles(vertices: &[DVec3], faces: Vec<Face>) -> Vec<Triangle> {
    faces
        .into_iter()
        .map(|f| f.map(|i| vertices[i as usize].to_array()))
        .collect()
}

// A flap has a free tip and shares its opposite edge with the shell.
// Manifold rechecks the result and can separate shells sharing an edge.
fn trim_flap(vertices: &[DVec3], faces: &mut Vec<Face>) -> bool {
    let mut uses = vec![0u8; vertices.len()];
    for &id in faces.iter().flatten() {
        let count = &mut uses[id as usize];
        *count = count.saturating_add(1);
    }
    for (i, face) in faces.iter().enumerate() {
        let Some(tip) = face.iter().position(|&id| uses[id as usize] == 1) else {
            continue;
        };
        let [a, b, c] = face.map(|id| vertices[id as usize]);
        let x = face[(tip + 1) % 3];
        let y = face[(tip + 2) % 3];
        if a.distance(b).max(b.distance(c)).max(c.distance(a)) <= 0.2
            && faces
                .iter()
                .enumerate()
                .any(|(j, f)| i != j && f.contains(&x) && f.contains(&y))
        {
            faces.remove(i);
            return true;
        }
        return false;
    }
    false
}

// Preserve the majority winding separately for each shell, including cavities.
fn orient(faces: &mut [Face], links: &[[i32; 3]]) -> Result<()> {
    let mut direction = vec![0i32; faces.len()];
    let mut queue = vec![];
    for start in 0..faces.len() {
        if direction[start] != 0 {
            continue;
        }
        direction[start] = 1;
        queue.clear();
        queue.push(start);
        let mut balance = 0;
        let mut i = 0;
        while i < queue.len() {
            let face = queue[i];
            i += 1;
            balance += direction[face];
            for link in links[face] {
                let next = link.unsigned_abs() as usize - 1;
                let expected = direction[face] * link.signum();
                if direction[next] == 0 {
                    queue.push(next);
                    direction[next] = expected;
                } else {
                    ensure!(direction[next] == expected, INVALID);
                }
            }
        }
        ensure!(balance != 0, INVALID);
        for &face in &queue {
            if direction[face] * balance < 0 {
                faces[face].swap(0, 1);
            }
        }
    }
    Ok(())
}
