//! Native FDM preview. Distances are in millimetres.
mod bgcode;
mod camera;
mod schedule;
mod container;
#[cfg(not(target_arch = "wasm32"))]
mod ffi;
use fdm_core::{color, filament, optics};
use filament::Palette;
mod finish;
mod gcode;
mod material;

// Undo the split-byte RGBA16F deltas produced by studio.mjs.
fn unpack_lighting(bytes: &[u8]) -> Result<Vec<u8>> {
    ensure!(bytes.len().is_multiple_of(8), "truncated studio lighting");
    let (low, high) = bytes.split_at(bytes.len() / 2);
    let mut channels = [0u16; 4];
    let mut data = Vec::with_capacity(bytes.len());
    for (i, (&lo, &hi)) in low.iter().zip(high).enumerate() {
        let channel = &mut channels[i % 4];
        *channel = channel.wrapping_add(u16::from_le_bytes([lo, hi]));
        data.extend_from_slice(&channel.to_le_bytes());
    }
    Ok(data)
}

mod mixing;
#[cfg(target_arch = "wasm32")]
mod wasm;
pub use finish::{Material, Preset};
#[cfg(not(target_arch = "wasm32"))]
mod gpu;
#[cfg(not(target_arch = "wasm32"))]
mod sections;
pub mod slice;
mod sweep;
mod tiles;
use anyhow::{Result, ensure};
use glam::DVec3;
#[cfg(not(target_arch = "wasm32"))]
pub use gpu::{Background, NormalDebug, Renderer, View};
use sweep::Station;

#[cfg(not(target_arch = "wasm32"))]
impl Model {
    /// Render a single frame to a new PNG file. Existing files are preserved.
    pub fn render_png(&self, view: &View, output: impl AsRef<std::path::Path>) -> Result<()> {
        let renderer = pollster::block_on(Renderer::for_paths(!self.sections.is_empty()))?;
        self.write_png(&renderer, view, output)
    }

    fn write_png(
        &self,
        renderer: &Renderer,
        view: &View,
        output: impl AsRef<std::path::Path>,
    ) -> Result<()> {
        let pixels = renderer.render(self, view)?;
        save_png(output, view.width, view.height, &pixels)
    }
}

/// Save a rendered RGBA frame to a new file without overwriting an existing path.
#[cfg(not(target_arch = "wasm32"))]
pub fn save_png(
    output: impl AsRef<std::path::Path>,
    width: u32,
    height: u32,
    pixels: &[u8],
) -> Result<()> {
    let path = output.as_ref();
    let file = std::fs::File::create_new(path)?;
    let writer = std::io::BufWriter::new(file);
    fdm_core::png::encode(writer, width, height, pixels, None).inspect_err(|_| {
        let _ = std::fs::remove_file(path);
    })
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn png_export_retries_failed_writes_and_preserves_existing_files() -> Result<()> {
    let dir = std::env::temp_dir().join(format!("fdm-preview-png-{}", std::process::id()));
    std::fs::create_dir(&dir)?;
    let path = dir.join("preview.png");
    assert!(save_png(&path, 1, 1, &[]).is_err());
    assert!(!path.exists());
    save_png(&path, 1, 1, &[10, 20, 30, 128])?;
    let saved = std::fs::read(&path)?;
    assert!(saved.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert!(save_png(&path, 1, 1, &[0; 4]).is_err());
    assert_eq!(std::fs::read(&path)?, saved);
    std::fs::remove_file(path)?;
    std::fs::remove_dir(dir)?;
    Ok(())
}

#[derive(Default, Clone, Copy, PartialEq, serde::Deserialize)]
pub enum Feature {
    #[default]
    Other,
    Wall,
    Outer,
    // An open part of a painted wall must not gain a seam at a color boundary.
    OuterSpan,
    Skin,
    Support,
    Tower,
    Brim,
}

impl Feature {
    // Must match the feature mask consumed by both WGSL passes.
    fn mask(self) -> u32 {
        match self {
            Self::Support => 1,
            Self::Tower => 2,
            Self::Brim => 4,
            _ => 0,
        }
    }
}

#[derive(Default)]
pub struct Model {
    // A renderer keeps a clone while its GPU buffers describe this revision.
    #[cfg(not(target_arch = "wasm32"))]
    revision: std::sync::Arc<()>,
    #[cfg(not(target_arch = "wasm32"))]
    sections: sections::Sections,
    // path() in print.wgsl and deposit() in density.wgsl share this layout.
    segments: Vec<[f32; 15]>,
    emitted: usize,
    layers: Vec<usize>,
    tools: Vec<u8>,
    palette: Palette,
    mixing: mixing::Mixing,
    low: DVec3,
    high: DVec3,
    run: usize,
}

impl Model {
    pub fn from_gcode(input: impl std::io::BufRead) -> Result<Self> {
        gcode::parse(input)
    }
    /// Corners of the same model bounds used to center the orbit camera.
    pub fn bounds(&self) -> [[f64; 3]; 2] {
        [self.low.to_array(), self.high.to_array()]
    }

    /// Elevation and projected width and height over a complete rotation.
    pub fn rotation_bounds(&self) -> [f64; 3] {
        camera::rotation_bounds(
            self.low.to_array(),
            self.high.to_array(),
            self.segments(),
            false,
        )
    }

    pub fn segments(&self) -> &[[f32; 15]] {
        &self.segments
    }
    /// Cumulative segment counts, one per layer.
    pub fn layers(&self) -> &[usize] {
        &self.layers
    }
    /// Physical tool numbers in material slot order.
    pub fn tools(&self) -> &[u8] {
        &self.tools
    }

    /// Append one continuous extrusion. Z is the bead top. Repeat the first
    /// point to close a loop. Pass the same layer index for adjacent paths.
    pub fn push_path(
        &mut self,
        points: &[[f64; 3]],
        width: f64,
        height: f64,
        tool: u8,
        feature: Feature,
        layer: usize,
    ) -> Result<()> {
        ensure!(
            layer == self.layers.len() || layer.checked_add(1) == Some(self.layers.len()),
            "expected zero-based, consecutive layers"
        );
        ensure!(
            width > 0. && height > 0. && width <= 20. && height <= 20.,
            "invalid dimensions"
        );
        let mut wall = Vec::<Station>::new();
        for &xyz in points {
            let p = DVec3::from_array(xyz);
            ensure!(
                p.is_finite() && p.abs().max_element() <= 1e9,
                "invalid point"
            );
            if wall.last().is_none_or(|a| a.distance(p) >= 0.0001) {
                wall.push(Station {
                    p,
                    w: width,
                    h: height,
                });
            }
        }
        ensure!(wall.len() > 1, "path requires XY movement");
        #[cfg(not(target_arch = "wasm32"))]
        std::sync::Arc::make_mut(&mut self.revision);
        self.append(&wall, tool, feature, layer == self.layers.len())
    }
}

impl Model {
    /// File colors indexed by physical tool number.
    pub fn colors(&self) -> Vec<Option<String>> {
        self.palette.resolve()
    }
}

#[cfg(test)]
use fdm_core::compatibility;

#[test]
fn gcode_compatibility() -> Result<()> {
    compatibility::check(|input| {
        let model = Model::from_gcode(input)?;
        Ok((model.tools().to_vec(), model.layers().len()))
    })?;
    assert_eq!(
        Model::from_gcode(compatibility::ABSOLUTE)?.segments(),
        Model::from_gcode(compatibility::MIXED)?.segments()
    );
    Ok(())
}

#[allow(dead_code)] // Some fields are only written by the browser.
mod layout {
    include!(concat!(env!("OUT_DIR"), "/scene_layout.rs"));
}
