// One instance per worker job. The caller copies the result out before
// releasing the instance, so no Rust-owned pointers escape its lifetime.
use super::{
    Model, material,
    slice::{self, Loops, SliceSettings},
};
use glam::DVec2;
use std::cell::RefCell;
#[derive(Default)]
struct Job {
    input: Vec<u8>,
    model: Model,
    metadata: Vec<u8>,
    medium: [f64; 8],
    windows: std::collections::HashMap<usize, crate::slice::Window>,
}
thread_local! {static JOB:RefCell<Job>=RefCell::default();}
#[unsafe(no_mangle)]
pub extern "C" fn input(len: usize) -> *mut u8 {
    JOB.with_borrow_mut(|job| {
        job.input.resize(len, 0);
        job.input.as_mut_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn parse() -> usize {
    JOB.with_borrow_mut(|job| {
        let result = Model::from_gcode(job.input.as_slice());
        job.input = Vec::new();
        let meta = match result {
            Ok(m) => {
                let data = serde_json::json!({
                    "layers": m.layers,
                    "tools": m.tools,
                    "low": m.low.to_array(),
                    "high": m.high.to_array(),
                    "filament": m.palette.filament,
                    "extruder": m.palette.extruder
                });
                job.model = m;
                data
            }
            Err(e) => serde_json::json!({"error":e.to_string()}),
        };
        job.metadata = meta.to_string().into_bytes();
        job.metadata.len()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn metadata() -> *const u8 {
    JOB.with_borrow(|job| job.metadata.as_ptr())
}
#[unsafe(no_mangle)]
pub extern "C" fn segments() -> *const [f32; 15] {
    JOB.with_borrow(|job| job.model.segments.as_ptr())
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
#[serde(tag = "op")]
enum Operation {
    Layer {
        volume: usize,
        start: bool,
        settings: SliceSettings,
        index: usize,
        height: f64,
        sections: Vec<Loops>,
    },
    Texture {
        points: Vec<DVec2>,
        spacing: f64,
        thickness: f64,
        seed: u32,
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
            Operation::Layer {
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
                serde_json::to_vec(&layer)?
            }
            Operation::Texture {
                points,
                spacing,
                thickness,
                mut seed,
            } => {
                let textured = slice::texture(&points, spacing, thickness, &mut seed)?;
                serde_json::to_vec(&(textured, seed))?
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
