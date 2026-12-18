@group(0) @binding(0) var earlier: texture_2d<f32>;
@group(0) @binding(1) var current: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> refine: atomic<u32>;
var<workgroup> changed: atomic<u32>;
var<workgroup> strong: atomic<u32>;

// Count changes in display RGB within each 32 px tile. A large background
// must not hide a patch of fine layers, and isolated outliers can settle.
@compute @workgroup_size(8, 8)
fn compare(@builtin(workgroup_id) tile: vec3u,
           @builtin(local_invocation_id) thread: vec3u) {
  var moderate = 0u;
  var high = 0u;
  for (var y = 0u; y < 32u; y += 8u) {
    for (var x = 0u; x < 32u; x += 8u) {
      let p = tile.xy * 32u + thread.xy + vec2u(x, y);
      if (all(p < textureDimensions(current))) {
        let d = abs(textureLoad(current, p, 0).rgb - textureLoad(earlier, p, 0).rgb);
        let delta = max(d.r, max(d.g, d.b)) * 255.;
        moderate += select(0u, 1u, delta > 4.5);
        high += select(0u, 1u, delta > 8.5);
      }
    }
  }
  atomicAdd(&changed, moderate);
  atomicAdd(&strong, high);
  workgroupBarrier();
  if (all(thread.xy == vec2u(0)) &&
      (atomicLoad(&changed) >= 224u || atomicLoad(&strong) >= 52u)) {
    atomicStore(&refine, 1u);
  }
}
