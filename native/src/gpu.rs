use super::{Feature, Model};
use anyhow::{Context, Result, ensure};
use std::io::Read;
use wgpu::{util::DeviceExt, *};

const SCENE: &str = include_str!("../../src/scene.wgsl");
const GRID: u32 = 160;
const MATERIALS: usize = 64;
const FRAME: usize = MATERIALS + 32 * 8 * 2 + 256 * 4;

#[derive(serde::Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct View {
    pub materials: Vec<crate::Material>,
    pub blend: bool,
    pub file_colors: bool,
    pub width: u32,
    pub height: u32,
    /// Camera angles in degrees.
    pub azimuth: f32,
    pub elevation: f32,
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
            azimuth: -60.,
            elevation: 22.,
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
    deposit: ComputePipeline,
    fill: ComputePipeline,
    reduce: ComputePipeline,
    roof: RenderPipeline,
    normal: RenderPipeline,
    shade: RenderPipeline,
    cutout: RenderPipeline,
    irradiance: TextureView,
    environment: TextureView,
    panorama: Sampler,
    linear: Sampler,
    scene: [f32; FRAME + 16],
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

impl Renderer {
    pub async fn new() -> Result<Self> {
        let adapter = Instance::default()
            .request_adapter(&RequestAdapterOptions::default())
            .await?;
        let (device, queue) = adapter.request_device(&DeviceDescriptor::default()).await?;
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
            "{SCENE}\n{}\n{}",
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
        let deposit = compute("deposit");
        let fill = compute("fill");
        let reduce = compute("reduce");
        let buffers = [VertexBufferLayout {
            array_stride: 60,
            step_mode: VertexStepMode::Instance,
            attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Float32,4=>Float32x2,5=>Float32x2,6=>Float32x2],
        }];
        let pipeline = |name, format: TextureFormat| {
            let screen = name == "cutout";
            let roof = name == "storeLayer";
            device.create_render_pipeline(&RenderPipelineDescriptor {
                label: Some(name),
                layout: None,
                vertex: VertexState {
                    module: &print,
                    entry_point: Some(if screen {
                        "screen"
                    } else if roof {
                        "footprint"
                    } else {
                        "path"
                    }),
                    buffers: if screen { &[] } else { &buffers },
                    compilation_options: Default::default(),
                },
                primitive: PrimitiveState {
                    topology: PrimitiveTopology::TriangleStrip,
                    ..Default::default()
                },
                depth_stencil: (!screen && !roof).then_some(DepthStencilState {
                    format: TextureFormat::Depth32Float,
                    depth_write_enabled: true,
                    depth_compare: CompareFunction::Less,
                    stencil: Default::default(),
                    bias: Default::default(),
                }),
                multisample: MultisampleState {
                    count: if name == "shade" { 4 } else { 1 },
                    ..Default::default()
                },
                fragment: Some(FragmentState {
                    module: &print,
                    entry_point: Some(name),
                    targets: &[Some(format.into())],
                    compilation_options: Default::default(),
                }),
                multiview: None,
                cache: None,
            })
        };
        let roof = pipeline("storeLayer", TextureFormat::R8Unorm);
        let normal = pipeline("surfaceNormal", TextureFormat::Rgba8Unorm);
        let shade = pipeline("shade", TextureFormat::Rgba16Float);
        let cutout = pipeline("cutout", TextureFormat::Rgba8Unorm);
        if let Some(error) = device.pop_error_scope().await {
            anyhow::bail!("{error}")
        }
        let mut scene = [0.; FRAME + 16];
        let lights: serde_json::Value =
            serde_json::from_str(include_str!("../../src/studio.json"))?;
        let light = &lights[0];
        for i in 0..5 {
            for j in 0..3 {
                scene[28 + 4 * i + j] = light["directions"][3 * i + j]
                    .as_f64()
                    .context("missing studio direction")?
                    as f32;
            }
            if i < 3 {
                scene[31 + 4 * i] = light["floorRGB"][i]
                    .as_f64()
                    .context("missing floor color")? as f32;
            }
        }
        scene[FRAME + 8..FRAME + 12].copy_from_slice(&[
            light["softness"].as_f64().context("missing softness")? as f32,
            1.,
            1.,
            1.,
        ]);
        // Match the split-byte RGBA16F deltas written by studio.mjs.
        let mut packed = Vec::new();
        flate2::read::GzDecoder::new(&include_bytes!("../../src/studio.bin")[..])
            .read_to_end(&mut packed)?;
        let (low, high) = packed.split_at(packed.len() / 2);
        let mut deltas = low.iter().zip(high);
        let mut channels = [0u16; 4];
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
                usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
                view_formats: &[],
            });
            for level in 0..levels {
                let (w, h) = (width >> level, height >> level);
                let mut data = vec![0; (w * h * layers * 8) as usize];
                for (i, word) in data.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                    let (&lo, &hi) = deltas.next().context("truncated studio lighting")?;
                    let channel = &mut channels[i % 4];
                    *channel = channel.wrapping_add(u16::from_le_bytes([lo, hi]));
                    *word = channel.to_le_bytes();
                }
                queue.write_texture(
                    TexelCopyTextureInfo {
                        mip_level: level,
                        ..t.as_image_copy()
                    },
                    &data,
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
        let irradiance = upload(64, 32, 5, 1)?;
        let environment = upload(512, 256, 1, 7)?;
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
        Ok(Self {
            device,
            queue,
            roof,
            normal,
            shade,
            cutout,
            deposit,
            fill,
            reduce,
            irradiance,
            environment,
            panorama,
            linear,
            scene,
        })
    }

    fn uniforms(&self, m: &Model, v: &View) -> Result<Buffer> {
        let mut data = self.scene;
        let [x, y, z] = ((m.high + m.low) * 0.5).as_vec3().to_array();
        let extent = (m.high - m.low).as_vec3().max(glam::Vec3::ONE);
        let span = extent.max_element();
        let (sa, ca) = v.azimuth.to_radians().sin_cos();
        let (se, ce) = v.elevation.to_radians().sin_cos();
        let (w, h) = (v.width as f32, v.height as f32);
        let half = span * if h < 380. { 0.91 } else { 0.772 };
        data[..28].copy_from_slice(&[
            -sa,
            ca,
            0.,
            half * (w / h).max(1.),
            -ca * se,
            -sa * se,
            ce,
            half * (h / w).max(1.),
            ca * ce,
            sa * ce,
            se,
            span * 5.,
            x,
            y,
            z,
            (span + 4.) / (GRID - 6) as f32,
            0.,
            0.,
            v.hidden.iter().fold(0, |mask, f| mask | f.mask()) as f32,
            1.,
            0.9,
            0.9,
            0.9,
            0.,
            w,
            h,
            extent.z * 0.5,
            GRID as f32,
        ]);
        data[FRAME + 12] = extent.x / 2.;
        data[FRAME + 13] = extent.y / 2.;
        if (v.blend || m.mixing.active()) && m.tools.len() > 1 {
            data[FRAME + 2] = (extent.x.max(extent.y) + 2.).max(768. * 0.08);
            data[FRAME + 3] = (extent.z / 262142.).max(0.001);
        }
        crate::Material::inclusions(&mut data[48..64]);
        let colors = m.colors();
        let fallback = crate::Material {
            roughness: Some(v.roughness),
            ..Default::default()
        };
        for (i, &tool) in m.tools.iter().enumerate() {
            let mut color = v.colors[i % v.colors.len()];
            if v.file_colors
                && let Some(Some(hex)) = colors.get(tool as usize)
            {
                color = crate::finish::rgb(hex);
            }
            let imported = if m.mixing.active() && v.file_colors && crate::finish::calibrated(color)
            {
                crate::Material {
                    preset: crate::Preset::Mix,
                    ..Default::default()
                }
            } else {
                fallback.clone()
            };
            let (finish, medium) = v
                .materials
                .get(i)
                .unwrap_or(&imported)
                .uniforms(color, v.blend || m.mixing.active())?;
            let k = MATERIALS + i * 8;
            data[k..k + 8].copy_from_slice(&finish);
            data[k + 256..k + 264].copy_from_slice(&medium);
            if finish[4] > 0. {
                data[FRAME + 7] = 1.;
            }
        }
        if !m.mixing.stacks.is_empty() {
            data[FRAME..FRAME + 2].copy_from_slice(
                &crate::mixing::Beads::from_segments(&m.segments)
                    .profile()
                    .map(|x| x as f32),
            );
            for (&id, parts) in &m.mixing.stacks {
                let color = crate::material::stack(parts.iter().filter_map(|&(tool, ratio)| {
                    let slot = m.tools.iter().position(|&t| t == tool)?;
                    let offset = MATERIALS + 256 + slot * 8;
                    Some((ratio, data[offset..offset + 8].try_into().unwrap()))
                }));
                let offset = MATERIALS + 512 + (id as usize + 1) * 4;
                data[offset..offset + 3].copy_from_slice(&color);
            }
        }
        Ok(self.device.create_buffer_init(&util::BufferInitDescriptor {
            label: Some("Scene"),
            contents: bytemuck::cast_slice(&data),
            usage: BufferUsages::UNIFORM,
        }))
    }

    fn volume(
        &self,
        cmd: &mut CommandEncoder,
        uniforms: &Buffer,
        paths: &[(Buffer, u32)],
    ) -> (TextureView, Buffer) {
        let d = &self.device;
        let mass = d.create_buffer(&BufferDescriptor {
            size: 8 * u64::from(GRID).pow(3),
            usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
            label: None,
            mapped_at_creation: false,
        });
        let grid = d.create_texture(&TextureDescriptor {
            label: Some("Density"),
            size: Extent3d {
                width: GRID,
                height: GRID,
                depth_or_array_layers: GRID,
            },
            dimension: TextureDimension::D3,
            mip_level_count: 5,
            sample_count: 1,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::STORAGE_BINDING,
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
                    (1, buf.as_entire_binding()),
                    (2, uniforms.as_entire_binding()),
                ],
            );
            pass.set_bind_group(0, &bindings, &[]);
            pass.dispatch_workgroups(count.div_ceil(64), 1, 1);
        }
        let mip = |level| {
            grid.create_view(&TextureViewDescriptor {
                base_mip_level: level,
                mip_level_count: Some(1),
                ..Default::default()
            })
        };
        for level in 0..5 {
            let output = mip(level);
            let (pipeline, bindings) = if level == 0 {
                (
                    &self.fill,
                    group(
                        d,
                        self.fill.get_bind_group_layout(0),
                        [(0, mass.as_entire_binding()), (3, tex(&output))],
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
            let n = (GRID >> level).div_ceil(4);
            pass.dispatch_workgroups(n, n, n);
        }
        (grid.create_view(&Default::default()), mass)
    }
    /// Render straight-alpha RGBA8 pixels, row-major, with a transparent background.
    pub fn render(&self, m: &Model, v: &View) -> Result<Vec<u8>> {
        let d = &self.device;
        let (width, height) = (v.width, v.height);
        let limit = d.limits().max_texture_dimension_2d;
        ensure!(
            width > 0 && height > 0 && width.max(height) <= limit,
            "invalid output size"
        );
        ensure!(
            !v.colors.is_empty()
                && (0.0..=1.).contains(&v.roughness)
                && v.azimuth.is_finite()
                && v.elevation.is_finite(),
            "invalid material or camera"
        );
        let layer = v.layers.unwrap_or(m.layers.len());
        ensure!((1..=m.layers.len()).contains(&layer), "invalid layer count");
        let paths: Vec<_> = m.segments[..m.layers[layer - 1]]
            .chunks(1 << 20)
            .map(|chunk| {
                (
                    d.create_buffer_init(&util::BufferInitDescriptor {
                        label: Some("paths"),
                        contents: bytemuck::cast_slice(chunk),
                        usage: BufferUsages::VERTEX | BufferUsages::STORAGE,
                    }),
                    chunk.len() as u32,
                )
            })
            .collect();
        let uniforms = self.uniforms(m, v)?;
        let mut cmd = d.create_command_encoder(&Default::default());
        let (density, mass) = self.volume(&mut cmd, &uniforms, &paths);
        let size = Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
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
        // Match the web wall prepass for thin alternating color layers.
        let mut prepass = size;
        if (v.blend || m.mixing.active())
            && m.tools.len() > 1
            && m.mixing.stacks.is_empty()
            && (m.mixing.active() || v.materials.iter().any(|m| m.preset == crate::Preset::Mix))
        {
            prepass.height = height.max((4 * height).min(limit).min(14_000_000 / width));
        }
        let normals =
            texture(TextureFormat::Rgba8Unorm, 1, prepass).create_view(&Default::default());
        let depth =
            texture(TextureFormat::Depth32Float, 1, prepass).create_view(&Default::default());
        let hdr = target(TextureFormat::Rgba16Float, 1).create_view(&Default::default());
        let output = target(TextureFormat::Rgba8Unorm, 1);
        let scene = |p: &RenderPipeline| {
            group(
                d,
                p.get_bind_group_layout(0),
                [(0, uniforms.as_entire_binding())],
            )
        };
        let draw = |cmd: &mut CommandEncoder,
                    pipeline: &RenderPipeline,
                    color: &TextureView,
                    resolve_target: Option<&TextureView>,
                    z: Option<&TextureView>,
                    groups: &[BindGroup]| {
            let mut pass = cmd.begin_render_pass(&RenderPassDescriptor {
                color_attachments: &[Some(RenderPassColorAttachment {
                    view: color,
                    resolve_target,
                    depth_slice: None,
                    ops: Operations {
                        load: LoadOp::Clear(Color::TRANSPARENT),
                        store: StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: z.map(|view| RenderPassDepthStencilAttachment {
                    view,
                    depth_ops: Some(Operations {
                        load: LoadOp::Clear(1.),
                        store: StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            for (i, g) in groups.iter().enumerate() {
                pass.set_bind_group(i as u32, g, &[]);
            }
            let roof = pipeline == &self.roof;
            if z.is_some() || roof {
                for (buf, count) in &paths {
                    pass.set_vertex_buffer(0, buf.slice(..));
                    pass.draw(0..if roof { 4 } else { 18 }, 0..*count);
                }
            } else {
                pass.draw(0..3, 0..1);
            }
        };
        if (v.blend || m.mixing.active()) && m.tools.len() > 1 {
            cmd.clear_buffer(&mass, 0, None);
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
            );
        }
        draw(
            &mut cmd,
            &self.normal,
            &normals,
            None,
            Some(&depth),
            &[scene(&self.normal)],
        );
        // The shared shader requires bindings for wood, columns and lighting even when
        // color mixing and the floor are disabled.
        let light = group(
            d,
            self.shade.get_bind_group_layout(1),
            [
                (0, tex(&self.irradiance)),
                (1, tex(&self.environment)),
                (2, BindingResource::Sampler(&self.panorama)),
                (3, tex(&density)),
                (4, BindingResource::Sampler(&self.linear)),
                (5, tex(&depth)),
                (6, tex(&self.environment)),
                (7, tex(&normals)),
                (9, mass.as_entire_binding()),
            ],
        );
        let ground = group(
            d,
            self.shade.get_bind_group_layout(2),
            [(0, tex(&self.environment))],
        );
        draw(
            &mut cmd,
            &self.shade,
            &target(TextureFormat::Rgba16Float, 4).create_view(&Default::default()),
            Some(&hdr),
            Some(&target(TextureFormat::Depth32Float, 4).create_view(&Default::default())),
            &[scene(&self.shade), light, ground],
        );
        let display = group(d, self.cutout.get_bind_group_layout(0), [(1, tex(&hdr))]);
        draw(
            &mut cmd,
            &self.cutout,
            &output.create_view(&Default::default()),
            None,
            None,
            &[display],
        );
        let pitch = (width * 4).next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT);
        let buffer = d.create_buffer(&BufferDescriptor {
            label: None,
            size: u64::from(pitch) * u64::from(height),
            usage: BufferUsages::MAP_READ | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        cmd.copy_texture_to_buffer(
            output.as_image_copy(),
            TexelCopyBufferInfo {
                buffer: &buffer,
                layout: TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(pitch),
                    rows_per_image: None,
                },
            },
            size,
        );
        self.queue.submit([cmd.finish()]);
        let (tx, rx) = std::sync::mpsc::channel();
        buffer.slice(..).map_async(MapMode::Read, move |result| {
            let _ = tx.send(result);
        });
        d.poll(PollType::Wait)?;
        rx.recv()??;
        let mapped = buffer.slice(..).get_mapped_range();
        let mut pixels = Vec::with_capacity((width * height * 4) as usize);
        for row in mapped.chunks_exact(pitch as usize) {
            pixels.extend_from_slice(&row[..width as usize * 4]);
        }
        // cutout outputs premultiplied coverage for the browser canvas.
        for pixel in pixels.as_chunks_mut::<4>().0 {
            let a = u32::from(pixel[3]);
            if a > 0 && a < 255 {
                for c in &mut pixel[..3] {
                    *c = ((u32::from(*c) * 255 + a / 2) / a).min(255) as u8;
                }
            }
        }
        Ok(pixels)
    }
}
