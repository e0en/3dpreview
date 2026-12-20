const PI = 3.14159265;
struct OrbitCamera { right:vec4f, up:vec4f, eye:vec4f, pans:vec4f }
struct Material { tint:vec4f, finish:vec4f }
struct Medium { absorption:vec3f, blendTransmission:f32, scattering:vec3f, scatterPerMM:f32 }
struct Inclusions { tint:vec4f, distribution:vec4f }
struct Scene {
  right:vec4f, up:vec4f, eye:vec4f, center:vec4f, pan:vec4f,
  background:vec4f, size:vec4f, directions:array<vec4f,5>,
  inclusions:array<Inclusions,2>, materials:array<Material,32>,
  media:array<Medium,32>, stacks:array<vec4f,256>, beadProfile:vec2f, columnExtent:f32, columnStep:f32, banana:vec3f, transmitting:f32, light:vec4f, halfXY:vec2f, tile:vec4f, beltVfa:vec2f, normalDebug:f32,
  floorRays:array<vec4f,192>, gridCells:vec3f, singleMedium:f32
}

fn linear(c:vec3f)->vec3f {
  return select(pow((c+.055)/1.055,vec3f(2.4)),c/12.92,c<=vec3f(.04045));
}

// A zero grid keeps the centred cube used by native and transmitting scenes.
fn gridDimensions(sceneData:Scene)->vec3f {
  return select(vec3f(sceneData.size.w),sceneData.gridCells,sceneData.gridCells.x>0.);
}
fn gridOffset(sceneData:Scene)->vec3f {
  let halfExtent=vec3f(sceneData.halfXY,sceneData.size.z);
  return select(vec3f(0),(.5*sceneData.gridCells-2.)*sceneData.center.w-halfExtent,sceneData.gridCells.x>0.);
}
