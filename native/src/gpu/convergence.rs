use super::*;

/// Keep the checkpoint with its HDR accumulation so camera and scene changes
/// invalidate both. The result travels in the existing RGBA readback.
pub(super) struct Checkpoint {
    earlier: Texture,
    samples: u32,
}

impl Checkpoint {
    pub(super) fn record(
        slot: &mut Option<Self>,
        renderer: &Renderer,
        targets: &Targets,
        cmd: &mut CommandEncoder,
        samples: u32,
    ) -> bool {
        let d = &renderer.device;
        let size = targets.size;
        let current = &targets.output;
        if samples == 2 {
            *slot = Some(Self {
                earlier: d.create_texture(&TextureDescriptor {
                    label: Some("Preview checkpoint"),
                    size,
                    dimension: TextureDimension::D2,
                    mip_level_count: 1,
                    sample_count: 1,
                    format: current.format(),
                    usage: TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                }),
                samples,
            });
        }
        let Some(check) = slot else { return false };
        if samples != 2 && samples != 2 * check.samples {
            return false;
        }
        if samples > 2 {
            let pipeline = renderer.compare.get_or_init(|| {
                let module = d.create_shader_module(ShaderModuleDescriptor {
                    label: Some("Preview convergence"),
                    source: ShaderSource::Wgsl(
                        include_str!("../../../src/convergence.wgsl").into(),
                    ),
                });
                d.create_compute_pipeline(&ComputePipelineDescriptor {
                    label: Some("compare"),
                    layout: None,
                    module: &module,
                    entry_point: Some("compare"),
                    compilation_options: Default::default(),
                    cache: None,
                })
            });
            let flag = d.create_buffer(&BufferDescriptor {
                label: Some("Needs more samples"),
                size: 4,
                usage: BufferUsages::STORAGE | BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let bindings = group(
                d,
                pipeline.get_bind_group_layout(0),
                [
                    (0, tex(&check.earlier.create_view(&Default::default()))),
                    (1, tex(&current.create_view(&Default::default()))),
                    (2, flag.as_entire_binding()),
                ],
            );
            {
                let mut pass = cmd.begin_compute_pass(&Default::default());
                pass.set_pipeline(pipeline);
                pass.set_bind_group(0, &bindings, &[]);
                pass.dispatch_workgroups(size.width.div_ceil(32), size.height.div_ceil(32), 1);
            }
            let read = &targets.readback;
            cmd.copy_buffer_to_buffer(&flag, 0, read, read.size() - 4, 4);
        }
        if samples < 32 {
            cmd.copy_texture_to_texture(
                current.as_image_copy(),
                check.earlier.as_image_copy(),
                size,
            );
            check.samples = samples;
        } else {
            *slot = None;
        }
        samples > 2
    }
}
