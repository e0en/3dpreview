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
            "obj" => Self::slice_obj(bytes, b"", settings),
            "3mf" => super::project::slice(bytes, settings),
            _ => bail!("Expected STL, OBJ, STEP or 3MF mesh."),
        }
    }
}

pub(crate) fn stl(bytes: &[u8]) -> Result<Vec<Triangle>> {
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

fn diffuse_colors(text: &str) -> std::collections::HashMap<String, String> {
    let mut colors = std::collections::HashMap::new();
    let mut name = String::new();
    for line in text.lines() {
        let mut fields = line.split('#').next().unwrap().split_ascii_whitespace();
        match fields.next() {
            Some("newmtl") => name = fields.collect::<Vec<_>>().join(" "),
            Some("Kd") if !name.is_empty() => {
                let rgb = fields.map(str::parse::<f64>).collect::<Result<Vec<_>, _>>();
                if let Ok(rgb) = rgb
                    && rgb.len() == 3
                    && rgb.iter().all(|v| (0.0..=1.).contains(v))
                {
                    let mut color = String::from("#");
                    for c in rgb {
                        color.push_str(&format!("{:02X}", (c * 255.).round() as u8));
                    }
                    colors.insert(name.clone(), color);
                }
            }
            _ => {}
        }
    }
    colors
}

impl Model {
    /// Resolve diffuse colors from an explicit library without following paths in the OBJ.
    pub fn slice_obj(bytes: &[u8], mtl: &[u8], settings: SliceSettings) -> Result<Self> {
        use super::{
            mesh::Volume,
            paint::{Face, Paint},
        };
        let Obj {
            faces,
            tools,
            colors,
        } = obj(bytes, mtl)?;
        let paint = (colors.len() > 1).then(|| {
            Paint::new(
                faces
                    .iter()
                    .zip(tools)
                    .map(|(&t, id)| Face::new(t, id))
                    .collect(),
            )
        });
        let mut model = Self::default().slice_volumes(
            &[Volume {
                meshes: vec![&faces],
                fuzzy: None,
                tool: 0,
                paint,
            }],
            settings,
        )?;
        model.palette.filament = colors;
        Ok(model)
    }
}

pub(crate) struct Obj {
    pub faces: Vec<Triangle>,
    pub tools: Vec<u8>,
    pub colors: Vec<Option<String>>,
}
pub(crate) fn obj(bytes: &[u8], mtl: &[u8]) -> Result<Obj> {
    ensure!(
        bytes.len() <= 200 << 20 && mtl.len() <= 4 << 20,
        "OBJ or MTL exceeds size limit."
    );
    let text = std::str::from_utf8(bytes)?;
    let joined;
    let text = if text.contains('\\') {
        joined = text.replace("\\\r\n", " ").replace("\\\n", " ");
        joined.as_str()
    } else {
        text
    };
    let colors = diffuse_colors(std::str::from_utf8(mtl)?);
    let mut slots = Vec::new();
    let mut color = None;
    let mut tools = vec![];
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
            Some("usemtl") => color = colors.get(&fields.collect::<Vec<_>>().join(" ")),
            Some("f") => {
                let slot = if let Some(i) = slots.iter().position(|c| *c == color) {
                    i
                } else {
                    ensure!(slots.len() < 32, "Too many OBJ materials.");
                    slots.push(color);
                    slots.len() - 1
                };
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
                if polygon.len() > 1 && polygon.first() == polygon.last() {
                    polygon.pop();
                }
                let n = polygon.len();
                ensure!(
                    n >= 3 && n - 2 <= MAX_FACES - faces.len(),
                    "Invalid OBJ face count."
                );
                if n == 3 {
                    tools.push(slot as u8);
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
                ensure!(
                    triangles.len() == (n - 2) * 3 && area[axis] != 0.,
                    "Invalid OBJ polygon."
                );
                for ids in triangles.as_chunks::<3>().0 {
                    tools.push(slot as u8);
                    let mut triangle = ids.map(|i| polygon[i].to_array());
                    if area[axis] < 0. {
                        triangle.reverse();
                    }
                    faces.push(triangle);
                }
            }
            _ => {}
        }
    }

    Ok(Obj {
        faces,
        tools,
        colors: slots.into_iter().map(|s| s.cloned()).collect(),
    })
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
