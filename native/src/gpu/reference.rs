use super::*;
use glam::DVec3;

pub(super) struct Reference {
    low: DVec3,
    high: DVec3,
    vertices: Buffer,
    indices: Buffer,
    pub mass: Buffer,
    pipelines: [OnceLock<RenderPipeline>; 2],
}

impl Renderer {
    /// Load the web application's scale reference once, on first use.
    pub fn set_scale_reference(
        &mut self,
        bounds: [[f64; 3]; 2],
        vertices: &[u8],
        indices: &[u8],
        mass: &[u8],
    ) {
        if self.reference.is_some() {
            return;
        }
        let upload = |contents: &[u8], usage| {
            self.device.create_buffer_init(&util::BufferInitDescriptor {
                label: Some("Scale reference"),
                contents,
                usage,
            })
        };
        self.reference = Some(Reference {
            low: bounds[0].into(),
            high: bounds[1].into(),
            vertices: upload(vertices, BufferUsages::VERTEX),
            indices: upload(indices, BufferUsages::INDEX),
            mass: upload(mass, BufferUsages::STORAGE),
            pipelines: Default::default(),
        })
    }
}

impl Reference {
    pub fn place(&self, m: &Model, data: &mut [f32]) -> (DVec3, DVec3) {
        let offset = DVec3::new(
            m.high.x + 6. - self.low.x,
            (m.low.y + m.high.y - self.low.y - self.high.y) * 0.5,
            m.low.z - self.low.z,
        );
        data[scene::BANANA..scene::BANANA + 3].copy_from_slice(&offset.as_vec3().to_array());
        (m.low.min(offset + self.low), m.high.max(offset + self.high))
    }
    pub fn pipeline(&self, renderer: &Renderer, moving: bool) -> &RenderPipeline {
        self.pipelines[usize::from(moving)].get_or_init(|| {
            print_pipeline(
                &renderer.device,
                &renderer.print,
                "banana",
                TextureFormat::Rgba16Float,
                if moving { 1 } else { 4 },
            )
        })
    }
    pub fn draw(&self, pass: &mut RenderPass<'_>, pipeline: &RenderPipeline, groups: &[BindGroup]) {
        pass.set_pipeline(pipeline);
        for (i, g) in groups.iter().enumerate() {
            pass.set_bind_group(i as u32, g, &[]);
        }
        pass.set_vertex_buffer(0, self.vertices.slice(..));
        pass.set_index_buffer(self.indices.slice(..), IndexFormat::Uint16);
        pass.draw_indexed(0..(self.indices.size() / 2) as u32, 0, 0..1);
    }
}
