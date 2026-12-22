// Share the completed native frame's scene with the embedded WebGL viewport.
// Copy each requested texture's mip chain into one staging buffer and remove
// WebGPU's row padding before sending tightly packed texels to WebGL.
use super::*;

impl Renderer {
    /// WebGL owns the next drag. Keep the density grid and shadow for the next
    /// still, but release duplicate geometry and full-resolution attachments.
    pub fn release_preview(&self, keep_average: bool) -> Result<()> {
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| anyhow::anyhow!("renderer needs reset"))?;
        cache.paths.clear();
        cache.sections.clear();
        cache.targets = None;
        if !keep_average {
            cache.average = None;
        }
        Ok(())
    }

    /// Stage the same chunks while WebGL is drawing, before the first still.
    pub fn prepare_preview(&self, model: &Model) -> Result<()> {
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| anyhow::anyhow!("renderer needs reset"))?;
        let Cache {
            revision,
            volume,
            paths,
            sections,
            ..
        } = &mut *cache;
        if revision
            .as_ref()
            .is_some_and(|id| Arc::ptr_eq(id, &model.revision))
            && let Some(grid) = volume
        {
            self.upload_paths(model, grid.count, paths, sections);
            // Flush mapped uploads before the first render submission.
            self.queue.submit([]);
        }
        Ok(())
    }

    pub fn motion_scene(
        &self,
        model: &Model,
        view: &View,
        density: bool,
        lighting: bool,
    ) -> Result<Vec<u8>> {
        let cache = self
            .cache
            .lock()
            .map_err(|_| anyhow::anyhow!("renderer needs reset"))?;
        ensure!(
            cache
                .revision
                .as_ref()
                .is_some_and(|id| Arc::ptr_eq(id, &model.revision)),
            "stale model"
        );
        let volume = cache.volume.as_ref().context("missing volume")?;
        ensure!(!view.colors.is_empty(), "empty palette");
        let light = self.lights.get(view.light).context("unknown light")?;
        ensure!(!view.banana, "use native motion for the scale reference");
        let (data, layout) = Self::scene_data(light.scene, model, view, cache.profile, None)?;
        ensure!(
            model.sections.is_empty()
                && !model.mixing.active()
                && !view.blend
                && data[scene::TRANSMITTING] == 0.,
            "use native motion for this material"
        );
        ensure!(layout.same_grid(volume.layout), "stale density grid");
        let shadow = volume.shadow.as_ref().context("missing shadow")?;
        let mut bytes = (volume.count as u32).to_le_bytes().to_vec();
        bytes.extend_from_slice(bytemuck::cast_slice(&data));
        let mut textures = vec![shadow.map.texture()];
        if density {
            textures.push(volume.density.texture());
        }
        if lighting {
            textures.extend([light.irradiance.texture(), light.environment.texture()]);
            if matches!(view.background, Some(Background::Oak)) {
                textures.push(self.oak(view, light).texture());
            }
        }
        let mut size = 0;
        let mut copies = Vec::new();
        for texture in textures {
            let pixel = texture
                .format()
                .block_copy_size(None)
                .context("unsupported texture")?;
            for level in 0..texture.mip_level_count() {
                let extent = texture.size().mip_level_size(level, texture.dimension());
                let row = extent.width * pixel;
                let pitch = row.next_multiple_of(COPY_BYTES_PER_ROW_ALIGNMENT);
                let rows = extent.height * extent.depth_or_array_layers;
                copies.push((texture, level, extent, row, pitch, rows, size));
                size += u64::from(pitch) * u64::from(rows);
            }
        }
        let staging = self.device.create_buffer(&BufferDescriptor {
            label: Some("Motion textures"),
            size,
            usage: BufferUsages::COPY_DST | BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut cmd = self.device.create_command_encoder(&Default::default());
        for &(texture, level, extent, _, pitch, _, offset) in &copies {
            cmd.copy_texture_to_buffer(
                TexelCopyTextureInfo {
                    mip_level: level,
                    ..texture.as_image_copy()
                },
                TexelCopyBufferInfo {
                    buffer: &staging,
                    layout: TexelCopyBufferLayout {
                        offset,
                        bytes_per_row: Some(pitch),
                        rows_per_image: Some(extent.height),
                    },
                },
                extent,
            );
        }
        self.queue.submit([cmd.finish()]);
        let (tx, rx) = std::sync::mpsc::channel();
        staging.slice(..).map_async(MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        self.device.poll(PollType::Wait)?;
        rx.recv()??;
        let mapped = staging.slice(..).get_mapped_range();
        bytes.reserve(size as usize);
        for (_, _, _, row, pitch, rows, offset) in copies {
            for line in mapped[offset as usize..]
                .chunks_exact(pitch as usize)
                .take(rows as usize)
            {
                bytes.extend_from_slice(&line[..row as usize]);
            }
        }
        Ok(bytes)
    }
}

impl Model {
    /// The client caches whole path chunks across changes to layer visibility.
    pub fn motion_paths(&self, index: usize) -> Result<&[u8]> {
        let chunk = self
            .segments
            .chunks(1 << 18)
            .nth(index)
            .context("invalid motion chunk")?;
        Ok(bytemuck::cast_slice(chunk))
    }
}
