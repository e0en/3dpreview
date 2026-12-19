// Signed blur radius in pixels. Keep the first, unjittered depth for the
// entire refinement so subpixel coverage changes cannot move the focus.
@group(0) @binding(6) var<uniform> lens:vec4f;
@group(0) @binding(7) var radii:texture_2d<f32>;
@group(0) @binding(8) var<storage,read_write> closest:atomic<u32>;

// Each thread scans one column of a 64x64 tile. Clear depth (1) contributes zero.
@compute @workgroup_size(64) fn nearestFocus(@builtin(global_invocation_id) id:vec3u){
  let size=textureDimensions(orbitDepth);
  if(id.x>=size.x){return;}
  var depth=1.;
  for(var y=id.y*64u;y<min(size.y,(id.y+1u)*64u);y++){
    depth=min(depth,textureLoad(orbitDepth,vec2u(id.x,y),0));
  }
  if(depth<1.){atomicMax(&closest,bitcast<u32>(1.-depth));}
}

@fragment fn focusRadius(@builtin(position) pos:vec4f)->@location(0) f32 {
  let scale=f32(textureDimensions(orbitDepth).y)/s.size.y;
  let z=textureLoad(orbitDepth,vec2i(pos.xy*vec2f(1,scale)),0);
  let size=max(s.size.xy,s.tile.zw);
  let distance=(.5-z)*s.eye.w;
  // Negative mode holds reversed depth, zero a picked distance, positive a layer Z.
  let focus=select(lens.y*.2,lens.y-.5,lens.w<0. && lens.y>0.)*s.eye.w;
  var delta=distance-focus;
  if(lens.w>0. || z==1.){
    let uv=(pos.xy+s.tile.xy)/size;
    let p=(uv*2.-1.-s.pan.xy*vec2f(1,-1))*vec2f(s.right.w,s.up.w);
    let planeZ=s.right.z*p.x-s.up.z*p.y;
    if(lens.w>0.){
      // Timelapse uses a horizontal focal plane at the active extrusion height.
      let height=select(planeZ+distance*s.eye.z,-s.size.z,z==1.);
      delta=height+s.center.z-lens.y;
    }else{
      // The floor is shaded without writing depth. Intersect its plane.
      delta=-(s.size.z+planeZ)/max(.001,s.eye.z)-focus;
    }
  }
  let pixelsPerMM=.5*size.y/s.up.w;
  let radius=delta*lens.x*pixelsPerMM;
  // Stay inside the 64-pixel border shared by adjacent PNG tiles.
  let limit=min(60.,max(8.,.024*min(size.x,size.y)));
  return clamp(radius,-limit,limit);
}

fn gatherFocus(pos:vec2f)->vec4f {
  let center=textureLoad(hdr,vec2i(pos),0);
  let radius=textureLoad(radii,vec2i(pos),0).r;
  let extent=abs(radius);
  if(extent<.5){return center;}
  let size=vec2f(textureDimensions(hdr));
  // Keep the background footprint independent of nearby geometry.
  // Only a closer sample whose own blur reaches this pixel can cover it.
  var sum=vec4f(0);
  var weight=0.;
  // Distribute the spiral over a fixed 3x3 pattern in full-image coordinates.
  let cell=vec2u(pos+s.tile.xy)%3u;
  let phase=cell.x+3u*cell.y;
  let angle=f32(phase)*(2.*PI/9.);
  let offset=(f32((phase*5u+4u)%9u)+.5)/9.;
  var axis=vec2f(cos(angle),sin(angle));
  // Equal radial steps put more samples close to the centre. The area
  // represented by each tap grows with distance from the centre.
  for(var i=0;i<32;i++){
    let t=(f32(i)+offset)/32.;
    let d=min(61.,extent*1.32)*t;
    let q=clamp(pos+d*axis,vec2f(.5),size-.5)/size;
    let depths=textureGather(0,radii,historySampler,q);
    let other=max(max(depths.x,depths.y),max(depths.z,depths.w));
    let r=abs(other);
    let coverage=1.-smoothstep(.5*r,1.32*r+.25,d);
    // Compensate for the smaller disk area without amplifying single taps.
    let ratio=extent/max(1.,r);
    let area=clamp(ratio*ratio,1.,16.);
    let base=1.-smoothstep(.5*extent,1.32*extent+.25,d);
    let w=t*mix(coverage*area,base,smoothstep(0.,1.,radius-other));
    sum+=textureSampleLevel(hdr,historySampler,q,0.)*w;
    weight+=w;
    axis=mat2x2f(-.7373689,.6754903,-.6754903,-.7373689)*axis;
  }
  if(weight<.001){return center;}
  return mix(center,sum/weight,smoothstep(.5,1.5,extent));
}

override focusCutout:bool=false;
@fragment fn resolveFocus(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let c=gatherFocus(pos.xy);
  if(focusCutout){return toneCutout(c);}
  let rgb=max(c.rgb,vec3f(0));
  // Uncovered paper has zero coverage, or far-plane depth in orbit history.
  let paper=select(c.a==0.,c.a==1.,lens.z>0.);
  return vec4f(select(displayColor(rgb),srgb(rgb),paper),1.);
}

// Combine neighbouring spirals only where the disk hides pixel detail.
// A sharp foreground must not bleed into a blurred background.
@fragment fn combineFocus(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let p=vec2i(pos.xy);
  let center=textureLoad(hdr,p,0);
  let r=textureLoad(radii,p,0).r;
  if(abs(r)<1.5){return center;}
  var sum=vec4f(0);
  var weight=0.;
  for(var y=-1;y<=1;y++){
    for(var x=-1;x<=1;x++){
      let q=clamp(p+vec2i(x,y),vec2i(0),vec2i(textureDimensions(hdr))-1);
      let other=textureLoad(radii,q,0).r;
      let w=1.-smoothstep(1.,max(2.,.5*abs(r)),abs(other-r));
      sum+=w*textureLoad(hdr,q,0);
      weight+=w;
    }
  }
  return mix(center,sum/weight,smoothstep(1.5,4.,abs(r)));
}
