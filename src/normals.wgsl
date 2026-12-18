fn beadNormal(f:Varying)->vec3f {
  if(f.slot==32u){return normalize(f.normal);}
  // Limit corner smoothing to the desktop bend radius on long straight runs.
  let distanceToJoin=min(f.ends.x,f.ends.y);
  let weight=smoothstep(0.,1.25*f.dim.x,distanceToJoin);
  return normalize(mix(f.normal,f.straight,weight));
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

// Differentiate the two CoreXY belt errors along the outside wall in bed mm.
// Rotate both normals so changing magnification cannot fade the error away.
fn beltRotation(f:Varying,wall:vec3f)->mat2x2f {
  let side=length(wall.xy);
  if(side<.05){return mat2x2f(1.,0.,0.,1.);}
  let outwardXY=wall.xy/side;
  let tangent=vec2f(-outwardXY.y,outwardXY.x);
  let pitch=s.beltVfa.y;
  let k=2.*PI/pitch;
  let phase=k*vec2f(f.world.x+f.world.y,f.world.x-f.world.y);
  let rate=vec2f(tangent.x+tangent.y,tangent.x-tangent.y);
  let lateral=vec2f(outwardXY.x+outwardXY.y,outwardXY.x-outwardXY.y);
  let t=vec3f(tangent,0.);
  let pixelT=vec2f(dot(t,s.right.xyz),dot(t,s.up.xyz))-dot(t,s.eye.xyz)*
      vec2f(dot(wall,s.right.xyz),dot(wall,s.up.xyz))/max(.001,dot(wall,s.eye.xyz));
  let cycles=abs(rate)*length(pixelT)*pixelMM()*s.pan.w/pitch;
  let gain=.5*s.beltVfa.x*vec2f(1.,.65)*(1.-smoothstep(vec2f(.25),vec2f(.5),cycles));
  let slope=k*rate*lateral*cos(phase)+.5*f.dim.x*k*k*rate*rate*rate*sin(phase);
  let angle=-atan(dot(gain,slope)*side);
  return mat2x2f(cos(angle),sin(angle),-sin(angle),cos(angle));
}

struct SurfaceFrame {
  bead:vec3f, shell:vec3f, confidence:f32, slope:vec3f,
  wallPixels:f32, top:f32, detail:f32, slopeSpread:f32,
}

fn surfaceFrame(f:Varying)->SurfaceFrame {
  var local=beadNormal(f);
  if(dot(local,s.eye.xyz)<0. && dot(local.xy,s.eye.xy)<0.){local=-local;}

  let fruit=f.slot==32u;
  var fit=vec4f(local,0.);
  if(!fruit){
    fit=shellNormal(f,local);
    local=weldedNormal(f,local);
    if(s.beltVfa.x>0. && (f.run>>31u)!=0u){
      let rotation=beltRotation(f,fit.xyz);
      fit=vec4f(rotation*fit.xy,fit.zw);
      local=vec3f(rotation*local.xy,local.z);
    }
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
  // Unresolved bead slopes still broaden reflections independently of roughness.
  let spread=.44*sqrt(max(0.,1.-detail*detail));
  return SurfaceFrame(local,shell,fit.w,slope,wallPixels,top,detail,spread);
}

// Keep the linear encoding (normal + 1) / 2 intact through MSAA and PNG export.
@fragment fn normalDisplay(@builtin(position) pos:vec4f)->@location(0) vec4f {
  return textureLoad(hdr,vec2i(pos.xy),0);
}
