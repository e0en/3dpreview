use super::{SliceSettings, Triangle, mesh::MAX_FACES};
use crate::Model;
use anyhow::{Context, Result, bail, ensure};
use glam::DVec3;

impl Model {
    /// Slice a binary or ASCII STL, OBJ, STEP or 3MF build. The extension
    /// selects the mesh reader. Embedded printer paths are ignored here.
    pub fn slice_file(bytes: &[u8], name: &str, settings: SliceSettings) -> Result<Self> {
        ensure!(bytes.len() <= 200 << 20, "Model exceeds 200 MiB.");
        let ext = name.rsplit('.').next().unwrap_or(name).to_ascii_lowercase();
        match ext.as_str() {
            #[cfg(feature = "step")]
            "step" | "stp" => Self::slice_mesh(&step(bytes)?, settings),
            #[cfg(not(feature = "step"))]
            "step" | "stp" => bail!("Rebuild with --features step to import STEP files."),
            "stl" => {
                let mut faces = stl(bytes)?;
                strip_collapsed_base(&mut faces);
                Self::slice_mesh(&faces, settings)
            }
            "obj" => Self::slice_mesh(&obj(std::str::from_utf8(bytes)?)?, settings),
            "3mf" => super::project::slice(bytes, settings),
            _ => bail!("Expected STL, OBJ, STEP or 3MF mesh."),
        }
    }
}

fn stl(bytes: &[u8]) -> Result<Vec<Triangle>> {
    if let Some(field) = bytes.get(80..84) {
        let n = u32::from_le_bytes(field.try_into()?) as usize;
        if n > 0 && n <= (bytes.len() - 84) / 50 {
            ensure!(n <= MAX_FACES, "Too many STL triangles.");
            let mut faces = Vec::with_capacity(n);
            for record in &bytes[84..].as_chunks::<50>().0[..n] {
                let mut face = [[0.; 3]; 3];
                for (v, raw) in face
                    .iter_mut()
                    .flatten()
                    .zip(record[12..48].as_chunks::<4>().0)
                {
                    *v = f32::from_le_bytes(*raw) as f64;
                }
                faces.push(face);
            }
            return Ok(faces);
        }
    }
    let mut faces = Vec::new();
    let mut face = [[0.; 3]; 3];
    let mut i = 0;
    for line in std::str::from_utf8(bytes).context("Invalid STL.")?.lines() {
        let mut fields = line.split_ascii_whitespace();
        if fields
            .next()
            .is_some_and(|s| s.eq_ignore_ascii_case("vertex"))
        {
            for v in &mut face[i] {
                *v = fields.next().context("Incomplete STL vertex.")?.parse()?;
            }
            i += 1;
            if i == 3 {
                ensure!(faces.len() < MAX_FACES, "Too many STL triangles.");
                faces.push(face);
                i = 0;
            }
        }
    }
    ensure!(i == 0 && !faces.is_empty(), "Incomplete STL.");
    Ok(faces)
}

fn obj(text: &str) -> Result<Vec<Triangle>> {
    let mut vertices = Vec::<DVec3>::new();
    let mut faces = Vec::new();
    for line in text.lines() {
        let mut fields = line.split('#').next().unwrap().split_ascii_whitespace();
        match fields.next() {
            Some("v") => {
                ensure!(vertices.len() < 3 * MAX_FACES, "Too many OBJ vertices.");
                let mut v = [0.; 3];
                for c in &mut v {
                    *c = fields.next().context("Incomplete OBJ vertex.")?.parse()?;
                }
                let p = DVec3::from_array(v);
                ensure!(
                    p.is_finite() && p.abs().max_element() <= 1e7,
                    "Invalid OBJ coordinate."
                );
                vertices.push(p);
            }
            Some("f") => {
                let mut polygon = vec![];
                for entry in fields {
                    let id = entry.split('/').next().unwrap().parse::<isize>()?;
                    let index = if id < 0 {
                        vertices.len() as isize + id
                    } else {
                        id - 1
                    };
                    polygon.push(*vertices.get(index as usize).context("Invalid OBJ index.")?);
                }
                let n = polygon.len();
                ensure!(
                    n >= 3 && n - 2 <= MAX_FACES - faces.len(),
                    "Invalid OBJ face count."
                );
                if n == 3 {
                    faces.push([
                        polygon[0].to_array(),
                        polygon[1].to_array(),
                        polygon[2].to_array(),
                    ]);
                    continue;
                }
                // Project onto the dominant face plane before triangulating concave polygons.
                let mut area = DVec3::ZERO;
                for i in 0..n {
                    area += polygon[i].cross(polygon[(i + 1) % n]);
                }
                let axis = area.abs().max_position();
                let flat: Vec<_> = polygon
                    .iter()
                    .flat_map(|p| [p[(axis + 1) % 3], p[(axis + 2) % 3]])
                    .collect();
                let triangles = earcutr::earcut(&flat, &[], 2)
                    .map_err(|_| anyhow::anyhow!("Invalid OBJ polygon."))?;
                ensure!(!triangles.is_empty(), "Empty OBJ polygon.");
                for ids in triangles.as_chunks::<3>().0 {
                    faces.push(ids.map(|i| polygon[i].to_array()));
                }
            }
            _ => {}
        }
    }
    Ok(faces)
}

#[cfg(feature = "step")]
fn step(bytes: &[u8]) -> Result<Vec<Triangle>> {
    use std::ffi::c_void;
    unsafe extern "C" {
        fn read_step_mesh(
            data: *const u8,
            length: usize,
            context: *mut c_void,
            emit: unsafe extern "C" fn(*mut c_void, *const Triangle) -> bool,
        ) -> bool;
    }
    unsafe extern "C" fn emit(context: *mut c_void, triangle: *const Triangle) -> bool {
        // The reader synchronously supplies nine doubles for each face.
        let faces = unsafe { &mut *context.cast::<Vec<Triangle>>() };
        if faces.len() >= MAX_FACES {
            return false;
        }
        faces.push(unsafe { *triangle });
        true
    }
    let mut mesh = Vec::new();
    // Both buffers live through the entire call. OCCT retains neither pointer.
    ensure!(
        unsafe { read_step_mesh(bytes.as_ptr(), bytes.len(), (&raw mut mesh).cast(), emit) },
        "STEP tessellation failed or exceeded the triangle limit."
    );
    Ok(mesh)
}

#[cfg(all(test, feature = "step"))]
#[test]
#[ignore = "requires occt-import-js test assets from npm ci"]
fn step_units() -> Result<()> {
    for unit in ["mm", "in", "m"] {
        let data = std::fs::read(format!(
            "../node_modules/occt-import-js/test/testfiles/cube-units/cube-{unit}.step"
        ))?;
        let cube = step(&data)?;
        assert_eq!(cube.len(), 12);
        let top = cube.iter().flatten().map(|p| p[2]).fold(0., f64::max);
        assert!((top - 1000.).abs() < 1e-6);
    }
    assert!(Model::slice_file(b"invalid", "bad.step", Default::default()).is_err());
    Ok(())
}

// A flat open rim already slices as a cap. Discard a damaged bottom only
// when the collapsed facets belong to a downward-facing base.
fn strip_collapsed_base(faces: &mut Vec<Triangle>) {
    let limit = faces
        .iter()
        .flatten()
        .map(|p| p[2])
        .fold(f64::INFINITY, f64::min)
        + 0.05;
    let base = |t: &Triangle| t.iter().all(|p| p[2] <= limit);
    let mut collapsed = false;
    let mut area = 0.;
    for t in faces.iter().filter(|t| base(t)) {
        let [a, b, c] = t.map(DVec3::from_array);
        collapsed |= a == b || b == c || c == a;
        area += (c - a).cross(b - a).z;
    }
    if collapsed && area > 0. && faces.iter().any(|t| !base(t)) {
        faces.retain(|t| !base(t));
    }
}

#[test]
fn collapsed_base_preserves_side_faces() {
    let a = [0.; 3];
    let b = [0., 1., 0.];
    let side = [a, b, [0., 0., 1.]];
    let mut faces = vec![[a, b, [1., 0., 0.]], [a, a, b], side];
    strip_collapsed_base(&mut faces);
    assert_eq!(faces, [side]);
}
