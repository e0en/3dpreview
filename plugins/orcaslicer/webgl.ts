import layouts from "../../src/sceneLayout.json";
import { orbitUniforms } from "../../src/sceneUniforms";
import {
  shadowSize,
  shadowMipCount,
  pathAttributes,
  stride,
} from "../../src/pathLayout";
import { reflectionFor, type CameraCore } from "../../src/framing";
import { previewSize } from "../../src/quality";
import { shaderFeatures, type View } from "../../src/material";

declare const __MOTION_SHADERS__: Record<string, string>;
const { Scene: s } = layouts;
type GL = WebGL2RenderingContext;
type Texture = {
  id: WebGLTexture;
  target: number;
  width: number;
  height: number;
};
type Bindings = Record<string, Texture>;
type Camera = View["cam"];
type Direction = (
  az: number,
  el: number,
  axis: number,
  component: number,
) => number;

function program(
  gl: GL,
  vertex: string,
  fragment: string,
  source = __MOTION_SHADERS__[fragment],
) {
  const p = gl.createProgram()!;
  for (const [stage, name] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(stage)!;
    gl.shaderSource(
      shader,
      stage === gl.FRAGMENT_SHADER ? source : __MOTION_SHADERS__[name],
    );
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
      throw Error(name + ": " + gl.getShaderInfoLog(shader));
    gl.attachShader(p, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS))
    throw Error(fragment + ": " + gl.getProgramInfoLog(p));
  gl.useProgram(p);
  for (
    let i = 0;
    i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORM_BLOCKS);
    i++
  ) {
    const name = gl.getActiveUniformBlockName(p, i)!;
    gl.uniformBlockBinding(p, i, name.startsWith("OrbitCamera") ? 1 : 0);
  }
  // Naga encodes the WGSL group and texture binding in each combined sampler.
  const samplers: string[] = [];
  for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
    const { name } = gl.getActiveUniform(p, i)!;
    const m = name.match(/^_group_(\d+)_binding_(\d+)_fs$/);
    if (!m) continue;
    gl.uniform1i(gl.getUniformLocation(p, name), samplers.length);
    samplers.push(m[1] + ":" + m[2]);
  }
  return (bindings: Bindings) => {
    gl.useProgram(p);
    samplers.forEach((key, i) => {
      const t = bindings[key];
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(t.target, t.id);
    });
  };
}

export function webglMotion(
  canvas: HTMLCanvasElement,
  camera: CameraCore & { direction: Direction },
) {
  const { direction } = camera;
  const reflectionSize = reflectionFor(camera);
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    failIfMajorPerformanceCaveat: true,
    depth: false,
    antialias: false,
    preserveDrawingBuffer: true,
  });
  if (!gl || !gl.getExtension("EXT_color_buffer_float"))
    throw Error("WebGL 2 float targets unavailable");
  const g: GL = gl;
  g.disable(g.DITHER);
  const normal = program(g, "path", "normal");
  const shades = new Map<string, ReturnType<typeof program>>();
  function materialPipeline(view: View) {
    const effects = shaderFeatures(view.materials, view.blend);
    const key = Object.values(effects).join("");
    let shade = shades.get(key);
    if (!shade) {
      // Naga emits the remaining WGSL overrides as named GLSL constants.
      let source = __MOTION_SHADERS__.shade;
      for (const [name, enabled] of Object.entries(effects)) {
        if (!enabled)
          source = source.replace(
            "const bool " + name + " = true;",
            "const bool " + name + " = false;",
          );
      }
      shade = program(g, "path", "shade", source);
      shades.set(key, shade);
    }
    return shade;
  }
  const floor = program(g, "screen", "floor"),
    reflection = program(g, "screen", "reflection");
  const horizontal = program(g, "screen", "horizontal"),
    vertical = program(g, "screen", "vertical");
  const resolve = program(g, "screen", "resolve");
  const buffers = [s.floats, layouts.OrbitCamera.floats].map((n, i) => {
    const b = g.createBuffer()!;
    g.bindBuffer(g.UNIFORM_BUFFER, b);
    g.bufferData(g.UNIFORM_BUFFER, n * 4, g.DYNAMIC_DRAW);
    g.bindBufferBase(g.UNIFORM_BUFFER, i, b);
    return b;
  });
  function check() {
    const error = g.getError();
    if (error || g.isContextLost()) throw Error("WebGL error " + error);
  }
  const T = g.TEXTURE_2D,
    F = g.FRAMEBUFFER;
  function texture(
    width: number,
    height: number,
    format: number = g.RGBA8,
    target: number = T,
    depth = 1,
    levels = 1,
    repeat = false,
  ): Texture {
    const id = g.createTexture()!;
    g.bindTexture(target, id);
    if (target === T) g.texStorage2D(target, levels, format, width, height);
    else g.texStorage3D(target, levels, format, width, height, depth);
    const filter = format === g.DEPTH_COMPONENT32F ? g.NEAREST : g.LINEAR;
    g.texParameteri(
      target,
      g.TEXTURE_MIN_FILTER,
      levels > 1 ? g.LINEAR_MIPMAP_LINEAR : filter,
    );
    g.texParameteri(target, g.TEXTURE_MAG_FILTER, filter);
    g.texParameteri(
      target,
      g.TEXTURE_WRAP_S,
      repeat ? g.REPEAT : g.CLAMP_TO_EDGE,
    );
    g.texParameteri(target, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    g.texParameteri(target, g.TEXTURE_WRAP_R, g.CLAMP_TO_EDGE);
    return { id, target, width, height };
  }
  const textures: Bindings = {
    "1:0": texture(64, 32, g.RGBA16F, g.TEXTURE_2D_ARRAY, 5, 1, true),
    "1:1": texture(512, 256, g.RGBA16F, T, 1, 7, true),
    "2:0": texture(shadowSize, shadowSize, g.RGBA8, T, 1, shadowMipCount),
  };
  let oak: Texture | undefined;
  let scene = new Float32Array(s.floats),
    count = 0;
  const chunks: { vao: WebGLVertexArrayObject; count: number }[] = [];
  let uploaded = 0;
  function paths(data: ArrayBuffer) {
    const bytes = stride * 4;
    if (!data.byteLength || data.byteLength % bytes)
      throw Error("Invalid motion paths");
    const vao = g.createVertexArray()!;
    g.bindVertexArray(vao);
    g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
    g.bufferData(g.ARRAY_BUFFER, data, g.STATIC_DRAW);
    pathAttributes.forEach(({ size, offset }, i) => {
      g.enableVertexAttribArray(i);
      g.vertexAttribPointer(i, size, g.FLOAT, false, bytes, offset);
      g.vertexAttribDivisor(i, 1);
    });
    g.bindVertexArray(null);
    check();
    chunks.push({ vao, count: data.byteLength / bytes });
    uploaded += data.byteLength / bytes;
  }
  function update(data: ArrayBuffer, density: boolean, lighting: boolean) {
    count = new DataView(data).getUint32(0, true);
    scene.set(new Float32Array(data, 4, s.floats));
    let offset = 4 + scene.byteLength;
    function upload(tex: Texture, levels = 1, depth = 1, half = false) {
      const { id, target } = tex;
      g.bindTexture(target, id);
      for (let level = 0; level < levels; level++) {
        const w = Math.max(1, tex.width >> level),
          h = Math.max(1, tex.height >> level);
        const d = target === g.TEXTURE_3D ? Math.max(1, depth >> level) : depth;
        const n = w * h * d * 4;
        const pixels = half
          ? new Uint16Array(data, offset, n)
          : new Uint8Array(data, offset, n);
        const type = half ? g.HALF_FLOAT : g.UNSIGNED_BYTE;
        if (target === T)
          g.texSubImage2D(T, level, 0, 0, w, h, g.RGBA, type, pixels);
        else
          g.texSubImage3D(
            target,
            level,
            0,
            0,
            0,
            w,
            h,
            d,
            g.RGBA,
            type,
            pixels,
          );
        offset += pixels.byteLength;
      }
    }
    upload(textures["2:0"], shadowMipCount);
    if (density) {
      const [w, h, d] = scene.subarray(s.gridCells, s.gridCells + 3);
      if (textures["1:3"]) g.deleteTexture(textures["1:3"].id);
      textures["1:3"] = texture(w, h, g.RGBA8, g.TEXTURE_3D, d, 5);
      upload(textures["1:3"], 5, d);
    }
    if (lighting) {
      upload(textures["1:0"], 1, 5, true);
      upload(textures["1:1"], 7, 1, true);
      textures["1:6"] = textures["1:1"];
      if (scene[s.background + 3] === 3) {
        oak ??= texture(1024, 1024, g.SRGB8_ALPHA8, T, 1, 11, true);
        upload(oak, 11);
        textures["1:6"] = oak;
      }
    }
    if (offset !== data.byteLength) throw Error("Invalid motion scene");
    check();
    return count;
  }
  function target(colors: Texture[], depth?: Texture) {
    const id = g.createFramebuffer()!;
    g.bindFramebuffer(F, id);
    g.drawBuffers(
      colors.map((t, i) => {
        g.framebufferTexture2D(F, g.COLOR_ATTACHMENT0 + i, T, t.id, 0);
        return g.COLOR_ATTACHMENT0 + i;
      }),
    );
    if (depth) g.framebufferTexture2D(F, g.DEPTH_ATTACHMENT, T, depth.id, 0);
    if (g.checkFramebufferStatus(F) !== g.FRAMEBUFFER_COMPLETE)
      throw Error("Incomplete motion target");
    return { id, colors, depth };
  }
  type Target = ReturnType<typeof target>;
  function bind(t: Target) {
    g.bindFramebuffer(F, t.id);
    g.viewport(0, 0, t.colors[0].width, t.colors[0].height);
    if (t.depth) g.enable(g.DEPTH_TEST);
    else g.disable(g.DEPTH_TEST);
  }
  function full(t: Target, p: ReturnType<typeof program>) {
    bind(t);
    p(textures);
    g.drawArrays(g.TRIANGLES, 0, 3);
  }
  function geometry(p: ReturnType<typeof program>) {
    p(textures);
    let left = count;
    for (const chunk of chunks) {
      if (left <= 0) break;
      g.bindVertexArray(chunk.vao);
      g.drawArraysInstanced(
        g.TRIANGLE_STRIP,
        0,
        18,
        Math.min(left, chunk.count),
      );
      left -= chunk.count;
    }
    g.bindVertexArray(null);
  }
  let previous: Float32Array | undefined;
  let phase = 0;
  function configure(width: number, height: number, view: View) {
    const zoom = view.cam.zoom,
      shade = materialPipeline(view);
    const size = previewSize(
      width,
      height,
      devicePixelRatio,
      1,
      4096,
      "motion",
    );
    const w = Math.min(size.width, Math.round(width * 1.25)),
      h = Math.min(size.height, Math.round(height * 1.25));
    canvas.width = Math.min(width, w);
    canvas.height = Math.min(height, h);
    const glass = scene[s.background + 3] === 4;
    const reflect = glass || scene[s.background + 3] <= 1;
    const [mw, mh] = reflect ? reflectionSize(w, h, glass) : [1, 1];
    const pre = target([texture(w, h)], texture(w, h, g.DEPTH_COMPONENT32F));
    const hdr = target(
      [texture(w, h, g.RGBA16F)],
      texture(w, h, g.DEPTH_COMPONENT32F),
    );
    const mirror = target([texture(mw, mh)]),
      temp = target([texture(mw, mh)]);
    const history = [0, 1].map(() =>
      target([texture(w, h), texture(w, h, g.RGBA16F)]),
    );
    textures["1:5"] = pre.depth!;
    textures["1:7"] = pre.colors[0];
    textures["0:1"] = hdr.colors[0];
    textures["0:3"] = hdr.depth!;
    scene[s.size] = w;
    scene[s.size + 1] = h;
    scene[s.pan + 3] = Math.max(1, w / width / devicePixelRatio);
    scene[s.directions + 3 * s.directionsStride + 3] = mw;
    scene[s.directions + 4 * s.directionsStride + 3] = mh;
    const halfX = scene[s.right + 3] * zoom,
      halfY = scene[s.up + 3] * zoom;
    previous = undefined;
    function draw(cam: Camera) {
      for (const [i, offset] of [s.right, s.up, s.eye].entries())
        for (let j = 0; j < 3; j++)
          scene[offset + j] = direction(cam.az, cam.el, i, j);
      scene[s.right + 3] = halfX / cam.zoom;
      scene[s.up + 3] = halfY / cam.zoom;
      scene.set([cam.x, cam.y], s.pan);
      phase = 1 - phase;
      const orbit = orbitUniforms(scene, previous, cam.x, cam.y, w, h, phase);
      previous = orbit.camera;
      for (const [i, data] of [scene, orbit.params].entries()) {
        g.bindBuffer(g.UNIFORM_BUFFER, buffers[i]);
        g.bufferSubData(g.UNIFORM_BUFFER, 0, data);
      }
      if (reflect && cam.el > 0) {
        full(mirror, reflection);
        if (!glass) {
          textures["2:1"] = mirror.colors[0];
          full(temp, horizontal);
          textures["2:1"] = temp.colors[0];
          full(mirror, vertical);
        }
      }
      textures["2:1"] = mirror.colors[0];
      bind(pre);
      g.clear(g.COLOR_BUFFER_BIT | g.DEPTH_BUFFER_BIT);
      geometry(normal);
      // The material shader samples the original prepass depth. Use a separate
      // attachment for early depth rejection to avoid a framebuffer feedback loop.
      g.bindFramebuffer(g.DRAW_FRAMEBUFFER, hdr.id);
      g.blitFramebuffer(0, 0, w, h, 0, 0, w, h, g.DEPTH_BUFFER_BIT, g.NEAREST);
      bind(hdr);
      g.clear(g.COLOR_BUFFER_BIT);
      g.depthMask(false);
      g.depthFunc(g.EQUAL);
      geometry(shade);
      g.depthFunc(g.LESS);
      floor(textures);
      g.drawArrays(g.TRIANGLES, 0, 3);
      g.depthMask(true);
      textures["0:2"] = history[1 - phase].colors[1];
      full(history[phase], resolve);
      g.bindFramebuffer(g.DRAW_FRAMEBUFFER, null);
      g.blitFramebuffer(
        0,
        0,
        w,
        h,
        0,
        canvas.height,
        canvas.width,
        0,
        g.COLOR_BUFFER_BIT,
        g.LINEAR,
      );
      check();
    }
    return {
      draw,
      dispose() {
        for (const t of [pre, hdr, mirror, temp, ...history]) {
          g.deleteFramebuffer(t.id);
          for (const c of t.colors) g.deleteTexture(c.id);
          if (t.depth) g.deleteTexture(t.depth.id);
        }
      },
    };
  }
  return {
    paths,
    update,
    configure,
    get uploaded() {
      return uploaded;
    },
    get chunks() {
      return chunks.length;
    },
    reset() {
      previous = undefined;
    },
  };
}
