const PI = 3.14159265;
struct Material { tint:vec4f, finish:vec4f }
struct Inclusions { tint:vec4f, distribution:vec4f }
struct Scene {
  right:vec4f, up:vec4f, eye:vec4f, center:vec4f, pan:vec4f,
  background:vec4f, size:vec4f, directions:array<vec4f,5>,
  inclusions:array<Inclusions,2>, materials:array<Material,32>, banana:vec4f, light:vec4f
}
