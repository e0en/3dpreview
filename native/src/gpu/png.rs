use super::*;

// One query per newly accumulated sample. Only the material and scale reference
// count, since the floor alone can cover every output pixel.
pub(super) struct Visibility {
    pub set: QuerySet,
    count: u32,
    results: Buffer,
}

impl Visibility {
    pub fn new(d: &Device, count: u32) -> Self {
        Self {
            count,
            set: d.create_query_set(&QuerySetDescriptor {
                label: None,
                ty: QueryType::Occlusion,
                count,
            }),
            results: d.create_buffer(&BufferDescriptor {
                label: None,
                size: u64::from(count) * 8,
                usage: BufferUsages::QUERY_RESOLVE | BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            }),
        }
    }

    pub fn resolve(&self, cmd: &mut CommandEncoder, readback: &Buffer) {
        cmd.resolve_query_set(&self.set, 0..self.count, &self.results, 0);
        cmd.copy_buffer_to_buffer(
            &self.results,
            0,
            readback,
            readback.size() - self.results.size(),
            self.results.size(),
        );
    }

    pub fn visible(&self, bytes: &[u8]) -> bool {
        bytes[bytes.len() - self.results.size() as usize..]
            .iter()
            .any(|&n| n != 0)
    }
}

pub(super) fn map_read(d: &Device, buffer: &Buffer) -> Result<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    buffer.slice(..).map_async(MapMode::Read, move |result| {
        let _ = tx.send(result);
    });
    d.poll(PollType::Wait)?;
    rx.recv()??;
    Ok(())
}

impl Renderer {
    // Retry a failed PNG mapping from the completed texture. No new samples
    // or camera changes may occur between strips.
    pub(super) fn read_strips(
        &self,
        texture: &Texture,
        pitch: u32,
        query: Option<&Visibility>,
    ) -> Result<Vec<u8>> {
        let d = &self.device;
        let rows = (texture.height().div_ceil(2)).min(128);
        let extra = query.map_or(0, |q| q.results.size());
        let buffer = d.create_buffer(&BufferDescriptor {
            label: None,
            size: u64::from(rows) * u64::from(pitch) + extra,
            usage: BufferUsages::MAP_READ | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let mut bytes = Vec::new();
        bytes.try_reserve(texture.height() as usize * pitch as usize + extra as usize)?;
        for y in (0..texture.height()).step_by(rows as usize) {
            let height = rows.min(texture.height() - y);
            let mut cmd = d.create_command_encoder(&Default::default());
            let mut source = texture.as_image_copy();
            source.origin.y = y;
            cmd.copy_texture_to_buffer(
                source,
                TexelCopyBufferInfo {
                    buffer: &buffer,
                    layout: TexelCopyBufferLayout {
                        bytes_per_row: Some(pitch),
                        ..Default::default()
                    },
                },
                Extent3d {
                    height,
                    ..texture.size()
                },
            );
            let last = y + height == texture.height();
            if last && let Some(q) = query {
                q.resolve(&mut cmd, &buffer);
            }
            self.queue.submit([cmd.finish()]);
            map_read(d, &buffer)?;
            let mapped = buffer.slice(..).get_mapped_range();
            bytes.extend_from_slice(&mapped[..(height * pitch) as usize]);
            if last {
                bytes.extend_from_slice(&mapped[mapped.len() - extra as usize..]);
            }
            drop(mapped);
            buffer.unmap();
        }
        Ok(bytes)
    }
}
