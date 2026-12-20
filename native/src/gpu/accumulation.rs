use super::*;

/// Match the browser's copyFrame pass. Keep RGB and coverage linear until display.
pub(super) struct Accumulation {
    pub(super) checkpoint: Option<convergence::Checkpoint>,
    pub(super) visible: Option<bool>,
    pub(super) completed: u32,
    pub(super) scene: [f32; scene::FLOATS],
    pub(super) transparent: bool,
    pipeline: RenderPipeline,
    pub(super) average: TextureView,
}

impl Accumulation {
    pub(super) fn new(
        renderer: &Renderer,
        targets: &Targets,
        scene: [f32; scene::FLOATS],
        transparent: bool,
    ) -> Self {
        let d = &renderer.device;
        let pipeline = renderer.accumulate.get_or_init(|| {
            print_pipeline(
                d,
                &renderer.print,
                "copyFrame",
                TextureFormat::Rgba16Float,
                1,
            )
        });
        let average = d
            .create_texture(&TextureDescriptor {
                label: Some("Average HDR"),
                size: targets.size,
                dimension: TextureDimension::D2,
                mip_level_count: 1,
                sample_count: 1,
                format: TextureFormat::Rgba16Float,
                usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&Default::default());
        Self {
            pipeline: pipeline.clone(),
            scene,
            transparent,
            checkpoint: None,
            visible: None,
            completed: 0,
            average,
        }
    }

    pub(super) fn blend(
        &self,
        d: &Device,
        targets: &Targets,
        cmd: &mut CommandEncoder,
        sample: u32,
    ) {
        // The binding references the transient HDR input. Only the accumulated
        // texture needs to survive an idle preview for a later PNG export.
        let bindings = targets.blend.get_or_init(|| {
            group(
                d,
                self.pipeline.get_bind_group_layout(0),
                [(1, tex(&targets.hdr))],
            )
        });
        let mut pass = cmd.begin_render_pass(&RenderPassDescriptor {
            color_attachments: &[Some(RenderPassColorAttachment {
                view: &self.average,
                resolve_target: None,
                depth_slice: None,
                ops: Operations {
                    load: if sample == 0 {
                        LoadOp::Clear(Color::TRANSPARENT)
                    } else {
                        LoadOp::Load
                    },
                    store: StoreOp::Store,
                },
            })],
            ..Default::default()
        });
        let w = fdm_core::camera::sample_weight(sample);
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, bindings, &[]);
        pass.set_blend_constant(Color {
            r: w,
            g: w,
            b: w,
            a: w,
        });
        pass.draw(0..3, 0..1);
    }
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn still_samples_refine_coverage_without_contaminating_other_frames() -> Result<()> {
    let gpu = pollster::block_on(Renderer::new())?;
    let mut model = Model::default();
    model.push_path(
        &[[0., 0., 0.2], [10., 2., 0.2]],
        0.45,
        0.2,
        0,
        Feature::Wall,
        0,
    )?;
    let mut view = View {
        width: 151,
        height: 105,
        ..Default::default()
    };
    let first = gpu.render(&model, &view)?;
    view.samples = 8;
    let refined = gpu.render(&model, &view)?;
    let coverage = |pixels: &[u8]| {
        pixels
            .as_chunks::<4>()
            .0
            .iter()
            .map(|p| p[3])
            .collect::<std::collections::BTreeSet<_>>()
    };
    assert!(coverage(&refined).len() > coverage(&first).len());
    assert_eq!(refined, gpu.render(&model, &view)?);
    for background in [None, Some(Background::Studio)] {
        view.background = background;
        view.samples = 3;
        gpu.render(&model, &view)?;
        view.samples = 8;
        let resumed = gpu.render(&model, &view)?;
        gpu.clear_cache();
        assert_eq!(resumed, gpu.render(&model, &view)?);
        view.azimuth += 15.;
        view.samples = 10;
        let rotated = gpu.render(&model, &view)?;
        gpu.clear_cache();
        assert_eq!(rotated, gpu.render(&model, &view)?);
    }
    view.azimuth -= 30.;
    view.background = None;
    view.samples = 1;
    assert_eq!(first, gpu.render(&model, &view)?);
    for samples in [0, 257] {
        view.samples = samples;
        assert!(gpu.render(&model, &view).is_err());
    }
    Ok(())
}
