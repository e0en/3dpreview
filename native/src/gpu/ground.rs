use super::*;

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Background {
    Studio,
    Ivory,
    Sage,
    Slate,
    Charcoal,
    Mat,
    Glass,
    Stone,
    Oak,
    Custom([u8; 3]),
}

impl Background {
    pub(super) fn write(self, data: &mut [f32; scene::FLOATS], v: &View) {
        let (color, kind) = match self {
            Self::Studio => (0xEDEEEF, 1.),
            Self::Ivory => (0xF5EDDD, 1.),
            Self::Sage => (0xC1D1C4, 1.),
            Self::Slate => (0xA2B7CB, 1.),
            Self::Charcoal => (0x303239, 1.),
            Self::Mat => (0x326050, 2.),
            Self::Glass => (0xDCD9D0, 4.),
            Self::Oak => (0xBE966B, 3.),
            Self::Custom([r, g, b]) => (u32::from_be_bytes([0, r, g, b]), 0.),
            Self::Stone => (0xAAA5A1, 5.),
        };
        for i in 0..3 {
            data[scene::BACKGROUND + i] = ((color >> (16 - 8 * i)) & 255) as f32 / 255.;
        }
        data[scene::BACKGROUND + 3] = kind;
        let glass = kind == 4.;
        let reflection = if !v.transparent && (glass || kind <= 1.) && v.elevation > 0. {
            fdm_core::camera::reflection_size([v.width, v.height], glass)
        } else {
            [1, 1]
        };
        for (i, n) in reflection.into_iter().enumerate() {
            data[scene::DIRECTIONS + (3 + i) * scene::DIRECTIONS_STRIDE + 3] = n as f32;
        }
    }
}

pub(super) fn light_gain(v: &View) -> Result<[f32; 3]> {
    ensure!(
        (2500..=10500).contains(&v.temperature) && v.intensity <= 200,
        "invalid temperature or intensity"
    );
    let points = [
        [1.978, 0.784, 0.136],
        [1.5, 0.907, 0.391],
        [1.247, 0.961, 0.631],
        [1.096, 0.987, 0.834],
        [1., 1., 1.],
        [0.934, 1.006, 1.136],
        [0.887, 1.009, 1.249],
        [0.851, 1.011, 1.342],
        [0.824, 1.011, 1.419],
    ];
    let p = (v.temperature - 2500) as f32 / 1000.;
    let i = (p as usize).min(points.len() - 2);
    Ok(std::array::from_fn(|c| {
        (points[i][c] + (points[i + 1][c] - points[i][c]) * (p - i as f32)) * v.intensity as f32
            / 100.
    }))
}

pub(super) struct Floor {
    oak: OnceLock<TextureView>,
    light: RenderPipeline,
    reduce: RenderPipeline,
    reflection: RenderPipeline,
    blur: [RenderPipeline; 2],
    color: [RenderPipeline; 2],
    pub display: RenderPipeline,
    pub orbit: RenderPipeline,
}
pub(super) struct Shadow {
    key: Vec<f32>,
    pub map: TextureView,
}

impl Renderer {
    pub(super) fn oak<'a>(&'a self, v: &View, light: &'a Light) -> &'a TextureView {
        if !matches!(v.background, Some(Background::Oak)) {
            return &light.environment;
        }
        self.floor().oak.get_or_init(|| {
            let mut data = Vec::new();
            flate2::read::GzDecoder::new(&include_bytes!("../../../src/oak.bin")[..])
                .read_to_end(&mut data)
                .expect("embedded oak mip chain");
            self.device
                .create_texture_with_data(
                    &self.queue,
                    &TextureDescriptor {
                        label: Some("Oak desk"),
                        size: Extent3d {
                            width: 1024,
                            height: 1024,
                            depth_or_array_layers: 1,
                        },
                        mip_level_count: 11,
                        sample_count: 1,
                        dimension: TextureDimension::D2,
                        format: TextureFormat::Rgba8UnormSrgb,
                        usage: TextureUsages::COPY_SRC | TextureUsages::TEXTURE_BINDING,
                        view_formats: &[],
                    },
                    util::TextureDataOrder::MipMajor,
                    &data,
                )
                .create_view(&Default::default())
        })
    }

    pub(super) fn floor(&self) -> &Floor {
        self.floor.get_or_init(|| {
            let pass = |name| {
                print_pipeline(
                    &self.device,
                    &self.print,
                    name,
                    TextureFormat::Rgba8Unorm,
                    1,
                )
            };
            Floor {
                oak: OnceLock::new(),
                light: pass("floorLight"),
                reduce: pass("reduceShadow"),
                reflection: pass("reflectionColor"),
                blur: [pass("blurReflection"), pass("verticalBlur")],
                color: [4, 1].map(|count| {
                    print_pipeline(
                        &self.device,
                        &self.print,
                        "floorColor",
                        TextureFormat::Rgba16Float,
                        count,
                    )
                }),
                display: pass("display"),
                orbit: pass("sceneOrbit"),
            }
        })
    }

    pub(super) fn ground(
        &self,
        cmd: &mut CommandEncoder,
        data: &[f32; scene::FLOATS],
        v: &View,
        density: &TextureView,
        shadow: &mut Option<Shadow>,
        adaptive: bool,
    ) -> Result<Option<(RenderPipeline, Vec<BindGroup>)>> {
        let d = &self.device;
        let floor = self.floor();
        let light = &self.lights[v.light];
        let target = |width, height, mip_level_count| {
            d.create_texture(&TextureDescriptor {
                label: Some("Ground"),
                size: Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba8Unorm,
                usage: TextureUsages::COPY_SRC
                    | TextureUsages::RENDER_ATTACHMENT
                    | TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&Default::default())
        };
        let bind = |p: &RenderPipeline, entries: Vec<_>| {
            vec![
                group(
                    d,
                    p.get_bind_group_layout(0),
                    [(0, self.uniforms.as_entire_binding())],
                ),
                group(d, p.get_bind_group_layout(1), entries),
            ]
        };
        let draw = |cmd: &mut CommandEncoder,
                    p: &RenderPipeline,
                    out: &TextureView,
                    groups: &[BindGroup],
                    rows: Option<(u32, u32, u32)>| {
            let mut pass = cmd.begin_render_pass(&RenderPassDescriptor {
                color_attachments: &[Some(RenderPassColorAttachment {
                    view: out,
                    resolve_target: None,
                    depth_slice: None,
                    ops: Operations {
                        load: if rows.is_some_and(|(y, _, _)| y > 0) {
                            LoadOp::Load
                        } else {
                            LoadOp::Clear(Color::TRANSPARENT)
                        },
                        store: StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(p);
            for (i, g) in groups.iter().enumerate() {
                pass.set_bind_group(i as u32, g, &[]);
            }
            if let Some((y, height, band)) = rows {
                // Interleave the six bands to measure the center as well as the edges.
                for row in (y..GRID * 3).step_by(band as usize) {
                    pass.set_scissor_rect(0, row, GRID * 3, height.min(GRID * 3 - row));
                    pass.draw(0..3, 0..1);
                }
            } else {
                pass.draw(0..3, 0..1);
            }
        };
        let sampler = BindingResource::Sampler(&self.linear);
        // The shadow lives in model space. Only transmitting materials tint it.
        let mut key = vec![
            v.light as f32,
            data[scene::TRANSMITTING],
            data[scene::SINGLE_MEDIUM],
        ];
        if data[scene::TRANSMITTING] > 0. {
            key.extend_from_slice(&data[scene::MATERIALS..scene::MEDIA]);
        }
        let dye;
        if shadow.as_ref().is_none_or(|s| s.key != key) {
            let edge = GRID * 3;
            let levels = if data[scene::TRANSMITTING] == 0. || data[scene::SINGLE_MEDIUM] > 0. {
                edge.ilog2() + 1
            } else {
                1
            };
            let map = target(edge, edge, levels);
            let mip = |level| {
                map.texture().create_view(&TextureViewDescriptor {
                    base_mip_level: level,
                    mip_level_count: Some(1),
                    ..Default::default()
                })
            };
            let mut previous = mip(0);
            dye = if data[scene::TRANSMITTING] > 0. {
                self.dye(cmd, density)
            } else {
                density.clone()
            };
            let p = &floor.light;
            let groups = bind(
                p,
                vec![
                    (0, tex(&light.irradiance)),
                    (2, BindingResource::Sampler(&self.panorama)),
                    (3, tex(density)),
                    (4, sampler.clone()),
                    (8, tex(&dye)),
                ],
            );
            if adaptive {
                self.flush(cmd)?;
                let band = (GRID * 3).div_ceil(6);
                let mut height = 8;
                let mut y = 0;
                while y < band {
                    height = height.min(band - y);
                    draw(cmd, p, &previous, &groups, Some((y, height, band)));
                    y += height;
                    if y < band {
                        let elapsed = self.flush(cmd)?;
                        height = crate::schedule::next_shadow_rows(height, elapsed, band - y);
                    }
                }
            } else {
                draw(cmd, p, &previous, &groups, None);
            }
            // The strand shader samples coarser levels for diffuse floor bounce.
            for level in 1..levels {
                let next = mip(level);
                let p = &floor.reduce;
                let inputs = group(
                    d,
                    p.get_bind_group_layout(0),
                    [(1, tex(&previous)), (4, sampler.clone())],
                );
                draw(cmd, p, &next, &[inputs], None);
                previous = next;
            }
            *shadow = Some(Shadow { key, map });
        }
        if v.transparent {
            return Ok(None);
        }
        let [w, h] =
            [3, 4].map(|i| data[scene::DIRECTIONS + i * scene::DIRECTIONS_STRIDE + 3] as u32);
        let mirror = target(w, h, 1);
        if w > 1 || h > 1 {
            let p = &floor.reflection;
            draw(
                cmd,
                p,
                &mirror,
                &bind(p, vec![(3, tex(density)), (4, sampler.clone())]),
                None,
            );
            if data[scene::BACKGROUND + 3] != 4. {
                let scratch = target(w, h, 1);
                for (p, (src, dst)) in floor
                    .blur
                    .iter()
                    .zip([(&mirror, &scratch), (&scratch, &mirror)])
                {
                    let mut groups = bind(p, vec![(4, sampler.clone())]);
                    groups.push(group(d, p.get_bind_group_layout(2), [(1, tex(src))]));
                    draw(cmd, p, dst, &groups, None);
                }
            }
        }
        let p = &floor.color[usize::from(v.moving)];
        let mut groups = bind(
            p,
            vec![
                (2, BindingResource::Sampler(&self.panorama)),
                (4, sampler),
                (6, tex(self.oak(v, light))),
            ],
        );
        groups.push(group(
            d,
            p.get_bind_group_layout(2),
            [(0, tex(&shadow.as_ref().unwrap().map)), (1, tex(&mirror))],
        ));
        Ok(Some((p.clone(), groups)))
    }
}
