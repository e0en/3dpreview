// Rasterize road footprints in print XY. The density pass has already resolved
// its scratch buffer to textures, so the same memory can hold shallow columns.
const columnSize=12u;
const columnWidth=COLUMN_WIDTH;
@group(0) @binding(1) var<storage,read_write> deposited:array<atomic<u32>>;
@group(1) @binding(9) var<storage,read> columns:array<u32>;

struct Footprint {
  @builtin(position) clip:vec4f,
  @location(0) section:vec2f,
  @location(1) @interpolate(flat) slot:u32
}
fn columnXY(p:vec2f)->vec2f {
  return (p-s.center.xy)/s.columnExtent+.5;
}
@vertex fn footprint(@builtin(vertex_index) vertex:u32,@location(0) a:vec3f,@location(1) b:vec3f,
    @location(2) startDim:vec2f,@location(3) packed:f32,@location(4) direction:vec2f,@location(6) endDim:vec2f)->Footprint {
  var out:Footprint;
  if(((u32(packed)>>5u)&u32(s.pan.z))!=0u){out.clip=vec4f(2,2,2,1);return out;}
  let end=vertex%2u;
  let dim=mix(startDim,endDim,f32(end));
  let p=mix(a,b,f32(end));
  let axis=vec2f(-sin(direction[end]),cos(direction[end]));
  let xy=columnXY(p.xy+axis*dim.x*select(-.5,.5,vertex<2u));
  out.clip=vec4f((xy*2.-1.)*vec2f(1,-1),0,1);
  out.section=vec2f(p.z,dim.y);
  out.slot=u32(packed)%32u;
  return out;
}
fn columnBase(xy:vec2u)->u32 {
  return (xy.y*columnWidth+xy.x)*columnSize;
}
fn layerDepth(z:f32)->u32 {
  return u32(clamp(round((z-s.center.z+s.size.z)/s.columnStep),0.,262142.))+1u;
}
@fragment fn storeLayer(f:Footprint)->@location(0) f32 {
  let base=columnBase(vec2u(f.clip.xy));
  // 18-bit Z, 9-bit layer height (2 µm), 5-bit slot.
  let height=u32(clamp(round(f.section.y*500.),1.,511.));
  var entry=(layerDepth(f.section.x)<<14u)|(height<<5u)|f.slot;
  // Each invocation carries the displaced record down. Overlaps at the
  // same Z occupy a single entry, independent of primitive scheduling.
  if(entry>atomicLoad(&deposited[base+columnSize-1u])){
    for(var i=0u;i<columnSize;i++){
      let old=atomicMax(&deposited[base+i],entry);
      if(old==0u || (old>>14u)==(entry>>14u)){break;}
      entry=min(entry,old);
    }
  }
  return 0.;
}

// Desktop lighting.glsl slabTransmission and layer_transport.glsl appendSlab,
// evaluated from the backing towards the observer. The denominator accounts
// for repeated diffuse returns between the two surfaces.
struct Slab { reflection:vec3f, transmission:vec3f }
fn slab(m:Medium,mm:f32)->Slab {
  let k=m.absorption;
  let scatter=m.scattering;
  let total=k+scatter;
  let b=sqrt(k*(k+2.*scatter));
  let e=exp(-b*mm);
  let lost=1.-e*e;
  let den=max(b*(1.+e*e)+total*lost,vec3f(1e-12));
  let conservative=b*mm<vec3f(.0001);
  let t=select(2.*b*e/den,1./(1.+total*mm),conservative);
  let r=select(scatter*lost/den,scatter*mm/(1.+total*mm),conservative);
  return Slab(r,t);
}

fn overBacking(m:Medium,mm:f32,back:vec3f)->vec3f {
  let layer=slab(m,mm);
  let r=layer.reflection;
  let t=layer.transmission;
  return r+t*t*back/max(1.-r*back,vec3f(1e-6));
}

fn roadChord(side:f32)->f32 {
  return sqrt(max(0.,1.-side*side));
}

fn roofColor(world:vec2f,z:f32,h:f32,side:f32,slot:u32,base:vec4f)->vec4f {
  let uv=columnXY(world);
  if(any(uv<vec2f(0)) || any(uv>=vec2f(1))){return base;}
  let index=columnBase(vec2u(uv*f32(columnWidth)));
  var bottom=f32(layerDepth(z))*s.columnStep-h;
  if(s.media[slot].blendTransmission==0.){return base;}
  var tools:array<u32,columnSize+1u>;
  var depths:array<f32,columnSize+1u>;
  tools[0]=slot;
  depths[0]=h*roadChord(side);
  var last=0u;
  var opacityLimit=base.a;
  for(var i=0u;i<columnSize;i++){
    let record=columns[index+i];
    if(record==0u){break;}
    let top=f32(record>>14u)*s.columnStep;
    if(top>bottom+s.columnStep){continue;}
    if(bottom-top>.1){break;}
    let tool=record&31u;
    let mm=f32((record>>5u)&511u)*.002;
    bottom=top-mm;
    if(tool!=tools[last]){
      last++;
      tools[last]=tool;
    }
    // Buried roads are sampled on a coarser grid than the visible bead.
    // Use the mean vertical chord (ellipse area / width) to avoid aliasing.
    depths[last]+=mm*(PI*.25);
    opacityLimit=min(opacityLimit,s.materials[tool].finish.x);
    if(s.media[tool].blendTransmission==0.){break;}
  }
  if(last==0u){return base;}
  // Treat the deepest sampled run as bulk material. Reuse the live physical
  // palette so editing a tool does not invalidate the footprint cache.
  var color=linear(s.materials[tools[last]].tint.rgb);
  let stretch=inverseSqrt(1.-(1.-s.eye.z*s.eye.z)/(1.5*1.5));
  for(var i=last;i>0u;i--){
    color=overBacking(s.media[tools[i-1u]],depths[i-1u]*stretch,color);
  }
  return vec4f(color,opacityLimit);
}

// Desktop rounds each neighbor offset in output pixels. Convert that
// integer distance to surface rows only after rounding.
fn wallOffset(step:f32,pitch:f32,scale:f32,phase:f32,calibrated:bool)->i32 {
  if(calibrated){return i32(scale*round(step*max(1.,pitch/scale)));}
  return i32(round(step*max(1.,pitch)+phase*max(0.,pitch-1.)));
}

// Desktop mixedWall checks for a return to the exposed tool or its
// first different neighbor. A third tool on both sides is not enough.
fn wallTransition(seen:ptr<function,u32>,slot:u32,calibrated:bool)->bool {
  let bit=1u<<slot;
  let repeated=(*seen & bit)!=0u;
  if(!calibrated || countOneBits(*seen)==1u){*seen|=bit;}
  return repeated;
}

// Repeated stripes form a diffuse backing. Combine their absorption and
// scattering before computing reflectance, then traverse the exposed road.
fn wallColor(slot:u32,dim:vec2f,tint:vec3f,k:vec3f,scatter:vec3f,resolved:f32)->vec3f {
  let front=s.media[slot];
  // Desktop mixedWall only runs on transmitting roads. Opaque roads
  // still contribute their absorption to adjacent translucent layers.
  if(front.blendTransmission==0. && (u32(s.materials[slot].finish.w)&8u)!=0u){return tint;}
  let den=k+scatter+sqrt(k*(k+2.*scatter));
  let backing=select(tint,scatter/max(den,vec3f(1e-6)),den>vec3f(1e-6));
  if(resolved==0.){return backing;}
  let mm=min(1.5*dim.y,dim.x*PI*.25);
  let exposed=overBacking(front,mm,backing);
  return mix(backing,select(tint,exposed,front.blendTransmission>0.),resolved);
}

// A single boundary retains the exposed material's slab reflection.
// Only a repeated stack replaces it, reserving the transmitted flux.
fn wallLight(mixed:bool,medium:Medium,mm:f32,pigment:vec3f,diffuse:vec3f,background:vec3f)->vec3f {
  let layer=slab(medium,mm);
  let flux=layer.transmission;
  let direct=exp(-medium.scatterPerMM*mm);
  let forward=exp(-.28*medium.scatterPerMM*mm);
  let transmittedLight=mix(diffuse,background,mix(forward,1.,direct));
  return diffuse*select(layer.reflection,min(pigment,1.-flux),mixed)+transmittedLight*flux;
}

const plasticIOR=1.55;
// The fourth component is one when the ray switches media.
fn crossPlastic(ray:vec3f,face:vec3f,exiting:bool)->vec4f {
  let next=refract(ray,face,select(1./plasticIOR,plasticIOR,exiting));
  if(dot(next,next)==0.){return vec4f(reflect(ray,face),0.);}
  return vec4f(normalize(next),1.);
}

// Both thicknesses include the entry tail. Only the path past the
// surface contributes to the angular spread of the scattered beam.
fn volumeLight(medium:Medium,mm:f32,wideMM:f32,travel:f32,diffuse:vec3f,background:vec3f)->vec3f {
  let narrow=slab(medium,mm);
  let wide=slab(medium,wideMM);
  let direct=exp(-medium.scatterPerMM*mm);
  let forward=exp(-.28*medium.scatterPerMM*travel);
  let scattered=diffuse*wide.reflection+mix(diffuse,background,forward)*wide.transmission;
  return mix(scattered,diffuse*narrow.reflection+background*narrow.transmission,direct);
}
