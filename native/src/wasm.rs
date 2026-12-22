// One instance per worker job. The caller copies the result out before
// releasing the instance, so no Rust-owned pointers escape its lifetime.
use super::{
    Model, material,
    slice::{self, Loops, SliceSettings},
};
use crate::layout::{medium, scene};
use crate::mixing::{Alternating, Mixing};
use crate::slice::output::{self, Lookup, Output};
use crate::slice::paint::{Face, Paint};
use glam::{DVec2, DVec3};
use std::collections::HashMap;

#[derive(serde::Deserialize)]
struct Volume {
    tool: u8,

    fuzzy: Option<slice::FuzzySkin>,
}

#[derive(Default)]
struct Batch {
    paints: HashMap<usize, Paint>,
    output: Output,
    seams: HashMap<usize, Loops>,
    volumes: Vec<Volume>,
    min_z: f64,
    wait_seed: bool,
    pending: Vec<(usize, usize, slice::Layer)>,
}
impl Batch {
    fn emit(
        &mut self,
        model: &mut Model,
        volume: usize,
        index: usize,
        mut layer: slice::Layer,
        spiral: bool,
    ) -> anyhow::Result<()> {
        let v = self
            .volumes
            .get(volume)
            .ok_or_else(|| anyhow::anyhow!("Missing volume."))?;

        if !spiral && !self.wait_seed {
            slice::seam::align(&mut layer, self.seams.entry(volume).or_default());
        }
        self.output.layer(
            model,
            layer,
            output::Source {
                tool: v.tool,
                index,
                min_z: self.min_z,
                spiral,
                paint: self.paints.get(&volume).map(|p| p as &dyn Lookup),
            },
            if self.wait_seed { None } else { v.fuzzy },
        )?;
        if !spiral && model.segments.len() >= 65536 {
            drain(model);
        }
        Ok(())
    }
}

use std::cell::RefCell;
#[derive(Default)]
struct Job {
    shading: crate::schedule::Budget,
    input: Vec<u8>,
    png: Option<fdm_core::png::Stream<PngOutput>>,
    model: Model,
    batch: Batch,
    metadata: Vec<u8>,
    medium: [f64; medium::FLOATS],
    scene: Vec<f32>,
    frame: [f64; 4],
    density: [f64; 5],
    framing: [f64; 3],
    sample: Vec<[f32; 15]>,
    beads: crate::mixing::Beads,
    profile: [f64; 2],
    windows: std::collections::HashMap<usize, crate::slice::Window>,
}
// JS supplies bytes synchronously and copies completed roads before Rust
// reuses the allocation. No typed view survives a WebAssembly memory growth.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    fn read(dst: *mut u8, len: usize, position: usize) -> usize;
    fn png_output(src: *const u8, len: usize);
    fn output(src: *const f32, segments: usize);
}
struct Source {
    position: usize,
    len: usize,
}
impl std::io::Seek for Source {
    fn seek(&mut self, seek: std::io::SeekFrom) -> std::io::Result<u64> {
        use std::io::SeekFrom::*;
        let next = match seek {
            Start(n) => usize::try_from(n).ok(),
            Current(n) => self.position.checked_add_signed(
                isize::try_from(n).map_err(|_| std::io::ErrorKind::InvalidInput)?,
            ),
            End(n) => self.len.checked_add_signed(
                isize::try_from(n).map_err(|_| std::io::ErrorKind::InvalidInput)?,
            ),
        }
        .ok_or(std::io::ErrorKind::InvalidInput)?;
        self.position = next;
        Ok(next as u64)
    }
}
impl std::io::Read for Source {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = unsafe { read(buf.as_mut_ptr(), buf.len(), self.position) };
        self.position += n;
        Ok(n)
    }
}
fn drain(model: &mut Model) {
    if !model.segments.is_empty() {
        unsafe { output(model.segments.as_ptr().cast(), model.segments.len()) }
        model.emitted += model.segments.len();
        model.segments.clear();
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn stream(binary: bool, len: usize, archive: bool) -> usize {
    JOB.with_borrow_mut(|job| {
        let reader = std::io::BufReader::with_capacity(256 * 1024, Source { position: 0, len });
        if archive {
            return job.archive(reader);
        }
        let mut settings = HashMap::new();
        let result = if binary {
            crate::bgcode::parse(reader, drain).map(|(m, meta)| {
                settings = meta;
                m
            })
        } else {
            crate::gcode::parse_stream(reader, drain)
        };
        job.finish(result, settings)
    })
}
thread_local! {static JOB:RefCell<Job>=RefCell::default();}
#[unsafe(no_mangle)]
pub extern "C" fn input(len: usize) -> *mut u8 {
    JOB.with_borrow_mut(|job| {
        job.input.resize(len, 0);
        job.input.as_mut_ptr()
    })
}
struct PngOutput;

impl std::io::Write for PngOutput {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        // The host copies each chunk before the encoder reuses its buffer.
        unsafe { png_output(bytes.as_ptr(), bytes.len()) };
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn png_start(width: u32, height: u32) -> bool {
    JOB.with_borrow_mut(|job| {
        job.png = fdm_core::png::stream(PngOutput, width, height).ok();
        job.png.is_some()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn png_write(last: bool) -> bool {
    use std::io::Write;
    JOB.with_borrow_mut(|job| {
        let Some(mut stream) = job.png.take() else {
            return false;
        };
        if stream.write_all(&job.input).is_err() {
            return false;
        }
        if last {
            return stream.finish().is_ok();
        }
        job.png = Some(stream);
        true
    })
}

impl Job {
    fn archive(&mut self, reader: impl std::io::Read + std::io::Seek) -> usize {
        let result = (|| -> anyhow::Result<_> {
            let mut zip = zip::ZipArchive::new(reader)?;
            let names = crate::container::plates(&zip)?;
            let selected = std::str::from_utf8(&self.input)?;
            let name = if selected.is_empty() && names.len() == 1 {
                &names[0]
            } else if selected.is_empty() {
                return Ok(Err(names));
            } else {
                anyhow::ensure!(
                    names.iter().any(|n| n == selected),
                    "Invalid plate selection."
                );
                selected
            };
            let (model, mut settings) = crate::container::plate_model(&mut zip, name, drain)?;
            settings.insert("plate".into(), name.to_owned());
            Ok(Ok((model, settings)))
        })();
        match result {
            Ok(Ok((model, settings))) => self.finish(Ok(model), settings),
            Ok(Err(plates)) => {
                self.metadata = serde_json::json!({"plates":plates})
                    .to_string()
                    .into_bytes();
                self.metadata.len()
            }
            Err(e) => self.finish(Err(e), HashMap::new()),
        }
    }
    fn finish(
        &mut self,
        result: anyhow::Result<Model>,
        settings: HashMap<String, String>,
    ) -> usize {
        let meta = match result {
            Ok(mut m) => {
                drain(&mut m);
                serde_json::json!({
                    "settings":settings,"layers": m.layers,
                    "tools": m.tools,
                    "low": m.low.to_array(),
                    "high": m.high.to_array(),
                    "colors":m.colors()
                })
            }
            Err(e) => serde_json::json!({"error":e.to_string()}),
        };
        self.metadata = meta.to_string().into_bytes();
        self.metadata.len()
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn metadata() -> *const u8 {
    JOB.with_borrow(|job| job.metadata.as_ptr())
}
#[unsafe(no_mangle)]
pub extern "C" fn medium(rgb: u32, clear: f64, reference: f64, scatter: f64) -> *const f64 {
    JOB.with_borrow_mut(|job| {
        let [_, r, g, b] = rgb.to_be_bytes();
        job.medium = material::medium([r, g, b], clear, reference, scatter);
        job.medium.as_ptr()
    })
}

#[derive(serde::Deserialize)]
#[serde(tag = "op", content = "data")]
enum Operation {
    Lookup {
        volume: usize,
        point: DVec3,
        depth: f64,
        base: u8,
    },
    Limits {
        nozzle: Option<f64>,
        height: Option<f64>,
        density: Option<f64>,
    },
    Count {
        volumes: usize,
        painted: bool,
        settings: SliceSettings,
        height: f64,
    },
    Materials {
        slots: Vec<(crate::Material, String)>,
        blend: bool,
        tools: Vec<u8>,
        stacks: HashMap<u8, Vec<(u8, f64)>>,
    },
    Begin {
        volumes: Vec<Volume>,
        min_z: f64,
        tools: Vec<u8>,
        mixing: Mixing,
        wait_seed: bool,
        wait_mix: bool,
    },
    Seed {
        seed: u32,
        seams: HashMap<usize, Loops>,
    },
    Apply {},
    Planned {
        spiral: bool,
        volume: usize,
        index: usize,
        layer: slice::Layer,
    },
    End {
        spectrum: Option<HashMap<u8, Alternating>>,
    },
    Layer {
        #[serde(default)]
        emit: bool,
        volume: usize,
        start: bool,
        settings: SliceSettings,
        index: usize,
        height: f64,
        sections: Vec<Loops>,
    },
    Spiral {
        previous: Vec<DVec2>,
        current: Vec<DVec2>,
        z: f64,
        height: f64,
    },
}
impl Job {
    fn slice(&mut self) -> anyhow::Result<Vec<u8>> {
        let input: Operation = serde_json::from_slice(&self.input)?;
        Ok(match input {
            Operation::Lookup {
                volume,
                point,
                depth,
                base,
            } => {
                let paint = self
                    .batch
                    .paints
                    .get(&volume)
                    .ok_or_else(|| anyhow::anyhow!("Missing paint surface."))?;
                serde_json::to_vec(&paint.lookup(point, depth, base))?
            }
            Operation::Limits {
                nozzle,
                height,
                density,
            } => {
                let nozzle = nozzle.unwrap_or_default();
                let error = slice::validate(
                    nozzle,
                    height.unwrap_or_default(),
                    density.unwrap_or(f64::NAN),
                )
                .err()
                .map(|e| e.to_string());
                serde_json::to_vec(
                    &serde_json::json!({"max":slice::max_height(nozzle),"message":error}),
                )?
            }
            Operation::Count {
                settings,
                height,
                volumes,
                painted,
            } => {
                settings.check_volumes(volumes, painted)?;
                serde_json::to_vec(&settings.layer_count(height)?)?
            }
            Operation::Materials {
                slots,
                blend,
                tools,
                stacks,
            } => {
                self.scene.resize(scene::FLOATS, 0.);
                crate::finish::write_materials(
                    &mut self.scene,
                    slots
                        .iter()
                        .map(|(m, alias)| (m, [0; 3], Some(alias.as_str()))),
                    blend,
                    &tools,
                    &stacks,
                )?;
                serde_json::to_vec(&(self.scene.as_ptr() as usize))?
            }
            Operation::Begin {
                volumes,
                min_z,
                tools,
                mixing,
                wait_seed,
                wait_mix,
            } => {
                self.model = Model {
                    tools,
                    mixing,
                    ..Default::default()
                };
                self.batch = Batch {
                    paints: std::mem::take(&mut self.batch.paints),
                    volumes,
                    min_z,
                    wait_seed,
                    ..Default::default()
                };
                self.batch.output.defer = wait_mix;
                vec![]
            }
            Operation::Seed { seed, mut seams } => {
                self.batch.output.seed = seed;
                for (volume, index, layer) in &mut self.batch.pending {
                    slice::seam::align(layer, seams.entry(*volume).or_default());
                    if let Some(fuzzy) = self.batch.volumes[*volume].fuzzy {
                        self.batch.output.texture(layer, *index, fuzzy)?;
                    }
                }
                serde_json::to_vec(&(self.batch.output.seed, seams))?
            }
            Operation::Apply {} => {
                for (volume, index, layer) in std::mem::take(&mut self.batch.pending) {
                    self.batch
                        .emit(&mut self.model, volume, index, layer, false)?;
                }
                vec![]
            }
            Operation::Planned {
                index,
                layer,
                spiral,
                volume,
            } => {
                self.batch
                    .emit(&mut self.model, volume, index, layer, spiral)?;
                vec![]
            }
            Operation::End { spectrum } => {
                if let Some(mixes) = spectrum {
                    self.model.mixing.spectrum = mixes;
                    self.batch.output.flush(&mut self.model)?;
                }
                drain(&mut self.model);
                serde_json::to_vec(
                    &serde_json::json!({"layers":self.model.layers,"tools":self.model.tools,"spectrum":self.model.mixing.spectrum}),
                )?
            }
            Operation::Layer {
                emit,
                volume,
                start,
                settings,
                index,
                height,
                sections,
            } => {
                if start && volume == 0 {
                    self.windows.clear();
                }
                let window = self.windows.entry(volume).or_default();
                let mut sections = sections.into_iter();
                let layer = window.layer(settings, index, height, |_| {
                    let section = sections
                        .next()
                        .ok_or_else(|| anyhow::anyhow!("Missing slice contour."))?;
                    Ok(slice::paths(&section))
                })?;
                anyhow::ensure!(sections.next().is_none(), "Unexpected slice contour.");
                if emit {
                    if self.batch.wait_seed {
                        self.batch.pending.push((volume, index, layer));
                    } else {
                        self.batch.emit(
                            &mut self.model,
                            volume,
                            index,
                            layer,
                            settings.spiral_vase,
                        )?;
                    }
                    vec![]
                } else {
                    serde_json::to_vec(&layer)?
                }
            }
            Operation::Spiral {
                previous,
                mut current,
                z,
                height,
            } => {
                let turn = slice::spiral(&previous, &mut current, z, height)?;
                serde_json::to_vec(&(current, turn))?
            }
        })
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn slice() -> usize {
    JOB.with_borrow_mut(|job| {
        job.metadata = job.slice().unwrap_or_else(|error| {
            serde_json::json!({"error":error.to_string()})
                .to_string()
                .into_bytes()
        });
        job.metadata.len()
    })
}

// Each layer worker keeps one tree per volume across batches of the same model.
#[unsafe(no_mangle)]
pub extern "C" fn surface(volume: usize) {
    JOB.with_borrow_mut(|job| {
        let bytes = std::mem::take(&mut job.input);
        let (xyz, tools) = bytes.split_at(bytes.len() / 37 * 36);
        let faces = xyz
            .as_chunks::<36>()
            .0
            .iter()
            .zip(tools)
            .map(|(triangle, &tool)| {
                let words = triangle.as_chunks::<4>().0;
                Face(
                    std::array::from_fn(|i| {
                        DVec3::from_array(std::array::from_fn(|j| {
                            f32::from_le_bytes(words[3 * i + j]) as f64
                        }))
                    }),
                    tool,
                )
            })
            .collect();
        drop(bytes);
        job.batch.paints.insert(volume, Paint::from_ordered(faces));
    })
}

// Transfer geometry separately from the small project description.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    fn geometry(volume: usize, xyz: *const f32, count: usize, tools: *const u8);
}

fn send_paint(volume: usize, mut faces: Vec<Face>) {
    Paint::order(&mut faces);
    let mut points = Vec::with_capacity(faces.len());
    let mut tools = Vec::with_capacity(faces.len());
    for face in faces {
        points.push(face.0.map(|p| p.as_vec3().to_array()));
        tools.push(face.1);
    }
    unsafe { geometry(volume, points.as_ptr().cast(), points.len(), tools.as_ptr()) }
}
fn send_mesh(volume: usize, faces: &[slice::Triangle]) {
    let points: Vec<_> = faces
        .iter()
        .map(|t| t.map(|p| p.map(|x| x as f32)))
        .collect();
    unsafe {
        geometry(
            volume,
            points.as_ptr().cast(),
            faces.len(),
            std::ptr::null(),
        )
    }
}
fn import(bytes: &[u8], kind: u32, mtl: &[u8]) -> anyhow::Result<serde_json::Value> {
    use serde_json::json;
    match kind {
        0 => {
            let faces =
                slice::import::stl(bytes).map_err(|e| anyhow::anyhow!("Invalid STL mesh. {e}"))?;
            send_mesh(0, &faces);
            Ok(json!({"volumes":[{"tool":0}]}))
        }
        1 => {
            let obj = slice::import::obj(bytes, mtl)?;
            send_mesh(0, &obj.faces);
            if obj.colors.len() > 1 {
                send_paint(
                    0,
                    obj.faces
                        .into_iter()
                        .zip(obj.tools)
                        .map(|(t, id)| Face(t.map(DVec3::from_array), id))
                        .collect(),
                );
            }
            Ok(json!({"volumes":[{"tool":0}],"colors":obj.colors}))
        }
        2 => {
            let (model, groups) = slice::project::read(bytes)?;
            let mut volumes = vec![];
            for (i, g) in groups.into_iter().enumerate() {
                volumes.push(json!({"tool":g.tool,"fuzzy":g.fuzzy}));
                for faces in g.meshes {
                    send_mesh(i, &faces);
                }
                if !g.paint.is_empty() {
                    send_paint(i, g.paint);
                }
            }
            Ok(json!({"volumes":volumes,"colors":model.colors(),"mixing":model.mixing}))
        }
        _ => anyhow::bail!("Unknown mesh type."),
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn mesh(kind: u32, len: usize) -> usize {
    JOB.with_borrow_mut(|job| {
        job.batch.paints.clear();
        let (bytes, mtl) = job.input.split_at(len);
        let result =
            import(bytes, kind, mtl).unwrap_or_else(|e| serde_json::json!({"error":e.to_string()}));
        job.input = vec![];
        job.metadata = result.to_string().into_bytes();
        job.metadata.len()
    })
}

// The host packs one Float32 XYZ triple per vertex followed by welded u32 indices.
#[unsafe(no_mangle)]
pub extern "C" fn repair(vertices: usize, vase: bool, project: bool) -> usize {
    JOB.with_borrow_mut(|job| {
        let (points, indices) = job.input.split_at(vertices * 12);
        let points = points
            .as_chunks::<12>()
            .0
            .iter()
            .map(|p| {
                glam::DVec3::from_array(std::array::from_fn(|i| {
                    f32::from_le_bytes(p.as_chunks::<4>().0[i]) as f64
                }))
            })
            .collect();
        let faces = indices
            .as_chunks::<12>()
            .0
            .iter()
            .map(|p| std::array::from_fn(|i| u32::from_le_bytes(p.as_chunks::<4>().0[i])))
            .collect();
        job.input = vec![];
        let result = match slice::repair::repair(points, faces, vase, project) {
            Ok((mesh, kind)) => {
                send_mesh(0, &mesh);
                serde_json::json!({"kind":kind})
            }
            Err(e) => serde_json::json!({"error":e.to_string()}),
        };
        job.metadata = result.to_string().into_bytes();
        job.metadata.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sample(n: usize) -> *mut [f32; 15] {
    JOB.with_borrow_mut(|j| {
        j.sample.resize(n, [0.; 15]);
        j.sample.as_mut_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn rotation_bounds(
    lx: f64,
    ly: f64,
    lz: f64,
    hx: f64,
    hy: f64,
    hz: f64,
    look_inside: bool,
) -> *const f64 {
    JOB.with_borrow_mut(|j| {
        j.framing =
            crate::camera::rotation_bounds([lx, ly, lz], [hx, hy, hz], &j.sample, look_inside);
        j.framing.as_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn rings(next: f32) {
    JOB.with_borrow_mut(|j| j.beads.add(&j.sample, next))
}
#[unsafe(no_mangle)]
pub extern "C" fn profile() -> *const f64 {
    JOB.with_borrow_mut(|j| {
        j.profile = std::mem::take(&mut j.beads).profile();
        j.profile.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn lighting() -> *const u8 {
    JOB.with_borrow_mut(|job| {
        let Ok(decoded) = crate::unpack_lighting(&job.input) else {
            return std::ptr::null();
        };
        job.input = decoded;
        job.input.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn density_layout(
    x: f64,
    y: f64,
    z: f64,
    transmitting: bool,
    columns: u32,
    single: bool,
) -> *const f64 {
    let layout = crate::density::Layout::new(
        glam::DVec3::new(x, y, z),
        transmitting,
        columns.min(768),
        single,
    );
    JOB.with_borrow_mut(|job| {
        let [w, h, d] = layout.cells.map(f64::from);
        job.density = [w, h, d, layout.pitch, f64::from(layout.words)];
        job.density.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn camera_frame(
    w: f64,
    h: f64,
    width: f64,
    height: f64,
    x: f64,
    y: f64,
    zoom: f64,
) -> *const f64 {
    JOB.with_borrow_mut(|job| {
        job.frame = crate::camera::frame([w, h], [width, height], [x, y], zoom);
        job.frame.as_ptr()
    })
}
// Use scalar arguments to avoid serializing JSON on every animation frame.
#[unsafe(no_mangle)]
pub extern "C" fn camera(
    az: f64,
    el: f64,
    lx: f64,
    ly: f64,
    lz: f64,
    hx: f64,
    hy: f64,
    hz: f64,
    grid: u32,
    columns: u32,
) -> *const f32 {
    JOB.with_borrow_mut(|job| {
        job.scene.resize(scene::FLOATS, 0.);
        crate::camera::write(
            &mut job.scene,
            [az, el],
            job.frame,
            DVec3::new(lx, ly, lz),
            DVec3::new(hx, hy, hz),
            grid,
            columns,
        );
        job.scene.as_ptr()
    })
}

// Each renderer owns a separate WASM instance and one active refinement.
#[unsafe(no_mangle)]
pub extern "C" fn shade_reset() -> u32 {
    JOB.with_borrow_mut(|j| j.shading = Default::default());
    crate::schedule::DIVISIONS
}
#[unsafe(no_mangle)]
pub extern "C" fn shade_end(first: u32) -> u32 {
    JOB.with_borrow(|j| j.shading.end(first))
}
#[unsafe(no_mangle)]
pub extern "C" fn shade_msaa() {
    JOB.with_borrow_mut(|j| j.shading.begin_msaa())
}
#[unsafe(no_mangle)]
pub extern "C" fn shade_record(first: u32, end: u32, elapsed: f64) {
    if first < end && end <= crate::schedule::DIVISIONS {
        JOB.with_borrow_mut(|j| j.shading.record(first, end, elapsed))
    }
}
