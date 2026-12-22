@group(0) @binding(0) var<uniform> s:Scene;
@group(1) @binding(0) var irradiance:texture_2d_array<f32>;
@group(1) @binding(1) var environment:texture_2d<f32>;
@group(1) @binding(2) var panoramaSampler:sampler;
@group(1) @binding(3) var density:texture_3d<f32>;
@group(1) @binding(4) var volumeSampler:sampler;
@group(1) @binding(6) var oak:texture_2d<f32>;
@group(1) @binding(5) var surface:texture_depth_2d;

@group(2) @binding(0) var shadowMap:texture_2d<f32>;
@group(2) @binding(1) var mirrorMap:texture_2d<f32>;

@group(1) @binding(8) var dye:texture_3d<f32>;
@group(1) @binding(7) var normals:texture_2d<f32>;
@fragment fn surfaceNormal(f:Varying)->@location(0) vec4f {
  return vec4f(.5+.5*beadNormal(f),f32(f.slot+1u)/255.);
}
fn prepassScale()->f32 {return f32(textureDimensions(surface).y)/s.size.y;}
fn prepass(p:vec2i)->vec2i {
  return vec2i(p.x,i32((f32(p.y)+.5)*prepassScale()));
}
fn normalAt(p:vec2i)->vec3f {return textureLoad(normals,prepass(p),0).xyz*2.-1.;}

struct Varying {
  // Depth and shading pipelines must produce identical MSAA sample positions.
  @invariant @builtin(position) clip:vec4f,
  @location(0) @interpolate(perspective,centroid) world:vec3f,
  @location(1) @interpolate(perspective,centroid) normal:vec3f,
  @location(2) @interpolate(flat) slot:u32,
  @location(3) @interpolate(perspective,centroid) dim:vec2f,
  @location(4) @interpolate(perspective,centroid) road:vec3f,
  @location(5) @interpolate(flat) run:u32,
  @location(6) @interpolate(perspective,centroid) perimeter:f32,
  @location(7) @interpolate(perspective,centroid) straight:vec3f,
  @location(8) @interpolate(perspective,centroid) ends:vec2f,
  @location(9) @interpolate(flat) stack:u32,
  @location(10) @interpolate(perspective,centroid) section:vec2f
}
fn project(p:vec3f)->vec4f {
  let q=p-s.center.xyz;
  var clip=vec2f(dot(q,s.right.xyz)/s.right.w+s.pan.x,dot(q,s.up.xyz)/s.up.w+s.pan.y);
  if(s.tile.z>0.){
    let axis=vec2f(1,-1);
    clip=((clip*axis+1.)*s.tile.zw-2.*s.tile.xy-s.size.xy)/s.size.xy*axis;
  }
  return vec4f(clip,.5-dot(q,s.eye.xyz)/s.eye.w,1);
}
// MSAA tiles keep the normal and depth prepasses in full-frame coordinates.
// Negative extents distinguish these from PNG tiles with a local prepass.
fn vertexProject(p:vec3f)->vec4f {
  let projected=project(p);
  if(s.tile.z>=0.){return projected;}
  let axis=vec2f(1,-1);
  let clip=((projected.xy*axis+1.)*s.size.xy-2.*s.tile.xy)/(-s.tile.zw)-1.;
  return vec4f(clip*axis,projected.zw);
}
@vertex fn path(@builtin(vertex_index) index:u32,@location(0) a:vec3f,@location(1) b:vec3f,
    @location(2) startDim:vec2f,@location(3) packed:f32,@location(4) direction:vec2f,@location(5) strand:vec2f,@location(6) endDim:vec2f)->Varying {
  return pathVertex(index,a,b,startDim,packed,direction,strand,endDim);
}

// The section pipeline alone binds this side table. Each endpoint uses
// the compact profile or a payload described in native/src/sections.rs.
@group(0) @binding(3) var<storage,read> sections:array<u32>;
@vertex fn sectionPath(@builtin(instance_index) instance:u32,@builtin(vertex_index) index:u32,@location(0) a:vec3f,@location(1) b:vec3f,
    @location(2) startDim:vec2f,@location(3) packed:f32,@location(4) direction:vec2f,@location(5) strand:vec2f,@location(6) endDim:vec2f)->Varying {
  let end=index%2u;
  let refWord=sections[2u*instance+end];
  var o=pathVertex(index,a,b,startDim,packed,direction,strand,endDim);
  if(refWord!=0u && ((u32(packed)>>5u) & u32(s.pan.z))==0u){
    let base=refWord>>2u;
    let kind=refWord&3u;
    let corner=(index/2u)%8u;
    if(kind==3u){
      let j=base+24u+3u*corner;
      o.world=bitcast<vec3f>(vec3u(sections[j],sections[j+1u],sections[j+2u]));
    } else if(kind==2u){
      let j=base+24u+2u*min(corner,7u-corner);
      let xy=bitcast<vec2f>(vec2u(sections[j],sections[j+1u]));
      o.world=vec3f(xy,bitcast<f32>(sections[base+32u+corner]));
    }
    o.clip=vertexProject(o.world);
    if(kind!=0u){
      let j=base+3u*corner;
      let n=bitcast<vec3f>(vec3u(sections[j],sections[j+1u],sections[j+2u]));
      if(dot(n,n)>0.){o.normal=normalize(n);}
    }
    o.straight=o.normal;
  }
  return o;
}

fn pathVertex(index:u32,a:vec3f,b:vec3f,startDim:vec2f,packed:f32,direction:vec2f,strand:vec2f,endDim:vec2f)->Varying {
  var o:Varying;
  if(((u32(packed)>>5u) & u32(s.pan.z))!=0u){o.clip=vec4f(2,2,2,1);return o;}
  let end=index%2u;
  let dim=mix(startDim,endDim,f32(end));
  let angle=direction[end];
  let axis=vec2f(cos(angle),sin(angle));
  // Match the desktop flank and contact points at zero fusion.
  let corner=(index/2u)%8u;
  let flank=corner%4u==0u || corner%4u==3u;
  let signXY=vec2f(select(-1.,1.,corner<2u || corner>5u),select(-1.,1.,corner<4u));
  let rise=.53;
  let contactWidth=clamp(1.-dim.y/max(dim.x,1e-8),.15,.92);
  let cut=2.*(1.-.75013925)*(1.-contactWidth)/(1.-rise);
  let section=signXY*select(vec2f(1.-cut,1.),vec2f(1.,rise),flank);
  let side=vec2f(-axis.y,axis.x);
  let offset=.5*(section-vec2f(0.,1.));
  let p=mix(a,b,f32(end))+vec3f(side*offset.x*dim.x,dim.y*offset.y);
  o.clip=vertexProject(p);
  o.world=p;
  let delta=(endDim-startDim)*offset+vec2f(0.,b.z-a.z);
  // Chords through the two neighbours give the same normals as the sweep.
  let normal=normalize(signXY*dim.yx*select(vec2f(1.-rise,2.-cut),vec2f(1.+rise,cut),flank));
  let slope=dot(normal,delta)/max(.001,length(b.xy-a.xy));
  o.normal=normalize(vec3f(side*normal.x-axis*slope,normal.y));
  let segment=normalize(b.xy-a.xy);
  let perpendicular=vec2f(-segment.y,segment.x);
  o.straight=normalize(vec3f(perpendicular*normal.x-segment*slope,normal.y));
  o.ends=vec2f(f32(end),1.-f32(end))*length(b.xy-a.xy);
  // Measure arc length from the middle of the positive flank.
  let vertical=rise*dim.y;
  let horizontal=(1.-cut)*dim.x;
  let bevel=length(vec2f(cut,1.-rise)*dim)*.5;
  let quadrant=.5*(vertical+horizontal)+bevel;
  o.perimeter=4.*quadrant;
  let distance=.5*vertical+select(bevel,0.,flank);
  let arc=.5*PI*distance/max(quadrant,1e-8);
  o.road=vec3f(strand.x+length(b-a)*f32(end),signXY*vec2f(cos(arc),sin(arc)));
  // Keep the exterior sign bit even for run zero.
  o.run=bitcast<u32>(strand.y);
  o.slot=u32(packed)%32u;
  o.stack=u32(packed)>>9u;
  o.dim=dim;
  o.section=vec2f(mix(a.z,b.z,f32(end)),section.x);
  return o;
}

fn pixelMM()->f32 { return 2.*s.up.w/max(s.size.y,s.tile.w); }
fn panorama(d:vec3f)->vec2f {
  return vec2f(atan2(d.y,d.x+1e-8)/(2.*PI)+.5,.5-asin(clamp(d.z,-1.,1.))/PI);
}
// Khronos PBR Neutral.
fn displayColor(input:vec3f)->vec3f {
  let darkest=min(input.r,min(input.g,input.b));
  var rgb=input-select(.04,darkest-6.25*darkest*darkest,darkest<.08);
  let peak=max(rgb.r,max(rgb.g,rgb.b));
  if(peak>.76){
    let compressed=1.-.24*.24/(peak-.52);
    rgb=mix(rgb*(compressed/peak),vec3f(compressed),1.-1./(1.+.15*(peak-compressed)));
  }
  rgb=clamp(rgb,vec3f(0),vec3f(1));
  return srgb(rgb);
}
fn srgb(rgb:vec3f)->vec3f {
  return select(1.055*pow(rgb,vec3f(1./2.4))-.055,12.92*rgb,rgb<vec3f(.0031308));
}

fn volumeInterval(origin:vec3f,dir:vec3f,size:vec3f)->vec2f {
  let safeDir=select(vec3f(.000001),dir,abs(dir)>vec3f(.000001));
  let a=(-.5*size-origin)/safeDir;
  let b=(.5*size-origin)/safeDir;
  let lo=min(a,b);
  let hi=max(a,b);
  return vec2f(max(0.,max(lo.x,max(lo.y,lo.z))),min(hi.x,min(hi.y,hi.z)));
}

// The cone footprint selects the density mip. Distances are in millimetres.
fn conePath(p:vec3f,dir:vec3f,aperture:f32)->vec2f {
  let pitch=s.center.w;
  let size=pitch*gridDimensions(s);
  let origin=p-s.center.xyz-gridOffset(s);
  let bounds=volumeInterval(origin,dir,size);
  var start=bounds.x;
  let stop=bounds.y;
  var stepLength=max(.85*pitch,start*aperture*.45);
  // Transform the ray once, then evaluate each midpoint in texture space.
  let uvOrigin=origin/size+.5;
  let uvDirection=dir/size;
  var openArea=1.;
  var mass=0.;
  // Group three density reads so the GPU can overlap them. Past the
  // exit, zero-length steps must leave both visibility and mass intact.
  for(var i=0;i<21&&start<stop;i+=3){
    for(var j=0;j<3;j++){
      let interval=max(0.,min(stepLength,stop-start));
      let t=start+interval*.5;
      var lod=clamp(log2(max(1.,t*aperture/pitch)),0.,4.);
      // Blend adjacent density levels only across the middle half of
      // each transition, keeping both visibility and path mass continuous.
      lod=floor(lod)+clamp(fract(lod)*2.-.5,0.,1.);
      let uv=uvOrigin+uvDirection*t;
      let fill=textureSampleLevel(density,volumeSampler,uv,lod).r;
      openArea*=select(1.,1.-fill,interval>0.);
      mass+=fill*interval;
      // Advance independently of the clipped interval. After the exit,
      // subsequent reads in this group have zero length and no weight.
      start+=stepLength;
      stepLength*=1.23;
    }
  }
  return vec2f(openArea,mass);
}
// A closed cone can still transmit light through the remaining material.
fn coneVisibility(p:vec3f,dir:vec3f,aperture:f32,slot:u32,transmitting:bool)->vec3f {
  let path=conePath(p,dir,aperture);
  let covered=1.-path.x;
  if(!transmitting || covered<=0.){return vec3f(path.x);}
  return path.x+covered*slab(s.media[slot],path.y/covered).transmission;
}
fn sky(r:vec3f,width:f32)->vec3f {
  return textureSampleLevel(environment,panoramaSampler,panorama(r),width*6.).rgb;
}
fn reflectedRay(origin:vec3f,normal:vec3f,width:f32,slot:u32)->vec3f {
  let ray=reflect(-s.eye.xyz,normal);
  var light=sky(ray,width);
  if(ray.z<-.002){
    let height=max(0.,origin.z-s.center.z+s.size.z)/(s.eye.w*.2);
    let weight=smoothstep(-.173648,0.,s.eye.z)*(1.-width)*(1.-smoothstep(.7,2.5,height/(-ray.z)));
    var ground=linear(s.background.rgb);
    if(s.background.w==1. && (s.transmitting==0. || s.singleMedium>0.)){
      let q=origin-s.center.xyz;
      let distance=max(0.,q.z+s.size.z)/(-ray.z);
      let hit=q+ray*distance;
      let floorRGB=vec3f(s.directions[0].w,s.directions[1].w,s.directions[2].w);
      ground*=floorRGB*filteredGroundLight(hit,width*width*distance);
    }
    light=mix(light,ground,weight);
  }
  let transmitting=useTransmission && s.materials[slot].finish.x>0.;
  return light*coneVisibility(origin,ray,width*width,slot,transmitting);
}
// For the broad silk lobe, merge slopes 1.56 and 2.08 on each side.
// Store the Gaussian-weighted mean slope and the sum of the weights.
const silkSlopes=array(
  vec2f(0.,1.),vec2f(.52,.8735412),vec2f(1.04,.5822822),vec2f(1.7053969,.4111331));
fn surfaceReflection(origin:vec3f,n:vec3f,axis:vec3f,width:f32,sigma:f32,slot:u32,silk:bool)->vec3f {
  if(sigma<=.001){return reflectedRay(origin,n,width,slot);}
  var result=vec3f(0);
  var sum=0.;
  // Resolve occlusion separately for each slope before averaging radiance.
  // Choose the sample count at the fully unresolved width so resolving
  // individual layers does not increase the cost of an ordinary reflection.
  let m=s.materials[min(slot,31u)];
  let fine=m.tint.w*m.tint.w+.020<.25*.25 || (useSilk && m.finish.y>0.);
  let taps=select(select(4,8,width<.25 && fine),3,silk);
  for(var i=-taps;i<=taps;i++){
    var x:f32;
    var weight:f32;
    if(silk){
      let sample=silkSlopes[abs(i)];
      x=sign(f32(i))*sample.x;
      weight=sample.y;
    }else{
      x=2.08*f32(i)/f32(taps);
      weight=exp(-.5*x*x);
    }
    let flank=n*cos(x*sigma)+axis*sin(x*sigma);
    let w=weight*max(0.,dot(flank,s.eye.xyz));
    if(w<=0.){continue;}
    result+=w*reflectedRay(origin,flank,width,slot);
    sum+=w;
  }
  return result/max(sum,1e-6);
}
fn densityAt(uv:vec3f)->f32 {
  return textureSampleLevel(density,volumeSampler,uv,0.).g;
}
fn outward(uv:vec3f)->vec3f {
  let d=.5/gridDimensions(s);
  return vec3f(densityAt(uv-vec3f(d.x,0,0))-densityAt(uv+vec3f(d.x,0,0)),
               densityAt(uv-vec3f(0,d.y,0))-densityAt(uv+vec3f(0,d.y,0)),
               densityAt(uv-vec3f(0,0,d.z))-densityAt(uv+vec3f(0,0,d.z)));
}
// Project the volume along the camera direction. The mip footprint spans
// two cells, so thin strands contribute even between successive samples.
fn thickness(start:vec3f)->f32 {
  let step=2.*s.eye.xyz/s.size.w;
  var q=start/(s.center.w*s.size.w)+.5-.5*step;
  var total=0.;
  // Only the deposited volume can attenuate the beam. Pad the XY bounds
  // for the splat and trilinear sampling at mip 1.
  let halfSize=.5*s.center.w*s.size.w;
  let bounds=min(vec3f(halfSize),vec3f(s.halfXY+5.*s.center.w,halfSize));
  let exit=(bounds+sign(s.eye.xyz)*start)/max(abs(s.eye.xyz),vec3f(1e-8));
  let stop=min(exit.x,min(exit.y,exit.z));
  let count=i32(floor(.5*stop/s.center.w+.5));
  for(var i=0;i<count;i++){
    total+=textureSampleLevel(density,volumeSampler,q,1.).r;
    q-=step;
  }
  return total*2.*s.center.w;
}
// Variance of the tangential optical momentum across the strand profile.
fn entryVariance(aspect:f32,cosine:f32,across:f32)->f32 {
  var moments=vec2f(0);
  const samples=8;
  for(var i=0;i<samples;i++){
    let h=(f32(i)+.5)*2./f32(samples)-1.;
    let face=normalize(vec2f(sqrt(1.-h*h),aspect*h));
    let c=dot(vec2f(cosine,across),face);
    let tangent=(c-sqrt(plasticIOR*plasticIOR-1.+c*c))*face.y;
    moments+=vec2f(tangent,tangent*tangent);
  }
  moments/=f32(samples);
  return max(0.,moments.y-moments.x*moments.x);
}

// Positions, path lengths and the cone diameter are in millimetres.
fn tracePlastic(f:Varying,frame:SurfaceFrame,normal:vec3f,diffuse:vec3f,rough:f32)->vec3f {
  let medium=s.media[f.slot];
  let pitch=s.center.w;
  let size=pitch*gridDimensions(s);
  let origin=f.world-s.center.xyz-gridOffset(s);
  let floorZ=-s.size.z-gridOffset(s).z;
  let floorInfluence=smoothstep(-.173648,0.,s.eye.z);
  var point=origin;
  var ray=normalize(refract(-s.eye.xyz,normal,1./plasticIOR));
  var inside=true;
  var peak=0.;
  var previous=0.;
  var spread=0.;
  var travel=0.;
  // The density splat straddles the rasterized entry surface.
  var tail=0.;
  for(var i=0;i<3;i++){
    let p=origin+s.eye.xyz*((f32(i)+.5)*pitch);
    tail+=pitch*textureSampleLevel(density,volumeSampler,p/size+.5,0.).r;
  }
  var beam=tail;
  // Resolve the entry wall at the desktop step size before crossing the interior.
  // 15 * 0.8 + 138 * 2 preserves the 288-cell reach.
  for(var i=0;i<153;i++){
    let step=select(2.,.8,i<15)*pitch;
    let uv=point/size+.5;
    if(any(uv<vec3f(0)) || any(uv>vec3f(1)) || (floorInfluence>0. && point.z<floorZ)){break;}
    let pair=textureSampleLevel(density,volumeSampler,uv,0.).rg;
    let m=pair.g;
    // Read the cone alongside the centre. At LOD zero its weight is zero.
    let lod=log2(max(1.,spread/pitch));
    // Sample one density mip but keep the continuous centre-ray weight.
    let fill=mix(m,textureSampleLevel(density,volumeSampler,uv,round(lod)).r,min(1.,lod));
    spread+=step*.24*(1.-exp(-medium.scatterPerMM*(travel+.5*step*fill)));
    travel+=step*fill;
    // Thin walls can peak below half occupancy. Detect their trailing edge
    // relative to the local peak, keeping the same medium on total reflection.
    peak=max(peak,m);
    let exiting=inside;
    let hit=select(m>previous && m>1./255.,m<previous && m<=.5*peak,exiting);
    if(hit){
      let gradient=outward(uv)*select(1.,-1.,exiting);
      if(dot(gradient,gradient)>1e-10 && dot(ray,gradient)<0.){
        let boundary=crossPlastic(ray,normalize(gradient),exiting);
        ray=boundary.xyz;
        if(boundary.w>0.){
          inside=!exiting;
          peak=m;
        }
      }
    }
    beam+=step*pair.r;
    point+=step*ray;
    previous=m;
  }
  let background=exitLight(frame,f.dim,rough,ray,origin,point,floorZ,floorInfluence);
  return volumeLight(medium,beam,travel+tail,travel,diffuse,background);
}

// Split the unresolved strand slopes at the horizon. Project the lower
// interval onto the table from the last refracted segment.
fn exitLight(frame:SurfaceFrame,dimensions:vec2f,rough:f32,ray:vec3f,origin:vec3f,
             point:vec3f,floorZ:f32,floorInfluence:f32)->vec3f {
  let alpha=max(.025,rough*rough);
  let shell=frame.shell;
  let cosine=clamp(dot(s.eye.xyz,shell),0.,1.);
  let across=abs(dot(s.eye.xyz,frame.slope));
  let dim=select(dimensions,s.beadProfile,s.beadProfile.y>0.);
  let aspect=dim.x/dim.y;
  let variance=mix(entryVariance(aspect,cosine,across),entryVariance(1./aspect,cosine,across),frame.top);
  let sigma=sqrt(max(0.,1.-frame.transmittedDetail*frame.transmittedDetail)*variance);
  var fan=sqrt(3.)*sigma*(frame.slope-ray*dot(frame.slope,ray));
  if(fan.z<0.){fan=-fan;}
  var weight=select(0.,1.,ray.z<0.);
  if(fan.z>1e-6){weight=clamp(.5-.5*ray.z/fan.z,0.,1.);}
  if(floorInfluence==0.){weight=0.;}
  var background=vec3f(0);
  if(weight<1.){
    let aperture=length(vec2f(alpha,(1.-weight)*sigma));
    background=(1.-weight)*sky(normalize(ray+weight*fan),min(1.,sqrt(aperture)));
  }
  if(weight>0.){
    let pivot=point-ray*max(0.,dot(point-origin,ray));
    let down=normalize(ray+(weight-1.)*fan);
    let distance=max(0.,pivot.z-floorZ)/max(.00001,-down.z);
    let hit=pivot+distance*down+gridOffset(s);
    let projected=fan.xy-down.xy*fan.z/min(-1e-5,down.z);
    let footprint=distance*sqrt(vec2f(alpha*alpha)+projected*projected*(weight*weight/3.));
    var ground=linear(s.background.rgb);
    if(s.background.w==2.||s.background.w==3.||s.background.w==5.){
      ground=desk(hit,footprint);
    }
    if(s.background.w>0.){
      let floorRGB=vec3f(s.directions[0].w,s.directions[1].w,s.directions[2].w);
      ground*=floorRGB*filteredGroundLight(hit,max(footprint.x,footprint.y));
    }
    background+=weight*ground;
    if(floorInfluence<1.){
      background=mix(sky(ray,sqrt(length(vec2f(alpha,sigma)))),background,floorInfluence);
    }
  }
  return background;
}

// Integrate the refracted beam through successively coarser density levels
// as scattering widens its footprint. Air gaps add no optical thickness.
fn refractedThickness(start:vec3f,ray:vec3f,scatterPerMM:f32)->f32 {
  let pitch=s.center.w;
  let size=pitch*s.size.w;
  let stop=volumeInterval(start,ray,vec3f(size)).y;
  let step=2.*pitch;
  var spread=0.;
  var travel=0.;
  let count=i32(floor(stop/step+.5));
  for(var j=0;j<count;j++){
    let t=(f32(j)+.5)*step;
    let uv=(start+t*ray)/size+.5;
    let lod=log2(max(1.,spread/pitch));
    let fill=textureSampleLevel(density,volumeSampler,uv,lod).r;
    spread+=step*.24*(1.-exp(-scatterPerMM*(travel+.5*step*fill)));
    travel+=step*fill;
  }
  return travel;
}

fn transmitted(f:Varying,pigment:vec3f,transmission:f32,diffuse:vec3f,shell:vec3f,local:vec3f,detail:f32,rough:f32,volume:bool,calibrated:bool,mixedWall:bool)->vec3f {
  let start=f.world-s.center.xyz;
  let normal=normalize(mix(shell,local,mix(.18,1.,detail)));
  var ray=refract(-s.eye.xyz,normal,1./1.55);
  if(!volume){ray=normalize(mix(-s.eye.xyz,refract(-s.eye.xyz,normal,1./1.5),.3));}
  let wall=mix(f.dim.x,f.dim.y,abs(shell.z))/max(.28,abs(dot(shell,s.eye.xyz)));
  let mm=max(wall,thickness(start)+.5*wall);
  // Air gaps scatter more light at the joins than at the crown of a bead.
  // Average the flank slope when individual layers are smaller than a pixel.
  let cosine=clamp(dot(local,shell),0.,1.);
  let flank=mix(.3,1.-cosine*cosine,detail);
  let clarity=smoothstep(.03,.9,transmission);
  let scatter=clarity*(1.-exp(-mm*(.045+.2*flank)));
  let blur=clamp(rough*rough+mix(.055,.04,clarity)*sqrt(mm)+.16*scatter+.04*(1.-detail),.025,1.);
  var background=sky(ray,sqrt(blur));
  if(s.eye.z>0.){
    let distance=max(0.,start.z+s.size.z)/max(.001,-ray.z);
    let hit=start+distance*ray;
    var ground=linear(s.background.rgb);
    if(s.background.w==2.||s.background.w==3.||s.background.w==5.){
      ground=desk(hit,vec2f(distance*blur))*1.45;
    }
    if(s.background.w>0.){ground*=groundLight(hit);}
    background=mix(background,ground,1.-smoothstep(-blur,blur,ray.z));
  }
  if(volume){
    let medium=s.media[f.slot];
    let travel=refractedThickness(start,ray,medium.scatterPerMM);
    return volumeLight(medium,mm,max(wall,travel+.5*wall),travel,diffuse,background);
  }
  let peak=max(.0001,max(pigment.r,max(pigment.g,pigment.b)));
  let tint=pigment/peak;
  let edge=1.-clamp(dot(normal,s.eye.xyz),0.,1.);
  let extinction=pow(transmission,mm);
  let through=extinction*(1.-.85*edge*edge);
  let haze=transmission*smoothstep(.55,.95,min(tint.r,min(tint.g,tint.b)));
  let body=pigment*diffuse+vec3f(.04,.08,.15)*haze;
  // Light scattered near the surface passes through less pigment than the direct beam.
  let beam=background*pow(tint,vec3f(mm*mix(.6-.1*clarity,1.,haze)));
  if(calibrated){
    let roof=mix(body,beam,through);
    let top=smoothstep(.75,.98,abs(shell.z));
    if(f.stack!=0u || top>=1.){return roof;}
    return mix(wallLight(mixedWall,s.media[f.slot],mm,pigment,diffuse,background),roof,top);
  }
  let scattered=diffuse*mix(sqrt(pigment),pigment,.45);
  let light=mix(mix(body,beam,through),scattered,scatter*mix(.4,1.,through));
  // A thin shell has low average density. One closer sample picks out
  // supporting strands without adding a glow to the whole of a solid wall.
  let across=normalize(vec3f(local.xy,.001));
  let uv=(start-across*(f.dim.x+s.center.w))/(s.center.w*s.size.w)+.5;
  let fill=textureSampleLevel(density,volumeSampler,uv,3.).r;
  let contact=smoothstep(.01,.44,densityAt(uv))*(1.-smoothstep(.12,.21,fill));
  // Light the upper arc and shade the lower arc in strand coordinates.
  let face=smoothstep(.45,.85,abs(dot(across,s.eye.xyz)));
  let h=f.road.z;
  let upper=smoothstep(.22,.4,h);
  let shade=mix(.46+.19*face,.84,smoothstep(-.22,.10,h));
  let ridge=upper*(.31-.17*face+.7*max(0.,h-.50));
  // Diffuse fill in the troughs is strongest on a dark background.
  let luminance=dot(light,vec3f(.21,.72,.07));
  let lift=(.06+.16*face)*(1.-upper)*(1.-smoothstep(.08,.46,luminance))*smoothstep(1.,2.,mm/f.dim.x);
  let warm=vec3f(1.28,1.,.68);
  let relief=light*shade+warm*lift+.46*contact+mix(vec3f(1.),warm,face)*ridge;
  let soft=light+mix(vec3f(.075,.11,.15)*(.55+.6*h),diffuse*(.025+.03*h),clarity);
  return mix(light,mix(soft,relief,detail),haze*(1.-.22*clarity));
}

fn particleHash(value:u32)->u32 {
  var key=value;
  key^=key>>16u; key*=0x7feb352du;
  key^=key>>15u; key*=0x846ca68bu;
  return key^(key>>16u);
}
fn random01(key:u32)->f32 { return f32(particleHash(key)>>8u)/16777216.; }

override strandTilt:f32 = 1.;

// Anchor tilt to distance along a continuous extrusion, including across joins.
fn strandNormal(f:Varying,n:vec3f,amount:f32)->vec3f {
  let u=f.road.x/6.;
  let seed=f.run+u32(floor(u));
  let a=unpack4x8snorm(particleHash(seed)).xyz;
  let b=unpack4x8snorm(particleHash(seed+1u)).xyz;
  let tilt=mix(a,b,smoothstep(0.,1.,fract(u)));
  return normalize(n+tilt*(.024*amount));
}

// Periodic fiber slopes around each strand.
fn fiberNormal(f:Varying,n:vec3f,slope:vec3f,amount:f32)->vec3f {
  let key=particleHash(u32(abs(bitcast<f32>(f.run))));
  var bend=0.;
  var twist=0.;
  for(var octave=0u;octave<2u;octave++){
    let scale=select(1.,1.9,octave==1u);
    let cells=max(2u,u32(round(f.perimeter*38.*scale)));
    let fraction=fract(atan2(f.road.z,f.road.y)/(2.*PI));
    let uv=vec2f(f.road.x*11.*scale,fraction*f32(cells));
    let ij=vec2u(floor(uv));
    let q=fract(uv);
    let blend=smoothstep(vec2f(0),vec2f(1),q);
    var h:vec4f;
    for(var corner=0u;corner<4u;corner++){
      let site=ij+vec2u(corner%2u,corner/2u);
      let salt=particleHash(site.y%cells+79u*octave);
      h[corner]=random01(key^salt^particleHash(site.x));
    }
    let weight=select(1.,.45,octave==1u);
    bend+=weight*6.*q.y*(1.-q.y)*mix(h.z-h.x,h.w-h.y,blend.x);
    twist+=weight*6.*q.x*(1.-q.x)*mix(h.y-h.x,h.w-h.z,blend.y);
  }
  let axis=slope-n*dot(n,slope);
  let tangent=axis/max(.001,length(axis));
  return normalize(n+amount*(.36*bend*tangent+.12*twist*cross(n,tangent)));
}

// Place specks in strand coordinates. Their colours stay attached
// to the extrusion, while the reflected light on each flake follows the view.
fn shadeParticles(base:vec3f,f:Varying,n:vec3f,diffuse:vec3f,glitter:bool)->vec3f {
  let p=s.inclusions[select(0,1,glitter)];
  let tint=linear(p.tint.rgb);
  let radius=.5*p.tint.w;
  let rate=p.distribution.x;
  let variation=p.distribution.y;
  let opacity=p.distribution.z;
  let facing=max(.12,abs(dot(n,s.eye.xyz)));
  let pixel=pixelMM()/facing;
  let detail=select(1.-smoothstep(radius,5.*radius,pixel),1.,glitter);
  let coverage=PI*radius*radius*(1.+.8*variation*variation)*rate/f.perimeter;
  let distant=mix(base,tint*diffuse,min(1.,coverage*opacity));
  if(detail<=0.){return distant;}
  let patchMM=pixelMM()/sqrt(facing);
  let blur=vec2f(patchMM,min(patchMM,.5*f.perimeter))/sqrt(3.);
  let reach=select(2.*(radius*(1.+2.*variation)+blur.x),
                   4.3*(.70+variation)*radius+2.*blur.x,glitter);
  let first=max(0,i32(floor((f.road.x-reach)*4.)));
  let last=i32(floor((f.road.x+reach)*4.));
  let fraction=atan2(f.road.z,f.road.y)/(2.*PI);
  var result=base;
  for(var cell=first;cell<=last;cell++){
    let key=particleHash(u32(abs(bitcast<f32>(f.run))))^particleHash(u32(cell)+7919u);
    if(random01(key)>=rate*.25){continue;}
    let along=f.road.x-(f32(cell)+random01(key+1u))*.25;
    let around=fract(fraction-random01(key+2u)+.5)-.5;
    let size=random01(key+7u);
    let rank=random01(key+6u);
    if(!glitter){
      let r=radius*mix(1.,3.*size*size,variation);
      // A few dark flecks stand out against broader, faint mottling.
      let soft=smoothstep(0.,p.distribution.w,rank);
      let area=r*r+blur.x*blur.x;
      let offset=vec2f(along,around*f.perimeter);
      let d2=dot(offset,offset)/area;
      let spot=1.-smoothstep(.26*(1.-soft),1.+2.*soft,d2);
      let amount=mix(.94,opacity*(1.-rank),soft);
      result=mix(result,tint,spot*amount*r*r/area);
      continue;
    }
    // Reflective shards keep their projected area after pixel filtering.
    let r=radius*(.70+variation*(1.5*size*size-.5));
    let angle=2.*PI*random01(key+9u);
    let axis=vec2f(cos(angle),sin(angle));
    let rotate=mat2x2f(axis,vec2f(-axis.y,axis.x));
    let edge=mix(.045,.9,rank*rank);
    let radii=sqrt(vec2f(r*r)+blur*blur);
    let aspect=mix(.70,1.,random01(key+8u));
    let uv=((vec2f(along,around*f.perimeter)/radii)*rotate)*vec2f(aspect,1./aspect);
    let phi=atan2(uv.y,uv.x+.00001);
    let phase=2.*PI*random01(key+10u);
    let boundary=1.+.18*cos(3.*phi+phase)+.10*sin(5.*phi-phase);
    let spot=(1.-smoothstep(boundary-edge,boundary+edge,length(uv)))*r*r/(radii.x*radii.y);
    if(spot<=0.){continue;}
    let tilt=vec3f(random01(key+3u),random01(key+4u),random01(key+5u))*2.-1.;
    let flake=normalize(n+.85*(tilt-n*dot(tilt,n)));
    let color=tint*mix(diffuse,reflectedRay(f.world,flake,.09,f.slot),.9);
    let amount=mix(1.,opacity,rank);
    result=mix(result,color,min(1.,spot*amount));
  }
  return mix(distant,result,detail);
}

@vertex fn banana(@location(0) point:vec3f,@location(1) normal:vec3f)->Varying {
  var o:Varying;
  o.world=point+s.banana.xyz;
  o.clip=vertexProject(o.world);
  o.normal=normal;
  o.slot=32u;
  o.road=point;
  return o;
}

// Evaluate peel colour in local millimetres.
fn peelColor(mm:vec3f)->vec3f {
  let arc = mm.xy - vec2f(0., 90.);
  let t = (atan2(arc.x, -arc.y) + 1.04) / 2.20;
  let z = mm.z - (18. + 10. * pow(abs(2.*t-1.), 2.) + 8.*pow(max(0.,t), 7.));
  let phi = atan2(z / .88, length(arc) - 102.);
  let uv = vec2f(t * 224., phi * 16.);
  let veins = .5 + .5 * cos(5. * (phi + .32*t));
  let fibers = sin(uv.y * 3.3 + .9*sin(uv.x*.08)) * sin(uv.y*.86);
  var peel = mix(vec3f(.94,.57,.022), vec3f(.85,.65,.055), veins);
  peel *= 1. + .035*fibers + .025*sin(uv.x*.19 + phi*2.);
  // Sparse lenticels and small russet flecks, fixed to the skin as it moves.
  let cell = floor(uv / 2.);
  let seed = particleHash(bitcast<u32>(i32(cell.x)) ^ particleHash(bitcast<u32>(i32(cell.y))));
  let dotPos = .18 + .64 * vec2f(random01(seed), random01(seed+1u));
  let d = length((fract(uv / 2.) - dotPos) * vec2f(1., 1.35));
  let fleck = (1.-smoothstep(.04,.17,d)) * step(.59,random01(seed+2u));
  peel = mix(peel, vec3f(.18,.073,.012), .8*fleck);
  let patchUV = uv / vec2f(8.,6.);
  let patchCell = floor(patchUV);
  let patchSeed = particleHash(bitcast<u32>(i32(patchCell.x)) ^ particleHash(bitcast<u32>(i32(patchCell.y))));
  let spot = fract(patchUV) - .2 - .6*vec2f(random01(patchSeed+1u),random01(patchSeed+2u));
  let russet = (1.-smoothstep(.055,.21,length(spot)+.018*fibers)) * step(.90,random01(patchSeed));
  peel = mix(peel,vec3f(.31,.14,.018),.65*russet);
  peel = mix(peel, vec3f(.38,.39,.055) * (1.+.18*fibers), smoothstep(.82,.945,t));
  let ends = max(1.-smoothstep(.012,.032,t+.004*fibers),
                   smoothstep(.977,.995,t+.005*fibers));
  peel = mix(peel,vec3f(.11,.052,.018)*(1.+.4*fibers),ends);
  return peel;
}

// Convolving box filters of lengths 2, 3 and 4 preserves the proportions
// of all three repeating layer patterns regardless of the centre slot.
// Alpha marks a repeated stack. Single boundaries keep their original transport.
fn layerMix(f:Varying, shell:vec3f, confidence:f32, wallPixels:f32, base:vec4f)->vec4f {
  let wall=normalize(vec3f(shell.xy,.0001));
  let facing=dot(wall,s.eye.xyz);
  if(facing<.12 || s.up.z<.15){return base;}
  // At high zoom the normal follows the bead flank. Use a vertical wall
  // unless the depth fit recovered a slope across several layers.
  let rise=mix(s.up.z,s.up.z*dot(shell,s.eye.xyz)/max(.01,dot(shell.xy,s.eye.xy)),confidence);
  let px=pixelMM();
  let calibrated=(u32(s.materials[f.slot].finish.w)&8u)!=0u;
  let scale=prepassScale();
  let pitch=scale*select(rise,s.up.z,calibrated)*f.dim.y/px;
  // Below one pixel per layer, stagger the samples to break up coherent
  // bands on curved walls instead of visiting the same pixel repeatedly.
  let narrow=!calibrated && pitch<.8;
  // Aim at neighbouring bead centres, even from a pixel on the flank.
  let phase=select((f.world.z-f.section.x)/f.dim.y+.5,0.,calibrated);
  // The covered MSAA centroid may be on a different road from the
  // pixel center. Project the same fragment into the taller prepass.
  let row=(.5-.5*project(f.world).y)*s.size.y*scale;
  let pixel=vec2i(i32(f.clip.x),i32(row));
  var k=6.*s.media[f.slot].absorption;
  var scatter=6.*s.media[f.slot].scattering;
  var seen=1u<<f.slot;
  var repeated=false;
  // Screen Y increases downwards. Visit lower layers first, as on desktop.
  for(var side=1;side>=-1;side-=2){
    var last=f.slot;
    for(var i=1;i<=3;i++){
      let dy=wallOffset(f32(side*i),pitch,scale,phase,calibrated);
      let dx=select(0,side*(i-2),narrow);
      let q=pixel+vec2i(dx,dy);
      if(any(q<vec2i(0)) || any(q>=vec2i(textureDimensions(surface)))){break;}
      let sampleNormal=textureLoad(normals,q,0);
      let id=u32(round(255.*sampleNormal.a));
      if(id==0u || id>32u){break;}
      let slot=id-1u;
      let normal=sampleNormal.xy*2.-1.;
      if(dot(normal,wall.xy)<.75*length(normal)){break;}
      let depth=(f.clip.z-textureLoad(surface,q,0))*s.eye.w;
      let delta=s.eye.xyz*depth+(s.right.xyz*f32(dx)-s.up.xyz*(f32(dy)/scale))*px;
      if(calibrated){
        if((u32(s.materials[slot].finish.w)&8u)==0u || abs(dot(shell,delta))>f.dim.x+.5*px){break;}
      }else if(abs(dot(wall,delta))>f.dim.x+.65*abs(delta.z)+.5*px){break;}
      if(slot!=last){
        repeated=repeated || wallTransition(&seen,slot,calibrated);
        last=slot;
      }
      let weight=f32(7-2*i);
      k+=weight*s.media[slot].absorption;
      scatter+=weight*s.media[slot].scattering;
    }
  }
  // Preserve single boundaries between solid regions.
  if(!repeated){return base;}
  // Desktop resolves the exposed road at the render target's pixel pitch.
  let resolved=smoothstep(.5,2.,select(pitch/(scale*s.pan.w),wallPixels*s.pan.w,calibrated));
  return vec4f(wallColor(f.slot,f.dim,base.rgb,k,scatter,resolved),1.);
}

// Default to the full shader while the requested pipeline compiles.
// Specialize the bounce so plain backgrounds do not carry procedural floor shading.
override floorPattern:i32 = 0;
override traceInterfaces:bool = false;
override useTransmission:bool = true;
override useSilk:bool = true;
override useParticles:bool = true;
override useGlitter:bool = true;
override useColorMix:bool = true;
override useCarbon:bool = true;

@fragment fn shade(input:Varying)->@location(0) vec4f {
  var f=input;
  if(s.tile.z<0.){f.clip=vec4f(f.clip.xy+s.tile.xy,f.clip.zw);}
  let frame=surfaceFrame(f);
  let local=frame.bead;
  let shell=frame.shell;
  let slope=frame.slope;
  let detail=frame.detail;
  let top=frame.top;
  let fruit=f.slot==32u;
  let m=s.materials[min(f.slot,31u)];
  let bits=u32(m.finish.w);
  let fiber=useCarbon && (bits&2u)!=0u;
  var n=normalize(mix(shell,local,detail));
  if(!fruit && strandTilt>0.){
    let resolved=mix(smoothstep(.75,2.5,frame.wallPixels),detail,top);
    n=strandNormal(f,n,resolved*strandTilt);
  }
  var fiberDetail=0.;
  if(fiber && !fruit){
    n=normalize(mix(n,shell,.42));
    fiberDetail=1.-smoothstep(.010,.044,pixelMM()/max(abs(dot(n,s.eye.xyz)),.15));
    if(fiberDetail>0.){n=fiberNormal(f,n,slope,fiberDetail);}
  }
  if(s.normalDebug>0.){
    if(s.normalDebug==3.){return vec4f(vec3f(frame.confidence),1.);}
    let normal=select(select(n,shell,s.normalDebug==2.),local,s.normalDebug==1.);
    return vec4f(.5+.5*normal,1.);
  }
  let facing=max(.001,dot(n,s.eye.xyz));
  let across=slope-n*dot(slope,n);
  let axis=across/max(.001,length(across));
  let spread=frame.slopeSpread;
  let uvA=panorama(normalize(cos(spread)*n+sin(spread)*axis));
  let uvB=panorama(normalize(cos(spread)*n-sin(spread)*axis));
  let origin=f.world+shell*(1.2*s.center.w);
  // Layer mixtures and particles compute their pigment per fragment.
  let volume=useTransmission && !fruit && m.finish.x>0. && (bits&12u)==0u && m.finish.z==0.;
  var diffuse=vec3f(0);
  var covered=0.;
  for(var i=0u;i<5u;i++){
    let sector=.5*(textureSampleLevel(irradiance,panoramaSampler,uvA,i,0.)+
                   textureSampleLevel(irradiance,panoramaSampler,uvB,i,0.));
    let dir=s.directions[i].xyz;
    let vis=coneVisibility(origin,normalize(dir+n*max(0.,.3-dot(n,dir))),.32*s.light.x,f.slot,volume);
    diffuse+=sector.rgb*vis.rgb;
    covered+=sector.a*(1.-dot(vis,vec3f(.2126,.7152,.0722)));
  }
  let floorInfluence=smoothstep(-.173648,0.,s.eye.z);
  let floorRGB=vec3f(s.directions[0].w,s.directions[1].w,s.directions[2].w);
  // Integrate the lower hemisphere with four cosine-weighted table samples.
  if(floorInfluence>0. && n.z<.995){
    let angles=array(vec2f(.85,.53),vec2f(-.53,.85),vec2f(-.85,-.53),vec2f(.53,-.85));
    let elevation=mix(.6258,.12,smoothstep(.40,.99,n.z));
    var weight=0.;
    var bounce=vec3f(0);
    var blocked=0.;
    for(var i=0;i<4;i++){
      let down=vec3f(angles[i]*sqrt(1.-elevation*elevation),-elevation);
      let cosine=dot(n,down);
      if(cosine<=0.){continue;}
      let visibility=coneVisibility(origin,down,.60,f.slot,volume);
      let q=origin-s.center.xyz;
      let distance=max(0.,q.z+s.size.z)/elevation;
      let hit=q+down*distance;
      var ground=linear(s.background.rgb);
      if(floorPattern!=0 && s.singleMedium>0.){
        ground=patternedAlbedo(hit,vec2f(.48*distance),floorPattern);
      }
      if(s.background.w>0.){ground*=filteredGroundLight(hit,.48*distance);}
      bounce+=cosine*visibility.rgb*ground;
      blocked+=cosine*(1.-dot(visibility,vec3f(.2126,.7152,.0722)));
      weight+=cosine;
    }
    let form=floorInfluence*.5*(1.-n.z)/max(.001,weight);
    diffuse+=form*bounce*floorRGB;
    covered+=form*blocked;
  }
  diffuse+=vec3f(.8*(1.-floorInfluence)*max(-shell.z,0.)*facing);
  if(fruit){
    let peel=peelColor(f.road)*diffuse+.045*sky(reflect(-s.eye.xyz,n),.48);
    return vec4f(peel*s.light.yzw,1.);
  }
  var mixedWall=false;
  var body=vec4f(linear(m.tint.rgb),m.finish.x);
  if(useColorMix && (bits&4u)!=0u && f.stack!=0u){
    let reach=pow(s.media[f.slot].blendTransmission,f.dim.y);
    body=vec4f(mix(body.rgb,s.stacks[f.stack].rgb,reach),body.a);
  }else if(useColorMix && (bits&4u)!=0u && top<1.){
    let wall=layerMix(f,shell,frame.confidence,frame.wallPixels,vec4f(body.rgb,0.));
    mixedWall=wall.a>0. && (bits&8u)!=0u;
    body=vec4f(mix(body.rgb,wall.rgb,1.-top),body.a);
  }
  if(useColorMix && (bits&4u)!=0u && s.columnExtent>0. && s.eye.z>0.){
    // The column follows print Z. Near a top view it also covers curved walls.
    let weight=mix(select(0.,top,shell.z>0.),1.,s.eye.z*s.eye.z);
    body=mix(body,roofColor(f.world.xy,f.section.x,f.dim.y,f.section.y,f.slot,body),weight);
  }
  var pigment=body.rgb;
  diffuse+=covered*pigment*.5*floorRGB;
  if(useParticles && m.finish.z>0.){pigment=shadeParticles(pigment,f,n,vec3f(1),false);}
  var col=pigment*diffuse;
  let rough=min(1.,sqrt(m.tint.w*m.tint.w+select(0.,.06*(1.-fiberDetail*fiberDetail),fiber)));
  let ab=rough*vec4f(-1.,-.0275,-.572,.022)+vec4f(1.,.0425,1.04,-.04);
  let a004=min(ab.x*ab.x,exp2(-9.28*facing))*ab.x+ab.y;
  let dfg=vec2f(-1.04,1.04)*a004+ab.zw;
  let width=sqrt(rough*rough+.020*(1.-detail));
  let silkFinish=useSilk && m.finish.y>0.;
  let reflectionSpread=select(0.,select(spread,length(vec2f(spread,.32)),silkFinish),length(across)>.001);
  let reflected=surfaceReflection(origin,n,axis,width,reflectionSpread,f.slot,false);
  const dielectricF0=(plasticIOR-1.)/(plasticIOR+1.);
  let reflectance=clamp(dielectricF0*dielectricF0*dfg.x+dfg.y,0.,1.);
  if(useTransmission && body.a>0.){
    if(traceInterfaces && volume && s.singleMedium>0.){
      col=tracePlastic(f,frame,normalize(mix(shell,local,frame.transmittedDetail)),diffuse,rough);
    }else{
      col=transmitted(f,pigment,body.a,diffuse,shell,local,detail,rough,volume,(bits&8u)!=0u,mixedWall);
    }
  }
  if(silkFinish){
    let silk=surfaceReflection(origin,n,axis,sqrt(sqrt(pow(width,4.)+.32*.32)),reflectionSpread,f.slot,true);
    col=mix(col,pigment*silk,.55*clamp(dfg.x,0.,1.));
  }
  col=mix(col,reflected,reflectance);
  if(useGlitter && (bits&1u)!=0u){col=shadeParticles(col,f,local,diffuse,true);}
  return vec4f(col*s.light.yzw,1.);
}
@vertex fn screen(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
  return vec4f(f32((i<<1u)&2u)*2.-1.,f32(i&2u)*2.-1.,.999,1.);
}
// Measure grid coverage in millimetres on the build plane.
fn gridCoverage(mm:vec2f,width:vec2f,spacing:f32,lineWidth:f32)->f32 {
  let sigma=.40*sqrt(width*width+lineWidth*lineWidth);
  let d=(fract(mm/spacing+.5)-.5)*spacing;
  let k=-.5/(sigma*sigma);
  let left=d-spacing;
  let right=d+spacing;
  let ink=exp(k*d*d)+exp(k*left*left)+exp(k*right*right);
  let coverage=mix(ink*(.399*lineWidth)/sigma,vec2f(lineWidth/spacing),smoothstep(vec2f(.35),vec2f(.50),sigma/spacing));
  return 1.-(1.-coverage.x)*(1.-coverage.y);
}
// Surface noise is anchored in model millimetres so the grain stays put on orbit.
fn noise(p:vec2f)->f32 {
  let cell=vec2i(floor(p));
  let seed=bitcast<u32>(cell.x)+bitcast<u32>(cell.y)*65537u;
  let t=smoothstep(vec2f(0),vec2f(1),fract(p));
  return mix(mix(random01(seed),random01(seed+1u),t.x),
             mix(random01(seed+65537u),random01(seed+65538u),t.x),t.y);
}
fn stone(mm:vec2f,blur:f32)->vec3f {
  let p=vec2f(mm.x+.58*mm.y,mm.y*.66)/44.;
  let cloud=noise(p)+.5*noise(p*3.1)+.25*noise(p*8.2)-.875;
  let vein=abs(noise(p*1.45+cloud*.64+.055*noise(p*17.))-.5);
  let line=1.-smoothstep(.002,.024+blur*.035,vein);
  let fleck=noise(mm*1.8);
  let grit=(noise(mm*6.)-.5)*.11+(.5-fleck)*.09-.20*(1.-smoothstep(.02,.14,fleck));
  let detail=1.-smoothstep(.2,1.4,blur);
  let value=.34+(.105*cloud-.09*line/(1.+blur*2.))/(1.+blur*.16)+detail*.42*grit;
  return vec3f(1.,.955,.94)*max(.035,value);
}
fn desk(p:vec3f,footprint:vec2f)->vec3f {
  return patternedAlbedo(p,footprint,i32(s.background.w));
}
fn patternedAlbedo(p:vec3f,footprint:vec2f,kind:i32)->vec3f {
  let pixel=pixelMM();
  let defocus=.014*max(abs(dot(p,s.eye.xyz))-.14*s.eye.w*.2,0.);
  // Use the major axis of the projected footprint so focus does not pulse on orbit.
  let blur=max(max(footprint.x,footprint.y),sqrt(pixel*pixel+defocus*defocus)/max(.03,abs(s.eye.z)));
  if(kind==3){
    let lod=log2(max(1.,blur*1024./480.));
    return textureSampleLevel(oak,panoramaSampler,fract(p.yx/480.+vec2f(.52,.37)),lod).rgb;
  }
  if(kind==5){return stone(p.xy,blur);}
  let width=max(footprint,sqrt((pixel*pixel+defocus*defocus)*(1.+s.eye.xy*s.eye.xy/max(.001,s.eye.z*s.eye.z))));
  let filterWidth=sqrt(width*width+.18*.18);
  let ink=max(.65*gridCoverage(p.xy,filterWidth,10.,.24),gridCoverage(p.xy,filterWidth,50.,.48));
  return mix(vec3f(.027,.095,.076),vec3f(.22,.31,.24),ink);
}
fn tabletop(plane:vec3f,q:vec3f,uv:vec2f,base:vec3f)->vec3f {
  let span=.2*s.eye.w;
  let kind=s.background.w;
  let eye=s.eye.xyz;
  let key=s.directions[0].xy;
  var haze=vec3f(.39,.40,.42);
  if(kind==2.){haze=vec3f(.085,.19,.165);}
  if(kind==3.){haze=vec3f(.45,.38,.31);}
  if(kind==4.){haze=vec3f(.48,.47,.45);}
  let sky=normalize(plane/span-4.*eye);
  let ambient=haze*(.96+.32*dot(sky,s.directions[0].xyz));
  if(eye.z<=0.){return ambient;}

  // Use signed view depth from the print's base so nearby grain stays clear.
  let point=q.xy/span;
  let depth=max(0.,-dot(point,eye.xy)-.5);
  let visibility=exp(-.08*depth*depth)*smoothstep(0.,.08,eye.z);
  if(kind==4.){
    let glass=base*(.92+.17*uv.x)*mix(vec3f(1),groundLight(q),.76);
    return mix(ambient,reflection(uv,glass,true),visibility);
  }
  let illumination=1.+.17*clamp(dot(point,key)*.55,-1.,1.);
  let surface=desk(q,vec2f(0))*1.45*groundLight(q)*illumination;
  return mix(ambient,surface,visibility);
}
@fragment fn floorColor(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let uv=(pos.xy+s.tile.xy)/max(s.size.xy,s.tile.zw);
  let p=(uv*2.-1.-s.pan.xy*vec2f(1,-1))*vec2f(s.right.w,s.up.w);
  let plane=s.right.xyz*p.x-s.up.xyz*p.y;
  let q=plane-s.eye.xyz*((s.size.z+plane.z)/max(.001,s.eye.z));
  let base=linear(s.background.rgb);
  let kind=s.background.w;
  if(kind>=2.){
    if(s.eye.z<=-.10){return vec4f(base*s.light.yzw,1.);}
    let table=mix(base,tabletop(plane,q,uv,base),smoothstep(-.10,0.,s.eye.z));
    return vec4f(table*s.light.yzw,1.);
  }
  var color=base;
  if(s.eye.z>0.){
    let light=groundLight(q);
    let fade=1.035-.065*uv.y;
    let grain=.026*(noise(q.xy*3.5)-.5)*(1.-smoothstep(.15,.65,pixelMM()));
    let sheen=.095*(uv.x-uv.y)+grain;
    let paper=select(base*light*max(.6,fade*fade+sheen),base*mix(vec3f(1),light,.65)*(1.+grain),kind==0.);
    color=reflection(uv,paper,false);
  }
  return vec4f(mix(base,color,smoothstep(.001,.07,s.eye.z)),0.);
}
// Trace in voxels. A wider cone averages thin walls over more cells, so
// integrate the density over the distance covered by each sample.
fn floorVisibility(origin:vec3f,dir:vec3f,aperture:f32)->vec3f {
  let bounds=volumeInterval(origin,dir,vec3f(s.size.w));
  var t=bounds.x;
  var depth=0.;
  var path=vec4f(0);
  while(t<bounds.y && (depth<5. || s.transmitting>0.)){
    let stepSize=min(clamp(.7*t*aperture,.8,11.),bounds.y-t);
    let mid=t+.5*stepSize;
    let footprint=clamp(mid*aperture,1.,16.);
    let uv=(origin+mid*dir)/s.size.w+.5;
    let lod=log2(footprint);
    let mass=textureSampleLevel(density,volumeSampler,uv,lod).r;
    if(s.transmitting>0.){
      path+=textureSampleLevel(dye,volumeSampler,uv,max(0.,lod-1.))*stepSize;
    }
    depth+=mass*stepSize*inverseSqrt(footprint);
    t+=stepSize;
  }
  let open=exp(-1.25*depth);
  if(path.a<=0. || open>=1.){return vec3f(open);}
  // The slider and dye specify transmission per millimetre of material
  // along the covered part of the cone.
  let mm=path.a*s.center.w/(1.-open);
  let through=pow(min(path.rgb/path.a,vec3f(1)),vec3f(mm));
  return vec3f(open)+(1.-open)*through;
}

// Stay below one cell per step. Only the base density level resolves
// separate walls. Stop once the ray crosses an opaque strand.
fn opaqueFloorVisibility(p:vec3f,dir:vec3f)->f32 {
  let size=gridDimensions(s);
  let bounds=volumeInterval(p,dir,size);
  // Batch six independent density reads before checking for full shadow.
  // Steps beyond the volume contribute zero length to the final batch.
  var mass=0.;
  var t=bounds.x;
  while(t<bounds.y){
    for(var i=0;i<6;i++){
      let step=clamp(bounds.y-t,0.,.75);
      let uv=(p+(t+.5*step)*dir)/size+.5;
      mass+=step*textureSampleLevel(density,volumeSampler,uv,0.).r;
      t+=.75;
    }
    if(mass>=.5){return 0.;}
  }
  return 1.-smoothstep(0.,.5,mass);
}

// Cache relative incident light on the table.
// Sample an extended source around each studio direction.
@fragment fn floorLight(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let p=vec3f(pos.xy-1.5*s.size.w,-s.size.z/s.center.w);
  var total=vec3f(0);
  var incident=vec3f(0);
  if(s.transmitting==0.){
    // Match the desktop atlas. Keep the centre at voxel pitch and stretch
    // the outer quarters to cover long shadows from low studio emitters.
    let q=p.xy/(1.5*s.size.w);
    let outer=.25/max(1.-abs(q),vec2f(1e-6));
    let xy=sign(q)*select(abs(q),outer,abs(q)>vec2f(.5))*(1.5*s.size.w);
    for(var i=0u;i<192u;i+=2u){
      incident+=s.floorRays[i+1u].rgb*opaqueFloorVisibility(vec3f(xy,p.z)-gridOffset(s)/s.center.w,s.floorRays[i].xyz);
    }
    return vec4f(incident,1.);
  }
  if(s.singleMedium>0.){
    // Integrate the same studio sectors and material slab used at the surface.
    let world=p*s.center.w+s.center.xyz;
    var blocked=0.;
    let floorRGB=vec3f(s.directions[0].w,s.directions[1].w,s.directions[2].w);
    for(var i=0u;i<5u;i++){
      let sector=textureSampleLevel(irradiance,panoramaSampler,vec2f(.5,0),i,0.);
      let dir=s.directions[i].xyz;
      let vis=coneVisibility(world,normalize(vec3f(dir.xy,max(.3,dir.z))),.32*s.light.x,0u,true);
      incident+=sector.rgb*vis;
      blocked+=sector.a*(1.-dot(vis,vec3f(.2126,.7152,.0722)));
    }
    return vec4f(incident/max(floorRGB,vec3f(.001))+blocked*.5*linear(s.materials[0].tint.rgb),1.);
  }
  for(var i=0u;i<5u;i++){
    let sector=textureSampleLevel(irradiance,panoramaSampler,vec2f(.5,0),i,0.).rgb;
    let dir=s.directions[i].xyz;
    let axis=normalize(vec3f(dir.xy,max(.3,dir.z)));
    let side=normalize(vec3f(-axis.y,axis.x,0));
    let up=cross(axis,side);
    var visible=vec3f(0);
    var weight=0.;
    const samples=13;
    for(var j=0;j<samples;j++){
      let angle=2.39996323*f32(j)+f32(i);
      let radius=.48*s.light.x*sqrt((f32(j)+.5)/f32(samples));
      let ray=normalize(axis+radius*(cos(angle)*side+sin(angle)*up));
      if(ray.z>0.){
        visible+=ray.z*floorVisibility(p,ray,.45*s.light.x);
        weight+=ray.z;
      }
    }
    incident+=sector*(visible/weight);
    total+=sector;
  }
  return vec4f(incident/max(total,vec3f(.001)),1.);
}
fn groundLight(q:vec3f)->vec3f {
  return filteredGroundLight(q,0.);
}
fn filteredGroundLight(q:vec3f,spread:f32)->vec3f {
  let coord=q.xy/(3.*s.size.w*s.center.w);
  if(s.transmitting==0.){
    let q=2.*coord;
    let outer=1.-.25/max(abs(q),vec2f(.5));
    let uv=.5+.5*sign(q)*select(abs(q),outer,abs(q)>vec2f(.5));
    return textureSampleLevel(shadowMap,volumeSampler,uv,log2(max(1.,spread/s.center.w))).rgb;
  }
  let uv=coord+.5;
  if(s.singleMedium>0.){
    let light=textureSampleLevel(shadowMap,volumeSampler,uv,log2(max(1.,spread/s.center.w))).rgb;
    let border=(.5-max(abs(coord.x),abs(coord.y)))*3.*s.size.w;
    return mix(vec3f(1),light,smoothstep(0.,4.,border));
  }
  let light=textureSampleLevel(shadowMap,volumeSampler,uv,0.).rgb;
  let edge=smoothstep(.36,.5,max(abs(coord.x),abs(coord.y)));
  return mix(.08+.92*light,vec3f(1),edge);
}

// Trace the smooth shell instead of sampling individual strand highlights
// below their Nyquist limit. Cost is independent of G-code segment count.
@fragment fn reflectionColor(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let uv=pos.xy/vec2f(s.directions[3].w,s.directions[4].w);
  let p=(uv*2.-1.-s.pan.xy*vec2f(1,-1))*vec2f(s.right.w,s.up.w);
  let plane=s.right.xyz*p.x-s.up.xyz*p.y;
  let origin=plane-s.eye.xyz*((s.size.z+plane.z)/max(.001,s.eye.z));
  let ray=vec3f(-s.eye.xy,s.eye.z);
  let pitch=s.center.w;
  let size=gridDimensions(s)*pitch;
  let bounds=volumeInterval(origin-gridOffset(s),ray,size);
  let start=bounds.x;
  let stop=bounds.y;
  let glass=s.background.w==4.;
  let stepLength=select(2.,1.25,glass)*pitch;
  for(var i=0;i<224;i++){
    let t=start+f32(i)*stepLength;
    if(t>=stop){break;}
    let hit=origin+t*ray;
    let coord=(hit-gridOffset(s))/size+.5;
    let sampleMass=textureSampleLevel(density,volumeSampler,coord,0.);
    if(sampleMass.r<.035){continue;}
    let cell=clamp(vec3i(coord*gridDimensions(s)),vec3i(0),vec3i(gridDimensions(s))-1);
    let slot=u32(round(textureLoad(density,cell,0).b*255.));
    let m=s.materials[min(slot,31u)];
    // Filter the peel mask with density so empty neighbouring cells cannot tint the reflection.
    let fruit=sampleMass.a>.01;
    let pigment=select(linear(m.tint.rgb),vec3f(.94,.61,.034),fruit);
    let gradient=outward(coord);
    let n=normalize(gradient-ray*.046);
    let shade=.36+.94*max(0.,dot(n,s.directions[0].xyz))+.64*max(0.,dot(n,s.directions[2].xyz));
    let color=pigment*shade+.022;
    let height=max(0.,hit.z+s.size.z)/(.2*s.eye.w);
    let falloff=select(7.5,1.7,glass);
    let strength=exp(-falloff*height)*select(1.-.55*m.finish.x,1.,fruit);
    return vec4f(color*strength,strength);
  }
  return vec4f(0);
}

// Blur premultiplied radiance at mirror resolution. Walking adjacent texels
// keeps sharp silhouettes from repeating when the projected blur grows.
override verticalBlur:bool = false;
@fragment fn blurReflection(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let size=vec2f(textureDimensions(mirrorMap));
  let axis=select(vec2f(1,0),vec2f(0,1),verticalBlur);
  let extent=.2*s.eye.w*vec2f(.01,.019)*size/vec2f(s.right.w,s.up.w);
  let sigma=max(1.,dot(extent,axis));
  let radius=i32(ceil(3.*sigma));
  var sum=vec4f(0);
  var total=0.;
  for(var i=-radius;i<=radius;i++){
    let x=f32(i)/sigma;
    let weight=exp(-.5*x*x);
    sum+=weight*textureSampleLevel(mirrorMap,volumeSampler,(pos.xy+axis*f32(i))/size,0.);
    total+=weight;
  }
  return sum/total;
}

fn reflection(uv:vec2f,base:vec3f,glass:bool)->vec3f {
  let fresnel=pow(1.-s.eye.z,5.);
  let delta=1./vec2f(textureDimensions(mirrorMap));
  var reflected=textureSampleLevel(mirrorMap,volumeSampler,uv,0.);
  if(glass){
    reflected*=.5;
    for(var i=0;i<4;i++){
      let offset=vec2f(f32(i%2)*2.-1.,f32(i/2)*2.-1.);
      reflected+=textureSampleLevel(mirrorMap,volumeSampler,uv+.55*offset*delta,0.)*.125;
    }
  }
  let weight=select(.18+.29*fresnel,.23+.49*fresnel,glass);
  let gain=select(s.light.yzw,vec3f(1),glass);
  return base*(1.-weight*reflected.a)+weight*reflected.rgb*gain;
}
// Resolve coverage in linear HDR before tone mapping.
// A fully uncovered swatch keeps its chosen display colour.
@group(0) @binding(1) var hdr:texture_2d<f32>;
@fragment fn copyFrame(@builtin(position) pos:vec4f)->@location(0) vec4f {
  return textureLoad(hdr,vec2i(pos.xy),0);
}
@fragment fn display(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let sampleColor=textureLoad(hdr,vec2i(pos.xy),0);
  let rgb=max(sampleColor.rgb,vec3f(0));
  return vec4f(select(displayColor(rgb),srgb(rgb),sampleColor.a==0.),1.);
}

// Without the floor, resolved alpha is the fraction of covered MSAA samples.
// Tone map the strand color before premultiplying for the canvas.
fn toneCutout(c:vec4f)->vec4f {
  if(c.a==0.){return vec4f(0);}
  return vec4f(displayColor(max(c.rgb/c.a,vec3f(0)))*c.a,c.a);
}

@fragment fn cutout(@builtin(position) pos:vec4f)->@location(0) vec4f {
  return toneCutout(textureLoad(hdr,vec2i(pos.xy),0));
}

override orbitCutout:bool = false;
// Project the current surface back onto the previous unjittered camera.
@group(0) @binding(2) var history:texture_2d<f32>;
@group(0) @binding(3) var orbitDepth:texture_depth_2d;
@group(0) @binding(4) var historySampler:sampler;
@group(0) @binding(5) var<uniform> previous:OrbitCamera;
struct OrbitResult { @location(0) color:vec4f, @location(1) sampleColor:vec4f }

@fragment fn resolveOrbit(@builtin(position) pos:vec4f)->OrbitResult {
  let pixel=vec2i(pos.xy);
  let jitter=(s.pan.xy-previous.pans.zw)*vec2f(.5,-.5);
  var current:vec4f;
  if(orbitCutout){current=textureLoad(hdr,pixel,0);}
  else{current=textureSampleLevel(hdr,historySampler,pos.xy/s.size.xy+jitter,0.);}
  let depth=textureLoad(orbitDepth,pixel,0);
  var color=current.rgb;
  if((!orbitCutout || current.a==1.) && dot(s.eye.xyz,previous.eye.xyz)>.99 && (depth<1. || s.eye.z>.001)){
    let clip=(2.*pos.xy/s.size.xy-1.)*vec2f(1,-1)-previous.pans.zw;
    let plane=s.right.xyz*(clip.x*s.right.w)+s.up.xyz*(clip.y*s.up.w);
    var distance=(.5-depth)*s.eye.w;
    if(depth==1.){distance=(-s.size.z-plane.z)/s.eye.z;}
    let point=plane+distance*s.eye.xyz;
    let oldClip=vec2f(dot(point,previous.right.xyz)/previous.right.w,
                      dot(point,previous.up.xyz)/previous.up.w)+previous.pans.xy;
    if(all(abs(oldClip)<vec2f(1))){
      let old=textureSampleLevel(history,historySampler,.5+oldClip*vec2f(.5,-.5),0.);
      let expected=select(.5-dot(point,previous.eye.xyz)/previous.eye.w,1.,depth==1.);
      if(abs(old.a-expected)<.0012){
        // Limit stale highlights and newly uncovered edges to the local HDR range.
        var lo=color;
        var hi=color;
        for(var i=0;i<4;i++){
          let delta=array<vec2i,4>(vec2i(0,1),vec2i(1,0),vec2i(0,-1),vec2i(-1,0));
          let c=textureLoad(hdr,clamp(pixel+delta[i],vec2i(0),vec2i(s.size.xy)-1),0).rgb;
          lo=min(lo,c);
          hi=max(hi,c);
        }
        color=mix(color,clamp(old.rgb,lo-.008,hi+.008),.3);
      }
    }
  }
  let rgb=max(color,vec3f(0));
  // History alpha stores depth. Preserve current coverage at cutout edges.
  if(orbitCutout){
    return OrbitResult(toneCutout(vec4f(rgb,current.a)),vec4f(color,depth));
  }
  return OrbitResult(vec4f(select(displayColor(rgb),srgb(rgb),current.a==0.),1.),vec4f(color,depth));
}

@fragment fn reduceShadow(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let size=max(textureDimensions(hdr)/2u,vec2u(1));
  return textureSampleLevel(hdr,historySampler,pos.xy/vec2f(size),0.);
}
