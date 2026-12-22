use super::{Feature, Model};
use anyhow::{Context, Result, ensure};
use std::io::Read;
use std::sync::{Arc, Mutex, OnceLock};
use wgpu::{util::DeviceExt, *};

mod accumulation;
mod convergence;
mod ground;
mod motion;
mod png;
mod reference;
pub use ground::Background;
const SCENE: &str = include_str!("../../src/scene.wgsl");
use crate::density::{GRID, Layout as DensityLayout};
use crate::layout::{orbitcamera, scene};
use crate::schedule::{Budget, DIVISIONS, refinement_batches};
use std::time::Instant;

#[derive(Clone, Copy, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NormalDebug {
    #[default]
    Off,
    Bead,
    Shell,
    Confidence,
    Shading,
}
#[derive(serde::Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct View {
    pub materials: Vec<crate::Material>,
    pub blend: bool,
    pub file_colors: bool,
    pub width: u32,
    pub height: u32,
    /// CSS viewport before supersampling. Standalone renders use the output size.
    pub viewport: Option<[u32; 2]>,
    /// Preserve the viewport framing when changing the output aspect ratio.
    #[serde(skip)]
    pub output_aspect: bool,
    pub banana: bool,
    /// Render pixels per display pixel for layer and surface filtering.
    pub display_scale: f32,
    /// Camera angles in degrees.
    pub azimuth: f32,
    pub elevation: f32,
    /// Magnification relative to the fitted camera.
    pub zoom: f32,
    /// Clip-space offset, positive right and up.
    pub pan: [f32; 2],
    /// Use a single sample during interaction instead of 4× MSAA.
    pub moving: bool,
    /// Number of centered and jittered HDR samples for stills, from 1 to 256.
    pub samples: u32,
    /// Maximum unpadded edge of a still tile. Motion always uses the full viewport.
    pub tile_size: u32,
    /// Reproject previous frames during motion. Requires two extra HDR targets.
    pub temporal: bool,
    /// Studio (0), softbox (1), or side light (2).
    pub light: usize,
    pub vfa_um: f32,
    pub belt_pitch: f32,
    pub normal_debug: NormalDebug,
    pub temperature: u32,
    pub intensity: u32,
    pub background: Option<Background>,
    /// Hide the floor while retaining its bounce light and transmitted color.
    pub transparent: bool,
    /// sRGB colors in Model::tools() order.
    pub colors: Vec<[u8; 3]>,
    pub roughness: f32,
    /// Number of layers to show from the bottom. None shows all layers.
    pub layers: Option<usize>,
    /// Hide support, purge tower or skirt/brim paths while preserving framing.
    pub hidden: Vec<Feature>,
}
impl Default for View {
    fn default() -> Self {
        Self {
            materials: vec![],
            blend: false,
            file_colors: true,
            width: 1024,
            height: 768,
            viewport: None,
            output_aspect: false,
            banana: false,
            display_scale: 1.,
            azimuth: -60.,
            elevation: 22.,
            zoom: 1.,
            pan: [0.; 2],
            moving: false,
            samples: 1,
            tile_size: 4096,
            temporal: false,
            light: 0,
            vfa_um: 0.,
            belt_pitch: 2.,
            normal_debug: NormalDebug::Off,
            temperature: 6500,
            intensity: 100,
            background: None,
            transparent: false,
            colors: vec![
                [216, 69, 38],
                [47, 151, 208],
                [240, 198, 55],
                [45, 158, 112],
            ],
            roughness: 0.4,
            layers: None,
            hidden: Vec::new(),
        }
    }
}

pub struct Renderer {
    device: Device,
    queue: Queue,
    uniforms: Buffer,
    floor: OnceLock<ground::Floor>,
    reference: Option<reference::Reference>,
    transmission: ComputePipeline,
    deposit: ComputePipeline,
    fill: ComputePipeline,
    reduce: ComputePipeline,
    roof: RenderPipeline,
    paths: [OnceLock<[RenderPipeline; 2]>; 2],
    debug_display: OnceLock<RenderPipeline>,
    cutout: RenderPipeline,
    print: ShaderModule,
    accumulate: OnceLock<RenderPipeline>,
    compare: OnceLock<ComputePipeline>,
    orbit: OnceLock<RenderPipeline>,
    lights: Vec<Light>,
    cache: Mutex<Cache>,
    panorama: Sampler,
    linear: Sampler,
}

struct Light {
    irradiance: TextureView,
    environment: TextureView,
    scene: [f32; scene::FLOATS],
}

#[derive(Default)]
struct Cache {
    budget: Budget,
    sample_ms: f64,
    revision: Option<Arc<()>>,
    shades: Vec<(ShadeKey, RenderPipeline)>,
    paths: Vec<Buffer>,
    sections: Vec<Buffer>,
    profile: Option<[f32; 2]>,
    volume: Option<Volume>,
    targets: Option<Targets>,
    average: Option<accumulation::Accumulation>,
}

struct Volume {
    layout: DensityLayout,
    banana: bool,
    count: usize,
    hidden: u32,
    density: TextureView,
    mass: Buffer,
    shadow: Option<ground::Shadow>,
    columns_ready: bool,
}

struct History {
    camera: Buffer,
    frames: [TextureView; 2],
    previous: [f32; scene::FLOATS],
}
impl History {
    fn new(device: &Device, size: Extent3d) -> Self {
        let frames = std::array::from_fn(|_| {
            device
                .create_texture(&TextureDescriptor {
                    label: Some("Orbit history"),
                    size,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: TextureDimension::D2,
                    format: TextureFormat::Rgba16Float,
                    usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                })
                .create_view(&Default::default())
        });
        Self {
            camera: device.create_buffer(&BufferDescriptor {
                label: Some("Previous orbit camera"),
                size: (orbitcamera::FLOATS * size_of::<f32>()) as u64,
                usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            frames,
            previous: [0.; scene::FLOATS],
        }
    }

    fn advance(&mut self, queue: &Queue, data: &[f32; scene::FLOATS]) {
        let mut camera = [0.; orbitcamera::FLOATS];
        let prior = &self.previous;
        // Reject changes to zoom, visibility, lighting or any material uniform.
        if prior[scene::RIGHT + 3] == data[scene::RIGHT + 3]
            && prior[scene::PAN + 2..] == data[scene::PAN + 2..]
        {
            camera[..orbitcamera::PANS].copy_from_slice(&prior[..scene::CENTER]);
            camera[orbitcamera::PANS..orbitcamera::PANS + 2]
                .copy_from_slice(&prior[scene::PAN..scene::PAN + 2]);
        }
        camera[orbitcamera::PANS + 2..].copy_from_slice(&data[scene::PAN..scene::PAN + 2]);
        self.previous = *data;
        self.frames.swap(0, 1);
        queue.write_buffer(&self.camera, 0, bytemuck::cast_slice(&camera));
    }
}

struct Targets {
    size: Extent3d,
    prepass: Extent3d,
    normals: TextureView,
    depth: TextureView,
    hdr: TextureView,
    multisample: Option<TextureView>,
    shade_depth: TextureView,
    output: Texture,
    readback: Buffer,
    history: Option<History>,
    blend: OnceLock<BindGroup>,
}

impl Targets {
    fn new(d: &Device, size: Extent3d, prepass: Extent3d, moving: bool) -> Self {
        let texture = |format, sample_count, size| {
            d.create_texture(&TextureDescriptor {
                label: None,
                size,
                format,
                dimension: TextureDimension::D2,
                mip_level_count: 1,
                sample_count,
                usage: if sample_count == 4 {
                    TextureUsages::RENDER_ATTACHMENT
                } else {
                    TextureUsages::RENDER_ATTACHMENT
                        | TextureUsages::TEXTURE_BINDING
                        | TextureUsages::COPY_SRC
                },
                view_formats: &[],
            })
        };
        let target = |format, samples| texture(format, samples, size);
        let normals =
            texture(TextureFormat::Rgba8Unorm, 1, prepass).create_view(&Default::default());
        let depth =
            texture(TextureFormat::Depth32Float, 1, prepass).create_view(&Default::default());
        let hdr = target(TextureFormat::Rgba16Float, 1).create_view(&Default::default());
        let output = target(TextureFormat::Rgba8Unorm, 1);
        let pitch = (size.width * 4).next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT);
        let readback = d.create_buffer(&BufferDescriptor {
            label: None,
            size: u64::from(pitch) * u64::from(size.height) + 256 * 8,
            usage: BufferUsages::MAP_READ | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Self {
            size,
            prepass,
            normals,
            depth,
            hdr,
            output,
            readback,
            history: None,
            blend: OnceLock::new(),
            multisample: (!moving)
                .then(|| target(TextureFormat::Rgba16Float, 4).create_view(&Default::default())),
            shade_depth: target(
                if moving {
                    TextureFormat::Depth32Float
                } else {
                    TextureFormat::Depth24PlusStencil8
                },
                if moving { 1 } else { 4 },
            )
            .create_view(&Default::default()),
        }
    }
}

fn group<'a>(
    device: &Device,
    layout: BindGroupLayout,
    entries: impl IntoIterator<Item = (u32, BindingResource<'a>)>,
) -> BindGroup {
    let entries: Vec<_> = entries
        .into_iter()
        .map(|(binding, resource)| BindGroupEntry { binding, resource })
        .collect();
    device.create_bind_group(&BindGroupDescriptor {
        layout: &layout,
        entries: &entries,
        label: None,
    })
}
fn tex(v: &TextureView) -> BindingResource<'_> {
    BindingResource::TextureView(v)
}

fn print_pipeline(
    device: &Device,
    print: &ShaderModule,
    name: &str,
    format: TextureFormat,
    count: u32,
) -> RenderPipeline {
    specialized_pipeline(device, print, name, format, count, &[])
}

fn specialized_pipeline(
    device: &Device,
    print: &ShaderModule,
    name: &str,
    format: TextureFormat,
    count: u32,
    features: &[(&str, f64)],
) -> RenderPipeline {
    let buffers = [VertexBufferLayout {
        array_stride: 60,
        step_mode: VertexStepMode::Instance,
        attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Float32,4=>Float32x2,5=>Float32x2,6=>Float32x2],
    }];

    let banana = name == "banana";
    let mesh = [VertexBufferLayout {
        array_stride: 24,
        step_mode: VertexStepMode::Vertex,
        attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3],
    }];
    let depth = matches!(name, "sectionDepth" | "depth");
    let detailed = matches!(name, "sectionShade" | "sectionNormal" | "sectionDepth");
    let cutout = name == "resolveOrbit";
    let vertical = name == "verticalBlur";
    let name = match name {
        "sectionShade" | "banana" => "shade",
        "sectionNormal" | "sectionDepth" | "depth" => "surfaceNormal",
        "sceneOrbit" => "resolveOrbit",
        "verticalBlur" => "blurReflection",
        _ => name,
    };
    let orbit = name == "resolveOrbit";
    let screen = !matches!(name, "shade" | "surfaceNormal" | "storeLayer");
    let mut color: ColorTargetState = format.into();
    if name == "copyFrame" {
        let blend = BlendComponent {
            src_factor: BlendFactor::Constant,
            dst_factor: BlendFactor::OneMinusConstant,
            operation: BlendOperation::Add,
        };
        color.blend = Some(BlendState {
            color: blend,
            alpha: blend,
        });
    }
    if depth {
        color.write_mask = ColorWrites::empty();
    }
    // Match WebGPU pathDepth. At equal depth only the first strand owns each MSAA sample.
    let first = StencilFaceState {
        compare: CompareFunction::Equal,
        pass_op: StencilOperation::IncrementClamp,
        ..Default::default()
    };
    let test = count == 4 && name == "shade" && !banana;
    let mut targets = vec![Some(color)];
    if orbit {
        targets.push(Some(TextureFormat::Rgba16Float.into()));
    }
    let roof = name == "storeLayer";
    device.create_render_pipeline(&RenderPipelineDescriptor {
        label: Some(name),
        layout: None,
        vertex: VertexState {
            module: print,
            entry_point: Some(if banana {
                "banana"
            } else if screen {
                "screen"
            } else if roof {
                "footprint"
            } else if detailed {
                "sectionPath"
            } else {
                "path"
            }),
            buffers: if screen {
                &[]
            } else if banana {
                &mesh
            } else {
                &buffers
            },
            compilation_options: Default::default(),
        },
        primitive: PrimitiveState {
            topology: if banana {
                PrimitiveTopology::TriangleList
            } else {
                PrimitiveTopology::TriangleStrip
            },
            ..Default::default()
        },
        depth_stencil: ((!screen && !roof) || name == "floorColor").then_some(DepthStencilState {
            format: if count == 4 {
                TextureFormat::Depth24PlusStencil8
            } else {
                TextureFormat::Depth32Float
            },
            depth_write_enabled: !test && name != "floorColor",
            depth_compare: if test {
                CompareFunction::Equal
            } else {
                CompareFunction::Less
            },
            stencil: if test {
                StencilState {
                    front: first,
                    back: first,
                    read_mask: 255,
                    write_mask: 255,
                }
            } else {
                Default::default()
            },
            bias: Default::default(),
        }),
        multisample: MultisampleState {
            count,
            ..Default::default()
        },
        fragment: Some(FragmentState {
            module: print,
            entry_point: Some(name),
            targets: &targets,
            compilation_options: PipelineCompilationOptions {
                constants: if cutout {
                    &[("orbitCutout", 1.)]
                } else if vertical {
                    &[("verticalBlur", 1.)]
                } else {
                    features
                },
                ..Default::default()
            },
        }),
        multiview: None,
        cache: None,
    })
}

fn path_pipelines(device: &Device, print: &ShaderModule, detailed: bool) -> [RenderPipeline; 2] {
    let normal = if detailed {
        "sectionNormal"
    } else {
        "surfaceNormal"
    };
    [
        print_pipeline(device, print, normal, TextureFormat::Rgba8Unorm, 1),
        print_pipeline(
            device,
            print,
            if detailed { "sectionDepth" } else { "depth" },
            TextureFormat::Rgba16Float,
            4,
        ),
    ]
}

#[derive(PartialEq)]
struct ShadeKey {
    detailed: bool,
    samples: u32,
    effects: [(&'static str, f64); 7],
}

impl ShadeKey {
    fn new(data: &[f32], detailed: bool, moving: bool) -> Self {
        // Use resolved uniforms so imported profiles and preset defaults count too.
        let mut silk = false;
        let mut particles = false;
        let mut flags = 0u32;
        for slot in 0..scene::MATERIALS_COUNT {
            let i =
                scene::MATERIALS + slot * scene::MATERIALS_STRIDE + crate::layout::material::FINISH;
            silk |= data[i + 1] > 0.;
            particles |= data[i + 2] > 0.;
            flags |= data[i + 3] as u32;
        }
        Self {
            detailed,
            samples: if moving { 1 } else { 4 },
            effects: [
                ("useTransmission", data[scene::TRANSMITTING] as f64),
                ("traceInterfaces", f64::from(!moving)),
                ("useSilk", f64::from(silk)),
                ("useParticles", f64::from(particles)),
                ("useGlitter", f64::from(flags & 1 != 0)),
                ("useColorMix", f64::from(flags & 4 != 0)),
                ("useCarbon", f64::from(flags & 2 != 0)),
            ],
        }
    }

    fn pipeline(
        self,
        cache: &mut Vec<(Self, RenderPipeline)>,
        d: &Device,
        print: &ShaderModule,
    ) -> RenderPipeline {
        if let Some(i) = cache.iter().position(|(key, _)| key == &self) {
            let hit = cache.remove(i);
            cache.push(hit);
        } else {
            let pipeline = specialized_pipeline(
                d,
                print,
                if self.detailed {
                    "sectionShade"
                } else {
                    "shade"
                },
                TextureFormat::Rgba16Float,
                self.samples,
                &self.effects,
            );
            // Bound compiled variants when switching among mixed palettes.
            if cache.len() == 8 {
                cache.remove(0);
            }
            cache.push((self, pipeline));
        }
        cache.last().unwrap().1.clone()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum FrameKind {
    Render,
    Preview,
    Png,
}

#[derive(Default)]
struct FrameStatus {
    settled: bool,
    visible: bool,
}

impl Renderer {
    /// Keep progressive accumulation and convergence for every accepted preview,
    /// including the rounding margin around the page's five megapixel target.
    pub const MAX_PREVIEW_PIXELS: u32 = 5 * 1024 * 1024;

    pub async fn new() -> Result<Self> {
        Self::for_paths(false).await
    }

    pub(super) async fn for_paths(detailed: bool) -> Result<Self> {
        // Single-frame section exports cannot reuse large upload allocations.
        let memory_hints = if detailed {
            MemoryHints::MemoryUsage
        } else {
            MemoryHints::default()
        };
        let adapter = Instance::default()
            .request_adapter(&RequestAdapterOptions::default())
            .await?;
        let (device, queue) = adapter
            .request_device(&DeviceDescriptor {
                memory_hints,
                ..Default::default()
            })
            .await?;
        device.push_error_scope(ErrorFilter::Validation);
        let shader = |code: String| {
            device.create_shader_module(ShaderModuleDescriptor {
                label: None,
                source: ShaderSource::Wgsl(code.into()),
            })
        };
        let density = shader(format!(
            "{SCENE}\n{}",
            include_str!("../../src/density.wgsl").replace("PATH_STRIDE", "15u")
        ));
        let print = shader(format!(
            "{SCENE}\n{}\n{}\n{}",
            include_str!("../../src/normals.wgsl"),
            include_str!("../../src/print.wgsl"),
            include_str!("../../src/layers.wgsl").replace("COLUMN_WIDTH", "768u")
        ));
        let compute = |name| {
            device.create_compute_pipeline(&ComputePipelineDescriptor {
                label: Some(name),
                layout: None,
                module: &density,
                entry_point: Some(name),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        let transmission = compute("transmission");
        let deposit = compute("deposit");
        let fill = compute("fill");
        let reduce = compute("reduce");
        let pipeline = |name, format, count| print_pipeline(&device, &print, name, format, count);
        let roof = pipeline("storeLayer", TextureFormat::R8Unorm, 1);
        let paths = [OnceLock::new(), OnceLock::new()];
        paths[usize::from(detailed)].get_or_init(|| path_pipelines(&device, &print, detailed));
        let cutout = pipeline("cutout", TextureFormat::Rgba8Unorm, 1);
        if let Some(error) = device.pop_error_scope().await {
            anyhow::bail!("{error}")
        }
        let mut packed = Vec::new();
        flate2::read::GzDecoder::new(&include_bytes!("../../src/studio.bin")[..])
            .read_to_end(&mut packed)?;
        let lighting = crate::unpack_lighting(&packed)?;
        drop(packed);
        let mut remaining = lighting.as_slice();
        let mut upload = |width, height, layers, levels| -> Result<TextureView> {
            let t = device.create_texture(&TextureDescriptor {
                label: None,
                size: Extent3d {
                    width,
                    height,
                    depth_or_array_layers: layers,
                },
                mip_level_count: levels,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba16Float,
                usage: TextureUsages::COPY_SRC
                    | TextureUsages::TEXTURE_BINDING
                    | TextureUsages::COPY_DST,
                view_formats: &[],
            });
            for level in 0..levels {
                let (w, h) = (width >> level, height >> level);
                let data = remaining
                    .split_off(..(w * h * layers * 8) as usize)
                    .context("truncated studio lighting")?;
                queue.write_texture(
                    TexelCopyTextureInfo {
                        mip_level: level,
                        ..t.as_image_copy()
                    },
                    data,
                    TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(w * 8),
                        rows_per_image: Some(h),
                    },
                    Extent3d {
                        width: w,
                        height: h,
                        depth_or_array_layers: layers,
                    },
                );
            }
            Ok(t.create_view(&Default::default()))
        };
        let presets: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../src/studio.json"))?;
        let mut lights = Vec::new();
        for mut light in presets {
            let mut scene = [0.; scene::FLOATS];

            for i in 0..scene::DIRECTIONS_COUNT {
                let offset = scene::DIRECTIONS + i * scene::DIRECTIONS_STRIDE;
                for j in 0..3 {
                    scene[offset + j] = light["directions"][3 * i + j]
                        .as_f64()
                        .context("missing studio direction")?
                        as f32;
                }
                if i < 3 {
                    scene[offset + 3] = light["floorRGB"][i]
                        .as_f64()
                        .context("missing floor color")?
                        as f32;
                }
            }
            scene[scene::LIGHT..scene::LIGHT + 4].copy_from_slice(&[
                light["softness"].as_f64().context("missing softness")? as f32,
                1.,
                1.,
                1.,
            ]);
            let rays: Vec<f32> = serde_json::from_value(light["floorRays"].take())?;
            ensure!(
                rays.len() == scene::FLOOR_RAYS_COUNT * scene::FLOOR_RAYS_STRIDE,
                "invalid floor rays"
            );
            scene[scene::FLOOR_RAYS..scene::FLOOR_RAYS + rays.len()].copy_from_slice(&rays);
            lights.push(Light {
                scene,
                irradiance: upload(64, 32, 5, 1)?,
                environment: upload(512, 256, 1, 7)?,
            });
        }
        let sampler = |address_mode_u| {
            device.create_sampler(&SamplerDescriptor {
                address_mode_u,
                mag_filter: FilterMode::Linear,
                min_filter: FilterMode::Linear,
                mipmap_filter: FilterMode::Linear,
                ..Default::default()
            })
        };
        let panorama = sampler(AddressMode::Repeat);
        let linear = sampler(AddressMode::ClampToEdge);
        let uniforms = device.create_buffer(&BufferDescriptor {
            label: Some("Scene"),
            size: (scene::FLOATS * size_of::<f32>()) as u64,
            usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Ok(Self {
            uniforms,
            device,
            queue,
            roof,
            paths,
            debug_display: OnceLock::new(),
            cutout,
            print,
            accumulate: OnceLock::new(),
            compare: OnceLock::new(),
            orbit: OnceLock::new(),
            floor: OnceLock::new(),
            reference: None,
            transmission,
            deposit,
            fill,
            reduce,
            lights,
            panorama,
            linear,
            cache: Mutex::default(),
        })
    }

    fn scene_data(
        mut data: [f32; scene::FLOATS],
        m: &Model,
        v: &View,
        profile: Option<[f32; 2]>,
        reference: Option<&reference::Reference>,
    ) -> Result<([f32; scene::FLOATS], DensityLayout)> {
        let size = [v.width as f64, v.height as f64];
        let viewport = v.viewport.map_or(size, |dims| dims.map(f64::from));
        let frame = crate::camera::frame(
            viewport,
            if v.output_aspect { size } else { viewport },
            v.pan.map(f64::from),
            v.zoom.into(),
        );
        let columns = (v.blend || m.mixing.active()) && m.tools.len() > 1;
        let (low, high) = reference.map_or((m.low, m.high), |r| r.place(m, &mut data));
        crate::camera::write(
            &mut data,
            [v.azimuth as f64, v.elevation as f64],
            frame,
            low,
            high,
            GRID,
            if columns { 768 } else { 0 },
        );
        data[scene::PAN + 2] = v.hidden.iter().fold(0, |mask, f| mask | f.mask()) as f32;
        data[scene::PAN + 3] = v.display_scale;
        data[scene::BACKGROUND..scene::BACKGROUND + 4].copy_from_slice(&[0.9, 0.9, 0.9, 0.]);
        data[scene::SIZE..scene::SIZE + 2].copy_from_slice(&size.map(|v| v as f32));
        if let Some(bg) = v.background {
            bg.write(&mut data, v);
        }
        data[scene::LIGHT + 1..scene::LIGHT + 4].copy_from_slice(&ground::light_gain(v)?);
        ensure!(
            (0.0..=60.0).contains(&v.vfa_um) && matches!(v.belt_pitch, 1.5 | 2.0),
            "invalid belt error or pitch"
        );
        data[scene::BELT_VFA] = v.vfa_um * 0.001;
        data[scene::BELT_VFA + 1] = v.belt_pitch;
        data[scene::NORMAL_DEBUG] = v.normal_debug as u8 as f32;
        let colors = m.colors();
        let fallback = crate::Material {
            roughness: Some(v.roughness),
            ..Default::default()
        };
        let mix = crate::Material {
            preset: crate::Preset::Mix,
            ..Default::default()
        };
        let slots = m.tools.iter().enumerate().map(|(i, &tool)| {
            let mut color = v.colors[i % v.colors.len()];
            if v.file_colors
                && let Some(Some(hex)) = colors.get(tool as usize)
            {
                color = crate::finish::rgb(hex);
            }
            let imported = if m.mixing.active() && v.file_colors && crate::finish::calibrated(color)
            {
                &mix
            } else {
                &fallback
            };
            (v.materials.get(i).unwrap_or(imported), color, None)
        });
        crate::finish::write_materials(
            &mut data,
            slots,
            v.blend || m.mixing.active(),
            &m.tools,
            &m.mixing.stacks,
        )?;
        data[scene::SINGLE_MEDIUM] = f32::from(
            data[scene::TRANSMITTING] > 0.
                && m.tools.len() == 1
                && !v.banana
                && !v.blend
                && !m.mixing.active(),
        );
        if let Some(profile) = profile {
            data[scene::BEAD_PROFILE..scene::BEAD_PROFILE + 2].copy_from_slice(&profile);
        }
        let transmitting = data[scene::TRANSMITTING] > 0.;
        let layout = DensityLayout::new(
            high - low,
            transmitting,
            if columns { 768 } else { 0 },
            m.tools.len() == 1 && !v.banana,
        );
        if !transmitting {
            data[scene::CENTER + 3] = layout.pitch as f32;
            data[scene::GRID_CELLS..scene::GRID_CELLS + 3]
                .copy_from_slice(&layout.cells.map(|n| n as f32));
        }
        Ok((data, layout))
    }

    fn deposit_buffer(&self, layout: DensityLayout) -> Buffer {
        self.device.create_buffer(&BufferDescriptor {
            size: 4 * u64::from(layout.words),
            usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
            label: None,
            mapped_at_creation: false,
        })
    }

    fn volume(
        &self,
        cmd: &mut CommandEncoder,
        uniforms: &Buffer,
        paths: &[(&Buffer, u32)],
        layout: DensityLayout,
    ) -> (TextureView, Buffer) {
        let d = &self.device;
        let mass = self.deposit_buffer(layout);
        let grid = d.create_texture(&TextureDescriptor {
            label: Some("Density"),
            size: Extent3d {
                width: layout.cells[0],
                height: layout.cells[1],
                depth_or_array_layers: layout.cells[2],
            },
            dimension: TextureDimension::D3,
            mip_level_count: 5,
            sample_count: 1,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::COPY_SRC
                | TextureUsages::TEXTURE_BINDING
                | TextureUsages::STORAGE_BINDING,
            view_formats: &[],
        });
        let mut pass = cmd.begin_compute_pass(&Default::default());
        pass.set_pipeline(&self.deposit);
        for (buf, count) in paths {
            let bindings = group(
                d,
                self.deposit.get_bind_group_layout(0),
                [
                    (0, mass.as_entire_binding()),
                    // The last workgroup uses arrayLength to stop at the visible layer.
                    (
                        1,
                        BindingResource::Buffer(BufferBinding {
                            buffer: buf,
                            offset: 0,
                            size: BufferSize::new(u64::from(*count) * 60),
                        }),
                    ),
                    (2, uniforms.as_entire_binding()),
                ],
            );
            pass.set_bind_group(0, &bindings, &[]);
            pass.dispatch_workgroups(count.div_ceil(64), 1, 1);
        }
        self.fill_mips(&mut pass, &grid, Some(&mass), None);
        (grid.create_view(&Default::default()), mass)
    }
    fn dye(&self, cmd: &mut CommandEncoder, density: &TextureView) -> TextureView {
        let d = &self.device;
        let grid = d.create_texture(&TextureDescriptor {
            label: Some("Transmission"),
            size: Extent3d {
                width: GRID / 2,
                height: GRID / 2,
                depth_or_array_layers: GRID / 2,
            },
            dimension: TextureDimension::D3,
            mip_level_count: 4,
            sample_count: 1,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::STORAGE_BINDING,
            view_formats: &[],
        });

        let mut pass = cmd.begin_compute_pass(&Default::default());
        self.fill_mips(&mut pass, &grid, None, Some(density));
        grid.create_view(&Default::default())
    }
    fn fill_mips(
        &self,
        pass: &mut ComputePass,
        grid: &Texture,
        mass: Option<&Buffer>,
        density: Option<&TextureView>,
    ) {
        let d = &self.device;
        let mip = |level| {
            grid.create_view(&TextureViewDescriptor {
                base_mip_level: level,
                mip_level_count: Some(1),
                ..Default::default()
            })
        };
        for level in 0..grid.mip_level_count() {
            let output = mip(level);
            let (pipeline, bindings) = if level == 0
                && let Some(density) = density
            {
                (
                    &self.transmission,
                    group(
                        d,
                        self.transmission.get_bind_group_layout(0),
                        [
                            (2, self.uniforms.as_entire_binding()),
                            (3, tex(&output)),
                            (4, tex(density)),
                        ],
                    ),
                )
            } else if level == 0 {
                (
                    &self.fill,
                    group(
                        d,
                        self.fill.get_bind_group_layout(0),
                        [(0, mass.unwrap().as_entire_binding()), (3, tex(&output))],
                    ),
                )
            } else {
                (
                    &self.reduce,
                    group(
                        d,
                        self.reduce.get_bind_group_layout(0),
                        [
                            (3, tex(&output)),
                            (4, tex(&mip(level - 1))),
                            (5, BindingResource::Sampler(&self.linear)),
                        ],
                    ),
                )
            };
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &bindings, &[]);
            let groups = |n: u32| (n >> level).max(1).div_ceil(4);
            pass.dispatch_workgroups(
                groups(grid.width()),
                groups(grid.height()),
                groups(grid.depth_or_array_layers()),
            );
        }
    }
    /// Release the last model and frame buffers while keeping pipelines and lighting.
    pub fn clear_cache(&self) {
        let mut cache = self.cache.lock().unwrap_or_else(|err| err.into_inner());
        *cache = Cache::default();
        self.cache.clear_poison();
    }

    /// Render straight-alpha RGBA8 pixels, row-major, transparent by default.
    pub fn render(&self, m: &Model, v: &View) -> Result<Vec<u8>> {
        let mut pixels = Vec::new();
        self.render_into(m, v, &mut pixels)?;
        Ok(pixels)
    }

    /// Reuse the caller's RGBA storage across frames. Calls on one renderer are serialized.
    pub fn render_into(&self, m: &Model, v: &View, pixels: &mut Vec<u8>) -> Result<()> {
        self.render_frame(m, v, pixels, FrameKind::Render)
            .map(|_| ())
    }

    /// Return the requested RGBA frame and whether further live refinement can stop.
    /// Explicit exports never use this hint.
    pub fn render_preview(&self, m: &Model, v: &View) -> Result<(Vec<u8>, bool)> {
        let mut pixels = Vec::new();
        let settled = self
            .render_frame(m, v, &mut pixels, FrameKind::Preview)?
            .settled;
        Ok((pixels, settled))
    }

    /// Return no image when the final PNG would contain only the background.
    pub fn render_png(&self, m: &Model, v: &View) -> Result<Option<Vec<u8>>> {
        let mut pixels = Vec::new();
        let status = self.render_frame(m, v, &mut pixels, FrameKind::Png)?;
        let visible = if v.transparent || v.background.is_none() {
            pixels.chunks_exact(4).any(|pixel| pixel[3] != 0)
        } else {
            status.visible
        };
        Ok(visible.then_some(pixels))
    }

    fn render_frame(
        &self,
        m: &Model,
        v: &View,
        pixels: &mut Vec<u8>,
        kind: FrameKind,
    ) -> Result<FrameStatus> {
        let preview = kind == FrameKind::Preview;
        let d = &self.device;
        ensure!((1..=256).contains(&v.samples), "invalid sample count");
        let (width, height) = (v.width, v.height);
        let limit = d.limits().max_texture_dimension_2d;
        ensure!(
            width > 0
                && height > 0
                && width.max(height) <= 32768
                && u64::from(width) * u64::from(height) <= 1 << 28
                && (!v.moving || width.max(height) <= limit),
            "invalid output size"
        );
        ensure!(
            !v.colors.is_empty()
                && (0.0..=1.).contains(&v.roughness)
                && v.viewport.is_none_or(|[w, h]| w > 0 && h > 0)
                && v.display_scale.is_finite()
                && v.display_scale >= 1.
                && v.azimuth.is_finite()
                && v.elevation.is_finite()
                && v.pan.iter().all(|x| x.is_finite())
                && v.zoom.is_finite()
                && v.zoom > 0.
                && v.zoom.recip().is_finite(),
            "invalid material or camera"
        );
        ensure!((256..=limit).contains(&v.tile_size), "invalid tile size");
        let edge = if v.moving || width.max(height) <= v.tile_size {
            limit
        } else {
            v.tile_size.min(limit - 2 * crate::tiles::BORDER)
        };
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| anyhow::anyhow!("renderer needs reset"))?;
        pixels.clear();
        pixels.try_reserve((width * height * 4) as usize + usize::from(preview))?;
        if width.max(height) > edge {
            pixels.resize((width * height * 4) as usize, 0);
        }
        let adaptive = preview
            && width.max(height) <= edge
            && width * height <= Self::MAX_PREVIEW_PIXELS
            && !v.moving
            && !v.transparent
            && v.background.is_some()
            && v.normal_debug == NormalDebug::Off;
        let mut status = FrameStatus::default();
        for tile in crate::tiles::plan(width, height, edge) {
            let result = self.render_tile(m, v, tile, &mut cache, pixels, adaptive, kind)?;
            status.settled = result.settled;
            status.visible |= result.visible;
        }
        Ok(status)
    }

    fn upload_paths(
        &self,
        m: &Model,
        count: usize,
        buffers: &mut Vec<Buffer>,
        sections: &mut Vec<Buffer>,
    ) -> (usize, usize) {
        let d = &self.device;
        // Even two independent rings per segment fit the 128 MiB storage limit.
        let detailed = !m.sections.is_empty();
        let chunk_size = if detailed { 1 << 18 } else { 1 << 20 };
        // Upload complete chunks on demand, even when the layer ends inside one.
        let chunks = count.div_ceil(chunk_size);
        for chunk in m
            .segments
            .chunks(chunk_size)
            .take(chunks)
            .skip(buffers.len())
        {
            if detailed {
                let (offsets, rings) = m.sections.upload(buffers.len() * chunk_size, chunk.len());
                // Fill the mapped allocation directly to avoid one full chunk of staging RAM.
                let buffer = d.create_buffer(&BufferDescriptor {
                    label: Some("Section offsets and rings"),
                    size: ((offsets.len() + rings.len()) * 4) as u64,
                    usage: BufferUsages::STORAGE,
                    mapped_at_creation: true,
                });
                {
                    let mut bytes = buffer.slice(..).get_mapped_range_mut();
                    let (head, body) = bytes.split_at_mut(offsets.len() * 4);
                    head.copy_from_slice(bytemuck::cast_slice(&offsets));
                    body.copy_from_slice(bytemuck::cast_slice(rings));
                }
                buffer.unmap();
                sections.push(buffer);
            }
            buffers.push(d.create_buffer_init(&util::BufferInitDescriptor {
                label: Some("paths"),
                contents: bytemuck::cast_slice(chunk),
                usage: BufferUsages::VERTEX | BufferUsages::STORAGE,
            }));
        }
        (chunks, chunk_size)
    }

    fn flush(&self, cmd: &mut CommandEncoder) -> Result<f64> {
        let next = self.device.create_command_encoder(&Default::default());
        let start = Instant::now();
        self.queue.submit([std::mem::replace(cmd, next).finish()]);
        self.device.poll(PollType::Wait)?;
        Ok(start.elapsed().as_secs_f64() * 1000.)
    }

    fn render_tile(
        &self,
        m: &Model,
        v: &View,
        tile: crate::tiles::Tile,
        cache: &mut Cache,
        pixels: &mut Vec<u8>,
        adaptive: bool,
        kind: FrameKind,
    ) -> Result<FrameStatus> {
        let d = &self.device;
        let limit = d.limits().max_texture_dimension_2d;
        let [width, height] = tile.extent;
        let samples = if v.moving { 1 } else { v.samples };
        let layer = v.layers.unwrap_or(m.layers.len());
        ensure!((1..=m.layers.len()).contains(&layer), "invalid layer count");
        let light = self.lights.get(v.light).context("invalid light")?;
        let Cache {
            budget,
            sample_ms,
            revision,
            shades,
            paths: buffers,
            sections,
            profile,
            volume,
            targets,
            average: saved,
        } = cache;
        if revision
            .as_ref()
            .is_none_or(|id| !Arc::ptr_eq(id, &m.revision))
        {
            *saved = None;
            *budget = Budget::default();
            *sample_ms = 0.;
            buffers.clear();
            sections.clear();
            *volume = None;
            *profile = (!m.mixing.stacks.is_empty()).then(|| {
                crate::mixing::Beads::from_segments(&m.segments)
                    .profile()
                    .map(|x| x as f32)
            });
            *revision = Some(m.revision.clone());
        }
        let reference = if v.banana {
            Some(self.reference.as_ref().context("Missing scale reference")?)
        } else {
            None
        };
        let (mut data, layout) = Self::scene_data(light.scene, m, v, *profile, reference)?;
        if tile.extent != [v.width, v.height] {
            data[scene::TILE..scene::TILE + 4].copy_from_slice(
                &[tile.origin[0], tile.origin[1], v.width, v.height].map(|n| n as f32),
            );
            data[scene::SIZE..scene::SIZE + 2].copy_from_slice(&tile.extent.map(|n| n as f32));
        }
        let hidden = data[scene::PAN + 2] as u32;
        let uniforms = &self.uniforms;

        let count = m.layers[layer - 1];
        let detailed = !m.sections.is_empty();
        let (chunks, chunk_size) = self.upload_paths(m, count, buffers, sections);
        let paths: Vec<_> = buffers
            .iter()
            .take(chunks)
            .enumerate()
            .map(|(i, buffer)| (buffer, (count - i * chunk_size).min(chunk_size) as u32))
            .collect();
        let mut cmd = d.create_command_encoder(&Default::default());
        if volume.as_ref().is_none_or(|grid| {
            !grid.layout.same_grid(layout)
                || grid.count != count
                || grid.hidden != hidden
                || grid.banana != v.banana
        }) {
            if let Some(t) = targets {
                t.history = None;
            }
            *saved = None;
            let mut deposits = paths.clone();
            if let Some(r) = reference {
                deposits.push((&r.mass, (r.mass.size() / 60) as u32));
            }
            let (density, mass) = self.volume(&mut cmd, uniforms, &deposits, layout);
            *volume = Some(Volume {
                layout,
                banana: v.banana,
                count,
                hidden,
                density,
                mass,
                shadow: None,
                columns_ready: false,
            });
        }
        // Enabling ColorMix on a thin model can require more scratch storage
        // without changing the deposited density or its shadow.
        let grid = volume.as_mut().unwrap();
        if layout.words > grid.layout.words {
            grid.mass = self.deposit_buffer(layout);
            grid.layout = layout;
            grid.columns_ready = false;
        }
        let Volume {
            density,
            mass,
            shadow,
            columns_ready,
            ..
        } = grid;
        let size = Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
        // Match the web wall prepass for thin alternating color layers.
        let mut prepass = size;
        if (v.blend || m.mixing.active())
            && m.tools.len() > 1
            && m.mixing.stacks.is_empty()
            && (m.mixing.active() || v.materials.iter().any(|m| m.preset == crate::Preset::Mix))
        {
            prepass.height = height.max((4 * height).min(limit).min(14_000_000 / width));
        }
        if targets.as_ref().is_none_or(|t| {
            t.size != size || t.prepass != prepass || t.multisample.is_none() != v.moving
        }) {
            *targets = Some(Targets::new(d, size, prepass, v.moving));
        }
        let targets = targets.as_mut().unwrap();
        if v.moving && v.temporal && v.normal_debug == NormalDebug::Off {
            targets
                .history
                .get_or_insert_with(|| History::new(d, size))
                .advance(&self.queue, &data);
        } else {
            targets.history = None;
        }
        self.queue
            .write_buffer(uniforms, 0, bytemuck::cast_slice(&data));
        let pipelines = self.paths[usize::from(detailed)]
            .get_or_init(|| path_pipelines(d, &self.print, detailed));
        let [normal, depth] = pipelines;
        let shade = &ShadeKey::new(&data, detailed, v.moving).pipeline(shades, d, &self.print);
        let scene = |p: &RenderPipeline, section: Option<&Buffer>| {
            group(
                d,
                p.get_bind_group_layout(0),
                std::iter::once((0, uniforms.as_entire_binding()))
                    .chain(section.map(|b| (3, b.as_entire_binding()))),
            )
        };
        let detailed_groups: Vec<_> = sections
            .iter()
            .take(chunks)
            .map(|buffer| {
                [
                    scene(normal, Some(buffer)),
                    scene(shade, Some(buffer)),
                    scene(depth, Some(buffer)),
                ]
            })
            .collect();
        let [prepass, material, visibility] = detailed_groups
            .first()
            .cloned()
            .unwrap_or_else(|| [scene(normal, None), scene(shade, None), scene(depth, None)]);
        let floor = if v.background.is_some() {
            self.ground(&mut cmd, &data, v, density, shadow, adaptive)?
        } else {
            None
        };
        let surface_groups = |shade: &RenderPipeline, material: BindGroup| {
            let lighting = group(
                d,
                shade.get_bind_group_layout(1),
                [
                    (0, tex(&light.irradiance)),
                    (1, tex(&light.environment)),
                    (2, BindingResource::Sampler(&self.panorama)),
                    (3, tex(density)),
                    (4, BindingResource::Sampler(&self.linear)),
                    (5, tex(&targets.depth)),
                    (6, tex(self.oak(v, light))),
                    (7, tex(&targets.normals)),
                    (9, mass.as_entire_binding()),
                ],
            );
            let ground = group(
                d,
                shade.get_bind_group_layout(2),
                [(
                    0,
                    tex(if v.background.is_some() {
                        &shadow.as_ref().unwrap().map
                    } else {
                        &light.environment
                    }),
                )],
            );

            [material, lighting, ground]
        };
        let bindings = surface_groups(shade, material);
        let peel = reference.map(|r| {
            let p = r.pipeline(self, v.moving);
            (r, p, surface_groups(p, scene(p, None)))
        });
        // A preview can request a few more samples at a time, leaving room
        // for camera changes between batches. Never resume across tiles.
        let check = kind == FrameKind::Png && !v.transparent && v.background.is_some();
        let previous = saved.take();
        let mut average = (samples > 1).then(|| {
            previous
                .filter(|a| {
                    (!check || a.visible.is_some())
                        && a.average.texture().size() == size
                        && a.scene == data
                        && a.completed < samples
                        && a.transparent == v.transparent
                })
                .unwrap_or_else(|| {
                    accumulation::Accumulation::new(self, targets, data, v.transparent)
                })
        });
        let start = average.as_ref().map_or(0, |a| a.completed);
        let mut visible = average.as_ref().and_then(|a| a.visible).unwrap_or(false);
        let query = (check && !visible).then(|| png::Visibility::new(d, samples - start));
        let draw = |cmd: &mut CommandEncoder,
                    pipeline: &RenderPipeline,
                    color: &TextureView,
                    resolve_target: Option<&TextureView>,
                    z: Option<&TextureView>,
                    groups: &[BindGroup],
                    range: std::ops::Range<u32>,
                    sample: u32| {
            let coverage = query.as_ref().filter(|_| pipeline == shade);
            let first = range.start == 0;
            let last = range.end == DIVISIONS;
            let window = |n: u32| count * n as usize / DIVISIONS as usize;
            let mut pass = cmd.begin_render_pass(&RenderPassDescriptor {
                occlusion_query_set: coverage.map(|q| &q.set),
                color_attachments: &[Some(RenderPassColorAttachment {
                    view: color,
                    resolve_target: resolve_target.filter(|_| last),
                    depth_slice: None,
                    ops: Operations {
                        load: if first {
                            LoadOp::Clear(Color::TRANSPARENT)
                        } else {
                            LoadOp::Load
                        },
                        store: StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: z.map(|view| RenderPassDepthStencilAttachment {
                    view,
                    depth_ops: Some(Operations {
                        load: if first {
                            LoadOp::Clear(1.)
                        } else {
                            LoadOp::Load
                        },
                        store: StoreOp::Store,
                    }),
                    stencil_ops: (pipeline == shade && !v.moving).then_some(Operations {
                        load: if first {
                            LoadOp::Clear(0)
                        } else {
                            LoadOp::Load
                        },
                        store: if last {
                            StoreOp::Discard
                        } else {
                            StoreOp::Store
                        },
                    }),
                }),
                ..Default::default()
            });
            let roof = pipeline == &self.roof;
            let prepass = (first && pipeline == shade && !v.moving).then_some(depth);
            for stage in prepass.into_iter().chain([pipeline]) {
                if stage == shade && coverage.is_some() {
                    pass.begin_occlusion_query(sample - start);
                }
                pass.set_pipeline(stage);
                if stage == depth {
                    pass.set_bind_group(0, &visibility, &[]);
                } else {
                    for (i, g) in groups.iter().enumerate() {
                        pass.set_bind_group(i as u32, g, &[]);
                    }
                }
                if z.is_none() && !roof {
                    pass.draw(0..3, 0..1);
                    continue;
                }
                for (i, (buf, count)) in paths.iter().enumerate() {
                    if detailed && !roof && i > 0 {
                        let slot = if stage == depth {
                            2
                        } else {
                            usize::from(stage == shade)
                        };
                        pass.set_bind_group(0, &detailed_groups[i][slot], &[]);
                    }
                    // The depth prepass covers the entire model once. Only the
                    // color pass is split, preserving the stencil across ranges.
                    let instances = if stage == depth {
                        0..*count
                    } else {
                        let local = |n| {
                            window(n)
                                .saturating_sub(i * chunk_size)
                                .min(*count as usize) as u32
                        };
                        local(range.start)..local(range.end)
                    };
                    if instances.is_empty() {
                        continue;
                    }
                    pass.set_vertex_buffer(0, buf.slice(..));
                    pass.draw(0..if roof { 4 } else { 18 }, instances);
                }
            }
            if !last {
                return;
            }
            if pipeline == shade
                && let Some((r, p, groups)) = &peel
            {
                r.draw(&mut pass, p, groups);
            }
            if coverage.is_some() {
                pass.end_occlusion_query();
            }
            if pipeline == shade
                && v.normal_debug == NormalDebug::Off
                && let Some((p, groups)) = &floor
            {
                pass.set_pipeline(p);
                for (i, g) in groups.iter().enumerate() {
                    pass.set_bind_group(i as u32, g, &[]);
                }
                pass.draw(0..3, 0..1);
            }
        };
        if !*columns_ready && (v.blend || m.mixing.active()) && m.tools.len() > 1 {
            cmd.clear_buffer(mass, 0, None);
            let columns = d.create_texture(&TextureDescriptor {
                label: Some("Layer columns"),
                size: Extent3d {
                    width: 768,
                    height: 768,
                    depth_or_array_layers: 1,
                },
                dimension: TextureDimension::D2,
                mip_level_count: 1,
                sample_count: 1,
                format: TextureFormat::R8Unorm,
                usage: TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            });
            let bindings = group(
                d,
                self.roof.get_bind_group_layout(0),
                [
                    (0, uniforms.as_entire_binding()),
                    (1, mass.as_entire_binding()),
                ],
            );
            draw(
                &mut cmd,
                &self.roof,
                &columns.create_view(&Default::default()),
                None,
                None,
                &[bindings],
                0..DIVISIONS,
                0,
            );
            *columns_ready = true;
        }
        let normals = [prepass];

        let pan = [data[scene::PAN], data[scene::PAN + 1]];

        let measure = Instant::now();
        let parts = if adaptive {
            refinement_batches(*sample_ms)
        } else {
            0
        };
        for sample in start..samples {
            if sample > 0 {
                // Submit before changing the shared camera uniform for the next sample.
                self.queue.submit([cmd.finish()]);
                cmd = d.create_command_encoder(&Default::default());
                let [jx, jy] = fdm_core::camera::still_offset(sample);
                let dx = 2. * jx / f64::from(v.width);
                let dy = 2. * jy / f64::from(v.height);
                data[scene::PAN] = (f64::from(pan[0]) + dx) as f32;
                data[scene::PAN + 1] = (f64::from(pan[1]) - dy) as f32;
                self.queue
                    .write_buffer(uniforms, 0, bytemuck::cast_slice(&data));
            }
            let passes = parts.max(1);
            for i in 0..passes {
                draw(
                    &mut cmd,
                    normal,
                    &targets.normals,
                    None,
                    Some(&targets.depth),
                    &normals,
                    (i * DIVISIONS / passes)..((i + 1) * DIVISIONS / passes),
                    sample,
                );
                if parts > 0 {
                    self.flush(&mut cmd)?;
                }
            }
            let split = adaptive && *sample_ms > 40.;
            let mut first = 0;
            while first < DIVISIONS {
                let end = if split { budget.end(first) } else { DIVISIONS };
                draw(
                    &mut cmd,
                    shade,
                    targets.multisample.as_ref().unwrap_or(&targets.hdr),
                    targets.multisample.as_ref().map(|_| &targets.hdr),
                    Some(&targets.shade_depth),
                    &bindings,
                    first..end,
                    sample,
                );
                if split {
                    let elapsed = self.flush(&mut cmd)?;
                    budget.record(first, end, elapsed);
                }
                first = end;
            }
            if let Some(acc) = &average {
                acc.blend(d, targets, &mut cmd, sample);
            }
        }
        if let Some(history) = &targets.history {
            let orbit = if floor.is_some() {
                &self.floor().orbit
            } else {
                self.orbit.get_or_init(|| {
                    print_pipeline(d, &self.print, "resolveOrbit", TextureFormat::Rgba8Unorm, 1)
                })
            };
            let bindings = group(
                d,
                orbit.get_bind_group_layout(0),
                [
                    (0, uniforms.as_entire_binding()),
                    (1, tex(&targets.hdr)),
                    (2, tex(&history.frames[0])),
                    (3, tex(&targets.shade_depth)),
                    (4, BindingResource::Sampler(&self.linear)),
                    (5, history.camera.as_entire_binding()),
                ],
            );
            let output = targets.output.create_view(&Default::default());
            let attachments = [&output, &history.frames[1]].map(|view| {
                Some(RenderPassColorAttachment {
                    view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: Operations {
                        load: LoadOp::Clear(Color::TRANSPARENT),
                        store: StoreOp::Store,
                    },
                })
            });
            let mut pass = cmd.begin_render_pass(&RenderPassDescriptor {
                color_attachments: &attachments,
                ..Default::default()
            });
            pass.set_pipeline(orbit);
            pass.set_bind_group(0, &bindings, &[]);
            pass.draw(0..3, 0..1);
        } else {
            let output = if v.normal_debug != NormalDebug::Off {
                self.debug_display.get_or_init(|| {
                    print_pipeline(
                        d,
                        &self.print,
                        "normalDisplay",
                        TextureFormat::Rgba8Unorm,
                        1,
                    )
                })
            } else if floor.is_some() {
                &self.floor().display
            } else {
                &self.cutout
            };
            let hdr = average.as_ref().map_or(&targets.hdr, |acc| &acc.average);
            let display = group(d, output.get_bind_group_layout(0), [(1, tex(hdr))]);
            draw(
                &mut cmd,
                output,
                &targets.output.create_view(&Default::default()),
                None,
                None,
                &[display],
                0..DIVISIONS,
                0,
            );
        }
        let pitch = (width * 4).next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT);
        let compared = adaptive
            && average.as_mut().is_some_and(|acc| {
                convergence::Checkpoint::record(
                    &mut acc.checkpoint,
                    self,
                    targets,
                    &mut cmd,
                    samples,
                )
            });
        let buffer = &targets.readback;
        cmd.copy_texture_to_buffer(
            targets.output.as_image_copy(),
            TexelCopyBufferInfo {
                buffer,
                layout: TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(pitch),
                    rows_per_image: None,
                },
            },
            size,
        );
        if let Some(q) = &query {
            q.resolve(&mut cmd, buffer);
        }
        self.queue.submit([cmd.finish()]);
        let direct;
        let strips;
        let mapped: &[u8] = match png::map_read(d, buffer) {
            Ok(()) => {
                direct = Some(buffer.slice(..).get_mapped_range());
                direct.as_deref().unwrap()
            }
            Err(e) if kind == FrameKind::Png && e.is::<BufferAsyncError>() => {
                direct = None;
                strips = self.read_strips(&targets.output, pitch, query.as_ref())?;
                &strips
            }
            Err(e) => return Err(e),
        };
        if adaptive {
            *sample_ms = measure.elapsed().as_secs_f64() * 1000. / f64::from(samples - start);
        }
        visible |= query.as_ref().is_some_and(|q| q.visible(mapped));
        let settled = compared && mapped[mapped.len() - 4..] == [0; 4];
        let [dx, dy] = tile.crop;
        let [cols, rows] = tile.size;
        for (i, row) in mapped
            .chunks_exact(pitch as usize)
            .skip(dy as usize)
            .take(rows as usize)
            .enumerate()
        {
            let src = &row[(dx * 4) as usize..((dx + cols) * 4) as usize];
            let offset =
                (((tile.origin[1] + dy + i as u32) * v.width + tile.origin[0] + dx) * 4) as usize;
            if tile.size == [v.width, v.height] {
                pixels.extend_from_slice(src);
            } else {
                pixels[offset..offset + src.len()].copy_from_slice(src);
            }
            if v.background.is_none() || v.transparent || v.normal_debug != NormalDebug::Off {
                straighten_alpha(&mut pixels[offset..offset + src.len()]);
            }
        }
        if direct.is_some() {
            drop(direct);
            buffer.unmap();
        }
        if tile.size == [v.width, v.height]
            && width * height <= Self::MAX_PREVIEW_PIXELS
            && let Some(mut acc) = average
        {
            if settled {
                acc.checkpoint = None;
            }
            acc.visible = check.then_some(visible);
            acc.completed = samples;
            *saved = Some(acc);
        }
        Ok(FrameStatus { settled, visible })
    }
}

// Convert browser-style premultiplied coverage while the copied row is hot.
fn straighten_alpha(row: &mut [u8]) {
    for pixel in row.as_chunks_mut::<4>().0 {
        let a = u32::from(pixel[3]);
        if a > 0 && a < 255 {
            for c in &mut pixel[..3] {
                *c = ((u32::from(*c) * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
}

#[test]
fn scene_layout_matches_wgsl() {
    use naga::{ArraySize, Scalar, TypeInner};
    use serde_json::json;

    let module = naga::front::wgsl::parse_str(SCENE).unwrap();
    let mut reflected = json!({});
    for (_, ty) in module.types.iter() {
        let TypeInner::Struct { members, span } = &ty.inner else {
            continue;
        };
        let mut fields = json!({"floats": span / 4});
        for member in members {
            let name = member.name.as_deref().unwrap();
            fields[name] = json!(member.offset / 4);
            let mut field = member.ty;
            if let TypeInner::Array {
                base,
                size: ArraySize::Constant(count),
                stride,
            } = module.types[field].inner
            {
                fields[format!("{name}Count")] = json!(count.get());
                fields[format!("{name}Stride")] = json!(stride / 4);
                field = base;
            }
            match module.types[field].inner {
                TypeInner::Struct { .. } => (),
                TypeInner::Scalar(scalar) | TypeInner::Vector { scalar, .. } => {
                    assert_eq!(scalar, Scalar::F32, "{name}")
                }
                _ => panic!("unsupported uniform field {name}"),
            }
        }
        reflected[ty.name.as_deref().unwrap()] = fields;
    }
    let layout: serde_json::Value =
        serde_json::from_str(include_str!("../../src/sceneLayout.json")).unwrap();
    assert_eq!(layout, reflected);
}

#[test]
#[ignore = "requires Node.js"]
fn shader_overrides_match_web_presets() -> Result<()> {
    let output = std::process::Command::new("node")
        .args([
            "--input-type=module",
            "-e",
            r#"
        import { material, presets, shaderFeatures } from '../src/material.ts';
        const rows = Object.entries(presets).map(([name, preset]) =>
            [name, shaderFeatures([material(preset.id)], name === 'mix')]);
        console.log(JSON.stringify(rows));
    "#,
        ])
        .output()?;
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let rows: Vec<(crate::Preset, serde_json::Value)> = serde_json::from_slice(&output.stdout)?;
    for (preset, expected) in rows {
        let mut data = [0.; scene::FLOATS];
        let material = crate::Material {
            preset,
            ..Default::default()
        };
        crate::finish::write_materials(
            &mut data,
            std::iter::once((&material, [26, 56, 81], None)),
            preset == crate::Preset::Mix,
            &[0],
            &Default::default(),
        )?;
        for moving in [false, true] {
            for (name, value) in ShadeKey::new(&data, false, moving).effects {
                if name == "traceInterfaces" {
                    assert_eq!(value, f64::from(!moving));
                } else {
                    assert_eq!(expected[name].as_f64(), Some(value), "{name}");
                }
            }
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires Node.js and npm run core"]
fn web_scene_camera_and_material_parity() -> Result<()> {
    let mut model = Model {
        low: glam::DVec3::new(-3., 2., 0.),
        high: glam::DVec3::new(8., 19., 4.),
        tools: (0..32).collect(),
        segments: vec![[1.; 15]],
        ..Default::default()
    };
    model.mixing.stacks.insert(254, vec![(0, 0.25), (31, 0.75)]);
    let mut view = View {
        blend: true,
        viewport: Some([640, 360]),
        width: 960,
        height: 540,
        display_scale: 1.5,
        colors: vec![[32, 128, 224]],
        materials: vec![
            crate::Material {
                preset: crate::Preset::Marble,
                ..Default::default()
            };
            32
        ],
        ..Default::default()
    };
    view.materials[31].preset = crate::Preset::Clear;
    let (native, _) = Renderer::scene_data([0.; scene::FLOATS], &model, &view, None, None)?;
    let output = std::process::Command::new("node").args(["--input-type=module","-e",r#"
        import { binary } from './tests/bridge.mjs';
        import { renderCore } from '../src/bridge.ts';
        import { material, presets } from '../src/material.ts';
        import { writeMaterials } from '../src/sceneUniforms.ts';
        import layout from '../src/sceneLayout.json' with {type:'json'};
        const tools = Array.from({length:32}, (_, i) => i);
        const materials = tools.map(i => material(i === 31 ? presets.clear.id : presets.marble.id, '#2080e0'));
        const sublayers = [[254, [{tool:0, ratio:0.25}, {tool:31, ratio:0.75}]]];
        const data = new Float32Array(layout.Scene.floats);
        const core = renderCore(binary);
        core.writeCamera(data, {az:-60,el:22,zoom:1,x:0,y:0}, [-3,2,0], [8,19,4], 640,360,160,768);
        writeMaterials(data, {tools, sublayers}, {materials, blend:true}, core);
        process.stdout.write(Buffer.from(data.buffer));
    "#]).output()?;
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout.len(), std::mem::size_of_val(&native));
    assert_eq!(native[scene::PAN + 3], 1.5);
    assert!(native[scene::STACKS + 255 * scene::STACKS_STRIDE] > 0.);
    for (i, bytes) in output
        .stdout
        .as_chunks::<4>()
        .0
        .iter()
        .enumerate()
        .filter(|(i, _)| {
            *i < scene::PAN + 2
                || (scene::SIZE + 2..scene::DIRECTIONS).contains(i)
                || (scene::INCLUSIONS..scene::BEAD_PROFILE).contains(i)
                || (scene::COLUMN_EXTENT..scene::BANANA).contains(i)
                || *i == scene::TRANSMITTING
                || (scene::HALF_XY..scene::HALF_XY + 2).contains(i)
        })
    {
        let web = f32::from_ne_bytes(*bytes);
        assert!(
            (web - native[i]).abs() < 1e-5,
            "slot {i}: {web} != {}",
            native[i]
        );
    }
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn interactive_frames_reuse_only_matching_resources() -> Result<()> {
    let gpu = pollster::block_on(Renderer::new())?;
    let mut model = Model::default();
    let row = |y| [[0., y, 0.2], [10., y, 0.2]];
    model.push_path(&row(0.), 0.45, 0.2, 0, Feature::Wall, 0)?;
    model.push_path(&row(0.5), 0.45, 0.2, 1, Feature::Support, 1)?;
    let mut view = View {
        width: 151,
        height: 105,
        ..Default::default()
    };
    let resources = || {
        let cache = gpu.cache.lock().unwrap();
        (
            cache.paths[0].clone(),
            cache.volume.as_ref().unwrap().density.clone(),
            cache.targets.as_ref().unwrap().readback.clone(),
        )
    };
    let full = gpu.render(&model, &view)?;
    for bg in [
        Background::Studio,
        Background::Oak,
        Background::Custom([100, 115, 245]),
        Background::Glass,
        Background::Mat,
        Background::Stone,
    ] {
        view.background = Some(bg);
        view.materials = vec![crate::Material {
            preset: crate::Preset::Clear,
            ..Default::default()
        }];
        let opaque = gpu.render(&model, &view)?;
        assert!(opaque.as_chunks::<4>().0.iter().all(|p| p[3] == 255));
    }
    view.transparent = true;
    let cutout = gpu.render(&model, &view)?;
    assert_eq!(cutout[3], 0);
    assert!(cutout.as_chunks::<4>().0.iter().any(|p| p[3] == 255));
    view.transparent = false;
    view.background = None;
    view.materials.clear();
    assert_eq!(gpu.render(&model, &view)?, full);
    let (path, grid, readback) = resources();
    let mut frame = Vec::new();
    view.azimuth += 20.;
    view.zoom = 1.3;
    view.pan = [0.1, -0.2];
    gpu.render_into(&model, &view, &mut frame)?;
    assert_ne!(frame, full);
    let camera = frame.clone();
    view.light = 1;
    gpu.render_into(&model, &view, &mut frame)?;
    assert_ne!(frame, camera);
    assert_eq!(resources(), (path.clone(), grid.clone(), readback));

    view.moving = true;
    view.width += 1;
    view.blend = true;
    let mixed = gpu.render(&model, &view)?;
    assert_eq!(mixed.len(), 152 * 105 * 4);
    assert_eq!(resources().1, grid);
    assert!(
        gpu.cache
            .lock()
            .unwrap()
            .volume
            .as_ref()
            .unwrap()
            .mass
            .size()
            >= 4 * 12 * 768 * 768
    );
    assert_eq!(mixed, gpu.render(&model, &view)?);
    view.hidden = vec![Feature::Support];
    let hidden = gpu.render(&model, &view)?;
    assert_ne!(mixed, hidden);
    assert_ne!(resources().1, grid);
    view.hidden.clear();
    view.layers = Some(1);
    assert_eq!(hidden, gpu.render(&model, &view)?);
    assert_eq!(resources().0, path);
    view.layers = None;
    assert_eq!(mixed, gpu.render(&model, &view)?);

    let density = resources().1;
    gpu.release_preview(false)?;
    {
        let cache = gpu.cache.lock().unwrap();
        assert!(cache.paths.is_empty() && cache.targets.is_none());
        assert_eq!(cache.volume.as_ref().unwrap().density, density);
    }
    gpu.prepare_preview(&model)?;
    assert!(!gpu.cache.lock().unwrap().paths.is_empty());
    assert_eq!(mixed, gpu.render(&model, &view)?);
    assert_ne!(resources().0, path);
    assert_eq!(resources().1, density);
    let path = resources().0;
    // Same shape of input buffers, different geometry and identical bounds.
    let mut other = Model::default();
    other.push_path(&row(0.5), 0.45, 0.2, 0, Feature::Wall, 0)?;
    other.push_path(&row(0.), 0.45, 0.2, 1, Feature::Support, 1)?;
    let changed = gpu.render(&other, &view)?;
    assert_ne!(changed, mixed);
    assert_ne!(resources().0, path);
    other.push_path(&row(2.), 0.45, 0.2, 0, Feature::Wall, 1)?;
    let appended = gpu.render(&other, &view)?;
    assert_ne!(appended, changed);
    gpu.clear_cache();
    assert_eq!(appended, gpu.render(&other, &view)?);
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn temporal_orbit_preserves_alpha_and_resets_on_view_changes() -> Result<()> {
    let gpu = pollster::block_on(Renderer::new())?;
    let model = Model::from_bytes(&std::fs::read("../public/benchy.bgcode")?, None)?;
    let mut view = View {
        width: 257,
        height: 192,
        moving: true,
        temporal: true,
        ..Default::default()
    };
    assert!(gpu.orbit.get().is_none());
    let first = gpu.render(&model, &view)?;
    assert!(gpu.orbit.get().is_some());
    view.azimuth += 2.;
    let next = gpu.render(&model, &view)?;
    view.temporal = false;
    let plain = gpu.render(&model, &view)?;
    assert_ne!(next, plain);
    assert!(
        next.iter()
            .skip(3)
            .step_by(4)
            .eq(plain.iter().skip(3).step_by(4))
    );
    assert_eq!(&next[..4], &[0; 4]);
    view.temporal = true;
    assert_eq!(gpu.render(&model, &view)?, plain);
    view.light = 1;
    view.azimuth -= 2.;
    let relit = gpu.render(&model, &view)?;
    assert_ne!(relit, first);
    view.temporal = false;
    assert_eq!(relit, gpu.render(&model, &view)?);
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn tiled_stills_keep_full_frame_camera_and_coverage() -> Result<()> {
    let gpu = pollster::block_on(Renderer::new())?;
    let mut m = Model::default();
    m.push_path(
        &[[0., 0., 0.2], [10., 4., 0.2], [3., 10., 0.2]],
        0.45,
        0.2,
        0,
        Feature::Wall,
        0,
    )?;
    for (width, height, background) in [(257, 192, None), (633, 411, Some(Background::Studio))] {
        let mut view = View {
            width,
            height,
            background,
            samples: 4,
            pan: [0.04, -0.07],
            ..Default::default()
        };
        let whole = gpu.render(&m, &view)?;
        if background.is_some() {
            let cache = gpu.cache.lock().unwrap();
            let texture = &cache.targets.as_ref().unwrap().output;
            let pitch = (width * 4).next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT);
            let strips = gpu.read_strips(texture, pitch, None)?;
            for (row, expected) in strips
                .chunks_exact(pitch as usize)
                .zip(whole.chunks_exact(width as usize * 4))
            {
                assert_eq!(&row[..expected.len()], expected);
            }
        }
        view.tile_size = 256;
        let tiled = gpu.render_png(&m, &view)?.expect("visible tiled model");
        view.pan = [5., 0.];
        assert!(gpu.render_png(&m, &view)?.is_none());
        assert_eq!(whole.len(), tiled.len());
        let error: u64 = whole
            .iter()
            .zip(&tiled)
            .map(|(a, b)| u64::from(a.abs_diff(*b)))
            .sum();
        assert!(
            error as f64 / (whole.len() as f64) < 0.05,
            "tile error {error}"
        );
    }
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn shell_fit_needs_more_than_one_resolved_road() -> Result<()> {
    let gpu = pollster::block_on(Renderer::new())?;
    let mut model = Model::default();
    let view = View {
        width: 256,
        height: 128,
        elevation: 0.,
        azimuth: -90.,
        normal_debug: NormalDebug::Confidence,
        ..Default::default()
    };
    // At this scale each road spans nearly two pixels. A lone road has
    // no vertical neighbours from which to infer an outer wall.
    for layer in 0..17 {
        let z = (layer + 1) as f64 * 0.2;
        model.push_path(
            &[[0., 0., z], [8., 0., z]],
            0.45,
            0.2,
            0,
            Feature::Wall,
            layer,
        )?;
        if layer == 0 || layer == 16 {
            let image = gpu.render(&model, &view)?;
            let pixel = (view.height / 2 * view.width + view.width / 2) as usize;
            let center = &image[4 * pixel..4 * pixel + 4];
            assert!(center[3] > 0);
            assert_eq!(center[0] > 127, layer == 16, "layer {layer}: {center:?}");
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn belt_error_tracks_exterior_normals_and_preserves_coverage() -> Result<()> {
    let gpu = pollster::block_on(Renderer::new())?;
    let mut model = Model::default();
    model.push_path(
        &[[0., 0., 0.2], [8., 0., 0.2]],
        0.45,
        0.2,
        0,
        Feature::Other,
        0,
    )?;
    let mut view = View {
        width: 256,
        height: 128,
        elevation: 0.,
        azimuth: -90.,
        normal_debug: NormalDebug::Bead,
        ..Default::default()
    };
    let bead = gpu.render(&model, &view)?;
    view.vfa_um = 60.;
    assert_eq!(gpu.render(&model, &view)?, bead);
    // Force the exterior flag even on the first run, whose identifier may be zero.
    for s in &mut model.segments {
        s[12] = -s[12].abs();
    }
    gpu.clear_cache();
    for mode in [NormalDebug::Bead, NormalDebug::Shell, NormalDebug::Shading] {
        view.normal_debug = mode;
        view.vfa_um = 0.;
        let plain = gpu.render(&model, &view)?;
        view.vfa_um = 60.;
        let bent = gpu.render(&model, &view)?;
        assert_ne!(plain, bent);
        assert!(
            plain
                .iter()
                .skip(3)
                .step_by(4)
                .eq(bent.iter().skip(3).step_by(4))
        );
    }
    view.normal_debug = NormalDebug::Confidence;
    let confidence = gpu.render(&model, &view)?;
    assert!(
        confidence
            .as_chunks::<4>()
            .0
            .iter()
            .all(|p| p[0] == p[1] && p[1] == p[2])
    );
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn adaptive_shadow_and_path_ranges_preserve_the_full_msaa_frame() -> Result<()> {
    let gpu = pollster::block_on(Renderer::new())?;
    let mut model = Model::default();
    for i in 0..137 {
        let y = f64::from(i % 64) * 0.3;
        model.push_path(
            &[[0., y, 0.2], [10., y, 0.2]],
            0.45,
            0.2,
            (i % 2) as u8,
            Feature::Wall,
            0,
        )?;
    }
    let view = View {
        width: 197,
        height: 149,
        samples: 4,
        background: Some(Background::Studio),
        ..Default::default()
    };
    let expected = gpu.render(&model, &view)?;
    {
        let mut cache = gpu.cache.lock().unwrap();
        cache.sample_ms = 350.;
        cache.volume = None;
    }
    let (actual, _) = gpu.render_preview(&model, &view)?;
    assert_eq!(actual.len(), expected.len());
    let max = actual
        .iter()
        .zip(&expected)
        .map(|(a, b)| a.abs_diff(*b))
        .max()
        .unwrap();
    assert_eq!(max, 0);
    Ok(())
}
