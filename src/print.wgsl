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
fn beadNormal(f:Varying)->vec3f {
  if(f.slot==32u){return normalize(f.normal);}
  // Limit corner smoothing to the desktop bend radius on long straight runs.
  let distanceToJoin=min(f.ends.x,f.ends.y);
  let weight=smoothstep(0.,1.25*f.dim.x,distanceToJoin);
  return normalize(mix(f.normal,f.straight,weight));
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
@vertex fn path(@builtin(vertex_index) index:u32,@location(0) a:vec3f,@location(1) b:vec3f,
    @location(2) startDim:vec2f,@location(3) packed:f32,@location(4) direction:vec2f,@location(5) strand:vec2f,@location(6) endDim:vec2f)->Varying {
  var o:Varying;
  if(((u32(packed)>>5u) & u32(s.pan.z))!=0u){o.clip=vec4f(2,2,2,1);return o;}
  let end=index%2u;
  let dim=mix(startDim,endDim,f32(end));
  let angle=direction[end];
  let axis=vec2f(cos(angle),sin(angle));
  let theta=f32(index/2u)*(.25*PI);
  let section=vec2f(cos(theta),sin(theta));
  let side=vec2f(-axis.y,axis.x);
  let p=mix(a,b,f32(end))+vec3f(side*section.x*dim.x*.5,dim.y*(section.y*.51-.5));
  o.clip=project(p);

  o.world=p;
  // Differentiate the swept ring along the road, including the rise of its
  // centre. Dome height and width shrink together around a fixed centre.
  let delta=(endDim-startDim)*vec2f(.5*section.x,.51*section.y-.5)+vec2f(0.,b.z-a.z);
  // Average the two adjoining octagon faces.
  let rotated=vec2f(-section.y,section.x)*.41421356;
  let normal=normalize(normalize((section+rotated)*dim.yx)+normalize((section-rotated)*dim.yx));
  let slope=dot(normal,delta)/max(.001,length(b.xy-a.xy));
  o.normal=normalize(vec3f(side*normal.x-axis*slope,normal.y));
  let segment=normalize(b.xy-a.xy);
  let perpendicular=vec2f(-segment.y,segment.x);
  o.straight=normalize(vec3f(perpendicular*normal.x-segment*slope,normal.y));
  o.ends=vec2f(f32(end),1.-f32(end))*length(b.xy-a.xy);
  // The angle represents perimeter distance.
  // The two edges of a compressed quadrant have unequal lengths.
  let corner=(index/2u)%8u;
  let first=length(dim*vec2f(.29289322,.70710678));
  let second=length(dim*vec2f(.70710678,.29289322));
  o.perimeter=2.*(first+second);
  let step=select(second,first,corner%4u==1u)/(first+second);
  let arc=.5*PI*(f32(corner/2u)+f32(corner%2u)*step);
  o.road=vec3f(strand.x+length(b-a)*f32(end),cos(arc),sin(arc));
  o.run=u32(strand.y);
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

// Use the two-sided extrapolation test to reject
// depth steps. The depth attachment stores normalized camera distance.
fn depthSlope(pixel:vec2i, step:vec2i, depth:f32, run:f32, layer:f32, tangent:vec2f)->vec2f {
  var result=vec2f(0);
  for(var i=-1;i<=1;i+=2){
    let delta=i*step;
    let end=pixel+2*delta;
    if(any(end<vec2i(0))||any(end>=vec2i(s.size.xy))){continue;}
    let mid=textureLoad(surface,prepass(pixel+delta),0);
    let far=textureLoad(surface,prepass(end),0);
    if(mid>=1.||far>=1.){continue;}
    let error=abs(depth-2.*mid+far)*s.eye.w/layer;
    let turn=max(abs(dot(tangent,normalAt(pixel+delta).xy)),abs(dot(tangent,normalAt(end).xy)));
    let weight=(1.-smoothstep(.05,.25,turn))*(1.-smoothstep(.5,1.,error))/(.0001+error*error);
    result+=weight*vec2f((depth-far)*s.eye.w/(2.*f32(i)*run),1.);
  }
  return result;
}
// Desktop filament.frag shellNormal, with WebGPU depth and downward screen Y.
fn stackNormal(f:Varying,local:vec3f)->vec4f {
  let fallback=vec4f(local,0.);
  let layer=s.beadProfile.y;
  let px=pixelMM();
  let span=layer/px;
  let coverage=1.-smoothstep(2.,5.,span/s.pan.w);
  if(coverage==0.){return fallback;}
  let pixel=vec2i(f.clip.xy);
  let depth=textureLoad(surface,prepass(pixel),0);
  let radius=clamp(ceil(2.*span),3.,18.);
  var across=local.xy/max(.001,length(local.xy));
  let tangent=vec2f(-across.y,across.x);
  var dx=vec2f(0);
  var dy=vec2f(0);
  for(var i=0;i<3;i++){
    let r=radius+f32(i)*floor(radius/3.);
    dx+=depthSlope(pixel,vec2i(i32(r),0),depth,px*r,layer,tangent);
    dy+=depthSlope(pixel,vec2i(0,-i32(r)),depth,px*r,layer,tangent);
  }
  var fit:vec3f;
  if(dx.y>=.025 && dy.y>=.025){
    fit=normalize(s.eye.xyz-s.right.xyz*(dx.x/dx.y)-s.up.xyz*(dy.x/dy.y));
  }else{
    if(max(dx.y,dy.y)<.025 || length(local.xy)<=.01){return fallback;}
    let horizontal=dx.y>=.025;
    let d=select(dy,dx,horizontal);
    let along=select(s.up.xyz,s.right.xyz,horizontal)+s.eye.xyz*(d.x/d.y);
    let normal=cross(vec3f(tangent,0.),along);
    if(dot(normal,normal)<1e-6*dot(along,along)){return fallback;}
    fit=normalize(normal)*select(-1.,1.,dot(normal,s.eye.xyz)>0.);
  }
  let fitFacing=dot(fit,s.eye.xyz);
  let relief=.5*s.beadProfile.x/(radius*px);
  let trust=coverage*(1.-smoothstep(relief,2.*relief,abs(dot(fit.xy,tangent))));
  if(length(local.xy)>.01 && length(fit.xy)>.01){
    if(dot(across,fit.xy)<0.){across=-across;}
    let slope=fit.z/length(fit.xy);
    fit=normalize(vec3f(across,slope*smoothstep(relief,2.*relief,abs(slope))));
  }
  let facing=dot(fit,s.eye.xyz);
  if(facing<=0.){return fallback;}
  let shortfall=clamp(2.*span-radius,0.,1.);
  let flank=max(.001,min(fitFacing,dot(local,s.eye.xyz)));
  let confidence=trust*mix(1.,smoothstep(0.,.25*flank,facing),shortfall);
  return vec4f(normalize(mix(local,fit,confidence)),confidence);
}

// A bead already supplies one tangent. Recover the other direction from
// depth changes on the screen axis most perpendicular to the tangent.
fn shellNormal(f:Varying,local:vec3f)->vec4f {
  let px=pixelMM();
  if(s.beadProfile.y>0.){return stackNormal(f,local);}
  let span=f.dim.y/px;
  let coverage=1.-smoothstep(2.,5.,span/s.pan.w);
  if(coverage==0.){return vec4f(local,0.);}
  let wall=normalize(vec3f(local.xy,.001));
  let trust=coverage*(1.-smoothstep(.89,.995,abs(local.z)))*smoothstep(0.,.18,dot(wall,s.eye.xyz));
  let fallback=vec4f(normalize(mix(local,wall,trust)),trust);
  let pixel=vec2i(f.clip.xy);
  let depth=textureLoad(surface,prepass(pixel),0);
  let tangent=vec3f(-wall.y,wall.x,0);
  let horizontal=abs(dot(s.up.xyz,tangent))>abs(dot(s.right.xyz,tangent));
  let axis=select(vec2i(0,-1),vec2i(1,0),horizontal);
  if(abs(depth-f.clip.z)*s.eye.w>f.dim.y){return fallback;}
  let radius=clamp(ceil(2.*span),3.,18.);
  var slope=vec2f(0);
  for(var i=0;i<3;i++){
    let r=radius+f32(i)*floor(radius/3.);
    slope+=depthSlope(pixel,axis*i32(r),depth,px*r,f.dim.y,tangent.xy);
  }
  if(slope.y<.025){return fallback;}
  let along=select(s.up.xyz,s.right.xyz,horizontal)+s.eye.xyz*(slope.x/slope.y);
  let normal=cross(tangent,along);
  if(length(normal)<.001){return fallback;}
  var fit=normalize(normal)*select(-1.,1.,dot(normal,s.eye.xyz)>0.);
  let relief=.5*f.dim.x/(radius*px);
  fit.z*=smoothstep(relief,2.*relief,abs(fit.z)/max(.001,length(fit.xy)));
  fit=normalize(fit);
  if(dot(fit,s.eye.xyz)<=0.){return fallback;}
  if(abs(fit.z)>.65 || dot(fit.xy,local.xy)<0.){
    let gradient=outward((f.world-s.center.xyz)/(s.center.w*s.size.w)+.5);
    if(length(gradient)>.01 && dot(normalize(gradient),fit)<.55){return fallback;}
  }
  return vec4f(normalize(mix(fallback.xyz,fit,coverage)),coverage);
}

fn volumeInterval(origin:vec3f,dir:vec3f,size:f32)->vec2f {
  let safeDir=select(vec3f(.000001),dir,abs(dir)>vec3f(.000001));
  let a=(-.5*size-origin)/safeDir;
  let b=(.5*size-origin)/safeDir;
  let lo=min(a,b);
  let hi=max(a,b);
  return vec2f(max(0.,max(lo.x,max(lo.y,lo.z))),min(hi.x,min(hi.y,hi.z)));
}

// The cone footprint selects the density mip. Distances are in millimetres.
fn coneVisibility(p:vec3f,dir:vec3f,aperture:f32)->f32 {
  let pitch=s.center.w;
  let size=pitch*s.size.w;
  let origin=p-s.center.xyz;
  let bounds=volumeInterval(origin,dir,size);
  var start=bounds.x;
  let stop=bounds.y;
  var stepLength=max(.85*pitch,start*aperture*.45);
  var openArea=1.;
  for(var i=0;i<21&&start<stop&&openArea>.01;i++){
    let interval=min(stepLength,stop-start);
    let t=start+interval*.5;
    let lod=clamp(log2(max(1.,t*aperture/pitch)),0.,4.);
    let uv=(origin+dir*t)/size+.5;
    openArea*=1.-textureSampleLevel(density,volumeSampler,uv,lod).r;
    start+=interval;
    stepLength*=1.23;
  }
  return openArea;
}
fn sky(r:vec3f,width:f32)->vec3f {
  return textureSampleLevel(environment,panoramaSampler,panorama(r),width*6.).rgb;
}
fn surfaceReflection(n:vec3f,axis:vec3f,width:f32,sigma:f32,floorHeight:f32)->vec3f {
  if(sigma<.001){return sky(reflect(-s.eye.xyz,n),width);}
  var result=vec3f(0);
  var sum=0.;
  // Interleave the 17 glossy reflection directions across successive
  // refinement samples. A moving view keeps the centered nine directions.
  let offset=select(0.,.5,floorHeight>=0. && width<.25 && s.oddSample!=0.);
  for(var i=-4;i<=4;i++){
    if(i==4 && offset>0.){break;}
    let x=.52*(f32(i)+offset);
    let flank=n*cos(x*sigma)+axis*sin(x*sigma);
    let w=exp(-.5*x*x)*max(0.,dot(flank,s.eye.xyz));
    let ray=reflect(-s.eye.xyz,flank);
    var light=sky(ray,width);
    if(floorHeight>=0. && ray.z<0.){
      let weight=(1.-width)*(1.-smoothstep(.7,2.5,floorHeight/(-ray.z)));
      light=mix(light,linear(s.background.rgb),weight);
    }
    result+=w*light;
    sum+=w;
  }
  return result/max(sum,.0001);
}
fn densityAt(uv:vec3f)->f32 {
  return textureSampleLevel(density,volumeSampler,uv,0.).g;
}
fn outward(uv:vec3f)->vec3f {
  let d=vec3f(.5/s.size.w,0,0);
  return vec3f(densityAt(uv-d.xyz)-densityAt(uv+d.xyz),
               densityAt(uv-d.yxz)-densityAt(uv+d.yxz),
               densityAt(uv-d.yzx)-densityAt(uv+d.yzx));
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
fn transmitted(f:Varying,pigment:vec3f,transmission:f32,diffuse:vec3f,shell:vec3f,local:vec3f,detail:f32,rough:f32,calibrated:bool,mixedWall:bool)->vec3f {
  let start=f.world-s.center.xyz;
  let normal=normalize(mix(shell,local,mix(.18,1.,detail)));
  let ray=normalize(mix(-s.eye.xyz,refract(-s.eye.xyz,normal,1./1.5),.3));
  let wall=mix(f.dim.x,f.dim.y,abs(shell.z))/max(.28,abs(dot(shell,s.eye.xyz)));
  let mm=max(wall,thickness(start)+.5*wall);
  let peak=max(.0001,max(pigment.r,max(pigment.g,pigment.b)));
  let tint=pigment/peak;
  let edge=1.-clamp(dot(normal,s.eye.xyz),0.,1.);
  let extinction=pow(transmission,mm);
  let through=extinction*(1.-.85*edge*edge);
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

// Periodic fiber slopes around each strand.
fn fiberNormal(f:Varying,n:vec3f,amount:f32)->vec3f {
  let key=particleHash(f.run);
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
  let axis=vec3f(0,0,1)-n*n.z;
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
  let blur=pixelMM()/sqrt(3.*facing)*select(1.,1.9,glitter);
  let reach=2.*(radius*(1.+2.*variation)+blur);
  let first=max(0,i32(floor((f.road.x-reach)*4.)));
  let last=i32(floor((f.road.x+reach)*4.));
  let fraction=atan2(f.road.z,f.road.y)/(2.*PI);
  var result=base;
  for(var cell=first;cell<=last;cell++){
    let key=particleHash(f.run)^particleHash(u32(cell)+7919u);
    if(random01(key)>=rate*.25){continue;}
    let along=f.road.x-(f32(cell)+random01(key+1u))*.25;
    let around=fract(fraction-random01(key+2u)+.5)-.5;
    let size=random01(key+7u);
    let r=radius*mix(1.,3.*size*size,variation);
    let rank=random01(key+6u);
    if(!glitter){
      // A few dark flecks stand out against broader, faint mottling.
      let soft=smoothstep(0.,p.distribution.w,rank);
      let area=r*r+blur*blur;
      let offset=vec2f(along,around*f.perimeter);
      let d2=dot(offset,offset)/area;
      let spot=1.-smoothstep(.26*(1.-soft),1.+2.*soft,d2);
      let amount=mix(.94,opacity*(1.-rank),soft);
      result=mix(result,tint,spot*amount*r*r/area);
      continue;
    }
    let angle=2.*PI*random01(key+9u);
    let axis=vec2f(cos(angle),sin(angle));
    let rotate=mat2x2f(axis,vec2f(-axis.y,axis.x));
    let stretch=1.+.28*random01(key+8u);
    let radii=r*vec2f(stretch,1./stretch);
    let filtered=sqrt(radii*radii+blur*blur);
    let dist=length((vec2f(along,around*f.perimeter)*rotate)/filtered);
    let edge=p.distribution.w+rank*.45;
    if(dist>=1.+edge){continue;}
    let spot=(1.-smoothstep(1.-edge,1.+edge,dist))*r*r/(filtered.x*filtered.y);
    let tilt=vec3f(random01(key+3u),random01(key+4u),random01(key+5u))*2.-1.;
    let flake=normalize(n+.85*(tilt-n*dot(tilt,n)));
    let color=tint*mix(diffuse,sky(reflect(-s.eye.xyz,flake),.1),.84);
    let amount=opacity*mix(1.5,.5,rank);
    result=mix(result,color,min(1.,spot*amount));
  }
  return mix(distant,result,detail);
}

// A second pass pressed against this upper flank leaves a shallow joint.
// Use the neighbouring depth at the same print height.
fn weldedNormal(f:Varying, bead:vec3f)->vec3f {
  if(bead.z<=.05||bead.z>=.999||s.eye.z<=.05){return bead;}
  let dim=select(f.dim,s.beadProfile.xy,s.beadProfile.y>0.);
  let across=normalize(bead.xy);
  let flank=normalize(vec2f(length(bead.xy)*dim.x/dim.y,bead.z)).x;
  let stepWorld=vec3f(across*dim.x*(.70-.5*flank),0.);
  let delta=round(vec2f(dot(stepWorld,s.right.xyz),dot(stepWorld,s.up.xyz))/pixelMM());
  let q=vec2i(f.clip.xy)+vec2i(delta*vec2f(1,-1));
  if(all(delta==vec2f(0))||any(q<vec2i(0))||any(q>=vec2i(s.size.xy))){return bead;}
  let other=textureLoad(surface,prepass(q),0);
  let dz=pixelMM()*s.up.z*delta.y+s.eye.z*(f.clip.z-other)*s.eye.w;
  let facing=normalAt(q);
  let contact=smoothstep(.02,.23,-dot(facing.xy,across))*smoothstep(.1,.5,facing.z)*(1.-smoothstep(.35,.55,abs(dz)/dim.y));
  return normalize(mix(bead,vec3f(0,0,1),.75*contact));
}

@vertex fn banana(@location(0) point:vec3f,@location(1) normal:vec3f)->Varying {
  var o:Varying;
  o.world=point+s.banana.xyz;
  o.clip=project(o.world);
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
      let dy=i32(round(f32(side*i)*max(1.,pitch)+phase*max(0.,pitch-1.)));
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
override useTransmission:bool = true;
override useSilk:bool = true;
override useParticles:bool = true;
override useGlitter:bool = true;
override useColorMix:bool = true;
override useCarbon:bool = true;

@fragment fn shade(f:Varying)->@location(0) vec4f {
  var local=beadNormal(f);
  if(dot(local,s.eye.xyz)<0. && dot(local.xy,s.eye.xy)<0.){local=-local;}

  let fruit=f.slot==32u;
  let m=s.materials[min(f.slot,31u)];
  let bits=u32(m.finish.w);
  let fiber=useCarbon && (bits&2u)!=0u;
  var fit=vec4f(local,0.);
  if(!fruit){
    fit=shellNormal(f,local);
    local=weldedNormal(f,local);
  }
  let shell=fit.xyz;
  let displayMM=pixelMM()*s.pan.w;
  // The wall grooves run across print Z. On a roof use the direction
  // across the bead. Project just this one gradient into the image.
  let top=smoothstep(.75,.98,abs(shell.z));
  let vertical=vec3f(0,0,1)-shell*shell.z;
  var acrossBead=local-shell*dot(local,shell);
  var slope=vertical/max(1e-6,length(vertical));
  if(top>0.){
    if(dot(acrossBead,acrossBead)<1e-8){
      acrossBead=vec3f(local.xy,0.);
      if(dot(acrossBead,acrossBead)<1e-8){acrossBead=vec3f(1,0,0);}
    }
    if(dot(acrossBead,vertical)<0.){acrossBead=-acrossBead;}
    slope=normalize(mix(vertical,normalize(acrossBead),top));
  }
  let dims=select(f.dim,s.beadProfile.xy,s.beadProfile.y>0.);
  let viewSlope=shell/max(.001,dot(s.eye.xyz,shell));
  let dx=s.right.xyz-s.eye.xyz*dot(s.right.xyz,viewSlope);
  let dy=s.up.xyz-s.eye.xyz*dot(s.up.xyz,viewSlope);
  let wallPixels=dims.y/displayMM/max(1e-5,length(vec2f(dx.z,dy.z)));
  let roofPixels=dims.x/displayMM/max(1e-5,length(vec2f(dot(dx,slope),dot(dy,slope))));
  let resolved=mix(smoothstep(2.,5.,wallPixels),smoothstep(2.,5.,roofPixels),top);
  let detail=mix(1.,resolved,fit.w);
  var n=normalize(mix(shell,local,select(detail,.58*detail,fiber)));
  if(fiber && !fruit){
    let amount=1.-smoothstep(.010,.044,pixelMM()/max(abs(dot(n,s.eye.xyz)),.15));
    if(amount>0.){n=fiberNormal(f,n,amount);}
  }
  let facing=max(.001,dot(n,s.eye.xyz));
  let across=slope-n*dot(slope,n);
  let axis=across/max(.001,length(across));
  let spread=.44*sqrt(max(0.,1.-detail*detail));
  let uvA=panorama(normalize(cos(spread)*n+sin(spread)*axis));
  let uvB=panorama(normalize(cos(spread)*n-sin(spread)*axis));
  let origin=f.world+shell*(1.2*s.center.w);
  var diffuse=vec3f(0);
  var covered=0.;
  for(var i=0u;i<5u;i++){
    let sector=.5*(textureSampleLevel(irradiance,panoramaSampler,uvA,i,0.)+
                   textureSampleLevel(irradiance,panoramaSampler,uvB,i,0.));
    let dir=s.directions[i].xyz;
    let vis=coneVisibility(origin,normalize(dir+n*max(0.,.3-dot(n,dir))),.32*s.light.x);
    diffuse+=sector.rgb*vis;
    covered+=sector.a*(1.-vis);
  }
  let floorInfluence=smoothstep(-.173648,0.,s.eye.z);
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
      let visibility=coneVisibility(origin,down,.60);
      let q=origin-s.center.xyz;
      let hit=q+down*(max(0.,q.z+s.size.z)/elevation);
      var ground=linear(s.background.rgb);
      if(s.background.w>0.){ground*=groundLight(hit);}
      bounce+=cosine*visibility*ground;
      blocked+=cosine*(1.-visibility);
      weight+=cosine;
    }
    let form=floorInfluence*.5*(1.-n.z)/max(.001,weight);
    diffuse+=form*bounce;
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
    let wall=layerMix(f,shell,fit.w,wallPixels,vec4f(body.rgb,0.));
    mixedWall=wall.a>0. && (bits&8u)!=0u;
    body=vec4f(mix(body.rgb,wall.rgb,1.-top),body.a);
  }
  if(useColorMix && (bits&4u)!=0u && s.columnExtent>0. && s.eye.z>0.){
    // The column follows print Z. Near a top view it also covers curved walls.
    let weight=mix(select(0.,top,shell.z>0.),1.,s.eye.z*s.eye.z);
    body=mix(body,roofColor(f.world.xy,f.section.x,f.dim.y,f.section.y,f.slot,body),weight);
  }
  var pigment=body.rgb;
  diffuse+=covered*pigment*.5*vec3f(s.directions[0].w,s.directions[1].w,s.directions[2].w);
  if(useParticles && m.finish.z>0.){pigment=shadeParticles(pigment,f,n,vec3f(1),false);}
  var col=pigment*diffuse;
  let rough=min(1.,sqrt(m.tint.w*m.tint.w+select(0.,.06,fiber)));
  let ab=rough*vec4f(-1.,-.0275,-.572,.022)+vec4f(1.,.0425,1.04,-.04);
  let a004=min(ab.x*ab.x,exp2(-9.28*facing))*ab.x+ab.y;
  let dfg=vec2f(-1.04,1.04)*a004+ab.zw;
  let width=sqrt(rough*rough+.020*(1.-detail));
  let ray=reflect(-s.eye.xyz,n);
  // Each unresolved flank sees a different part of the floor and studio.
  let perSlope=(bits&8u)!=0u && spread>=.001 && floorInfluence>0.;
  let height=(origin.z-s.center.z+s.size.z)/(s.eye.w*.2);
  let groundWeight=floorInfluence*(1.-width)*(1.-smoothstep(.7,2.5,height/max(.001,-ray.z)));
  let specular=surfaceReflection(n,axis,width,spread,select(-1.,max(0.,height),perSlope));
  let reflected=mix(specular,linear(s.background.rgb),select(groundWeight,0.,perSlope))*coneVisibility(origin,ray,width*width);
  let reflectance=clamp(.04*dfg.x+dfg.y,0.,1.);
  if(useTransmission && body.a>0.){
    col=transmitted(f,pigment,body.a,diffuse,shell,local,detail,rough,(bits&8u)!=0u,mixedWall);
  }
  if(useSilk && m.finish.y>0.){
    let silk=surfaceReflection(n,axis,sqrt(sqrt(pow(width,4.)+.016)),length(vec2f(spread,.22)),-1.);
    let sheen=mix(pigment,sqrt(pigment),.22)*silk*1.22;
    col=mix(col,sheen,.90*clamp(dfg.x,0.,1.));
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
  let pixel=pixelMM();
  let defocus=.014*max(abs(dot(p,s.eye.xyz))-.14*s.eye.w*.2,0.);
  // Use the major axis of the projected footprint so focus does not pulse on orbit.
  let blur=max(max(footprint.x,footprint.y),sqrt(pixel*pixel+defocus*defocus)/max(.03,abs(s.eye.z)));
  if(s.background.w==3.){
    let lod=log2(max(1.,blur*1024./480.));
    return textureSampleLevel(oak,panoramaSampler,fract(p.yx/480.+vec2f(.52,.37)),lod).rgb;
  }
  if(s.background.w==5.){return stone(p.xy,blur);}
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
  let bounds=volumeInterval(origin,dir,s.size.w);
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

// Cache relative incident light on the table.
// Sample an extended source around each studio direction.
@fragment fn floorLight(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let p=vec3f(pos.xy-1.5*s.size.w,-s.size.z/s.center.w);
  var total=vec3f(0);
  var incident=vec3f(0);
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
  let coord=q.xy/(3.*s.size.w*s.center.w);
  let uv=coord+.5;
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
  let size=s.size.w*pitch;
  let safe=select(vec3f(.000001),ray,abs(ray)>vec3f(.000001));
  let a=(-.5*size-origin)/safe;
  let b=(.5*size-origin)/safe;
  let lo=min(a,b);
  let hi=max(a,b);
  let start=max(0.,max(lo.x,max(lo.y,lo.z)));
  let stop=min(hi.x,min(hi.y,hi.z));
  let glass=s.background.w==4.;
  let stepLength=select(2.,1.25,glass)*pitch;
  for(var i=0;i<224;i++){
    let t=start+f32(i)*stepLength;
    if(t>=stop){break;}
    let hit=origin+t*ray;
    let coord=hit/size+.5;
    let sampleMass=textureSampleLevel(density,volumeSampler,coord,0.);
    if(sampleMass.r<.035){continue;}
    let cell=vec3i(coord*s.size.w);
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
