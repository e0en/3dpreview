// Accumulate deposited volume in fixed point. The path and scene inputs
// use the same layout as the instanced WebGPU vertex buffers.
// Separate reductions avoid the compare-exchange loop in Safari's Metal shader.
// Slot zero needs only mass. Multi-tool and fruit scenes append a second
// plane with the strongest contribution at each voxel.
@group(0) @binding(0) var<storage,read_write> mass:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> segments:array<f32>;
@group(0) @binding(2) var<uniform> scene:Scene;

@compute @workgroup_size(64)
fn deposit(@builtin(global_invocation_id) id:vec3u) {
  let j=id.x*PATH_STRIDE;
  if(j>=arrayLength(&segments)){return;}
  let flags=segments[j+8];
  if(flags>=0. && ((u32(flags)>>5u)&u32(scene.pan.z))!=0u){return;}
  let a=vec3f(segments[j],segments[j+1],segments[j+2]);
  let b=vec3f(segments[j+3],segments[j+4],segments[j+5]);
  let width=.5*(segments[j+6]+segments[j+13]);
  let height=.5*(segments[j+7]+segments[j+14]);
  let size=vec3i(gridDimensions(scene));
  let pitch=scene.center.w;
  // Follow both endpoint centers and use the deposited dimensions at the end
  // of each move, as in desktop volume.rs. Fruit keeps its centered profile.
  let startHeight=select(segments[j+7],height,flags<0.);
  let endHeight=select(segments[j+14],height,flags<0.);
  let delta=(b-a+vec3f(0,0,.5*(startHeight-endHeight)))/pitch;
  let offset=select(vec3f(0,0,-.5*startHeight),scene.banana.xyz,flags<0.);
  let start=(a+offset-scene.center.xyz-gridOffset(scene))/pitch+vec3f(size)*.5-.5;
  let steps=u32(clamp(ceil(length(delta)/.6),1.,512.));
  let area=.25*PI*select(segments[j+13],width,flags<0.)*endHeight/(pitch*pitch);
  let volume=min(16384.,area*length(delta)*16384./f32(steps));
  for(var i=0u;i<steps;i++){
    let p=start+delta*((f32(i)+.5)/f32(steps));
    if(flags<0.){
      let axis=normalize(vec2f(delta.y,-delta.x));
      let radius=width*.5/pitch;
      let bound=i32(ceil(radius));
      for(var u=-bound;u<=bound;u++){
        for(var v=-bound;v<=bound;v++){
          if(length(vec2f(f32(u),f32(v)*width/height))<=radius){
            addMass(vec3i(round(p+vec3f(axis*f32(u),f32(v)))),size,16384u,32u);
          }
        }
      }
      continue;
    }
    let cell=vec3i(floor(p));
    let f=fract(p);
    for(var corner=0u;corner<8u;corner++){
      let offset=vec3u(corner&1u,(corner>>1u)&1u,corner>>2u);
      let weight=select(1.-f,f,offset==vec3u(1));
      addMass(cell+vec3i(offset),size,u32(round(weight.x*weight.y*weight.z*volume)),u32(flags)%32u);
    }
  }
}
fn addMass(cell:vec3i,size:vec3i,amount:u32,slot:u32){
  if(amount==0u||any(cell<vec3i(0))||any(cell>=vec3i(size))){return;}
  let i=cell.x+size.x*(cell.y+size.y*cell.z);
  if(atomicLoad(&mass[i])<16384u){
    atomicAdd(&mass[i],amount);
  }
  let count=u32(size.x*size.y*size.z);
  if(arrayLength(&mass)==count){return;}
  // Even a saturated voxel may receive a stronger material for reflections.
  let tag=(min(2047u,amount>>3u)<<6u)|slot;
  atomicMax(&mass[count+u32(i)],tag);
}

@group(0) @binding(3) var outputVolume:texture_storage_3d<rgba8unorm,write>;
@group(0) @binding(4) var previous:texture_3d<f32>;
@group(0) @binding(5) var filtering:sampler;
// A 4³ workgroup shares a one-cell border for the 3³ smoothing filter.
var<workgroup> tile:array<f32,216>;
@compute @workgroup_size(4,4,4)
fn fill(@builtin(global_invocation_id) id:vec3u,
        @builtin(local_invocation_id) local:vec3u,
        @builtin(local_invocation_index) index:u32) {
  let size=textureDimensions(outputVolume);
  for(var i=index;i<216u;i+=64u){
    let c=id-local+vec3u(i%6u,(i/6u)%6u,i/36u)-1u;
    var value=0.;
    if(all(c<size)){
      value=min(1.,f32(atomicLoad(&mass[c.x+size.x*(c.y+size.y*c.z)]))/16384.);
    }
    tile[i]=value;
  }
  workgroupBarrier();
  if(any(id>=size)){return;}
  let first=local.x+6u*local.y+36u*local.z;
  let center=first+1u+6u+36u;
  var sum=0.;
  for(var k=0u;k<3u;k++){
    for(var j=0u;j<3u;j++){
      let row=first+36u*k+6u*j;
      let weight=select(1.,4.,k==1u)*select(1.,4.,j==1u);
      sum+=weight*(tile[row]+4.*tile[row+1u]+tile[row+2u]);
    }
  }
  let count=size.x*size.y*size.z;
  var slot=0u;
  if(arrayLength(&mass)>count){
    slot=atomicLoad(&mass[count+id.x+size.x*(id.y+size.y*id.z)])&63u;
  }
  textureStore(outputVolume,id,vec4f(tile[center],sum/216.,f32(slot)/255.,select(0.,1.,slot==32u)));
}
@compute @workgroup_size(4,4,4)
fn reduce(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(outputVolume);
  if(any(id>=size)){return;}
  let uv=(vec3f(id)+.5)/vec3f(size);
  textureStore(outputVolume,id,textureSampleLevel(previous,filtering,uv,0.));
}

// Resolve slot IDs before filtering. Empty cells contribute no dye, and
// opaque material contributes mass without transmitting light.
@compute @workgroup_size(4,4,4)
fn transmission(@builtin(global_invocation_id) id:vec3u) {
  if(any(id>=textureDimensions(outputVolume))){return;}
  var sum=vec4f(0);
  for(var i=0u;i<8u;i++){
    let offset=vec3u(i&1u,(i>>1u)&1u,i>>2u);
    let cell=textureLoad(previous,2u*id+offset,0);
    if(cell.r==0.){continue;}
    let slot=u32(round(cell.b*255.));
    sum.a+=cell.r;
    if(slot<32u){
      let m=scene.materials[slot];
      let pigment=linear(m.tint.rgb);
      let peak=max(.0001,max(pigment.r,max(pigment.g,pigment.b)));
      sum+=vec4f(cell.r*m.finish.x*pigment/peak,0.);
    }
  }
  textureStore(outputVolume,id,sum/8.);
}
