import { checkpoints } from "./convergence";
import convergence from "./convergence.wgsl?raw";
import { compileCore, loadRenderCore } from "./core";
import { pngStream } from "./bridge";
import { unpackPixels } from "./png";

import watermarkURL from "../assets/watermark.svg?url";
import { bananaMesh } from "./banana";
import oakURL from "./oak-veneer.webp?url";
import { densityGrid, gridSize } from "./density";
import {
  MotionQuality,
  previewSize,
  wallPrepassHeight,
  autoPngSamples,
  refinementDelay,
} from "./quality";
import studioURL from "./studio.bin?url";

import layouts from "./sceneLayout.json";
import { writeMaterials } from "./sceneUniforms";
import lights from "./studio.json";

import scene from "./scene.wgsl?raw";
import layersShader from "./layers.wgsl?raw";
import normalsShader from "./normals.wgsl?raw";
import shader from "./print.wgsl?raw";
import {
  backgrounds,
  colorMixPreset,
  lightGain,
  useDarkWatermark,
  rgb,
  shaderFeatures,
  type View,
} from "./material";
import { stride, type Model } from "./path";

const { Scene: s, OrbitCamera: orbitLayout } = layouts;

const params = new URLSearchParams(location.search);
function setting(name: string, fallback: number, max: number) {
  const value = Number(params.get(name) ?? fallback);
  return Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : fallback;
}
const normalDebug = Math.max(
  0,
  ["off", "bead", "shell", "confidence", "shading"].indexOf(
    params.get("normal_debug") ?? "off",
  ),
);
const beltVfa = [
  setting("vfa_um", 0, 60) * 0.001,
  params.get("belt_pitch") === "1.5" ? 1.5 : 2,
];
const radius = setting("aaw", 0.75, 2);
const samples = (name: string) =>
  radius ? Math.max(1, Math.round(setting(name, 64, 256))) : 1;
const liveSamples = samples("aa");
export const initialPngSamples =
  !radius || params.has("aaexport") ? samples("aaexport") : 0;
export const samplingEnabled = !!radius;

function lazy<T>(create: () => T) {
  let value: T | undefined;
  return () => (value ??= create());
}

const icon = new Image();
icon.src = watermarkURL;

// Each export has its own canvas. Sample once so the mark stays stable during rotation.
const marks = new WeakMap<CanvasRenderingContext2D, HTMLCanvasElement>();

function drawMark(
  output: CanvasRenderingContext2D,
  size: number,
  inset: number,
) {
  const mark = document.createElement("canvas");
  // Keep the mark on the CPU too. Drawing a GPU-backed mark can clear the PNG on Wayland.
  const ctx = mark.getContext("2d", { willReadFrequently: true })!;
  const font = `600 ${size}px system-ui, sans-serif`;
  ctx.font = font;
  const label = "Rendered with 3D Print Preview";
  const side = Math.max(1, Math.round(1.55 * size));
  const textOffset = size + side;
  const w = textOffset + ctx.measureText(label).width + 0.8 * size;
  const h = 2.25 * size;
  mark.width = Math.ceil(w);
  mark.height = Math.ceil(h);
  ctx.font = font;
  const { width, height } = output.canvas;
  const pixels = output.getImageData(
    width - mark.width - inset,
    height - mark.height - inset,
    mark.width,
    mark.height,
  );
  const dark = useDarkWatermark(pixels.data);
  if (!dark) {
    ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
    ctx.shadowBlur = size * 0.15;
    ctx.shadowOffsetY = size * 0.06;
  }
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  ctx.drawImage(
    icon,
    Math.round(size * 0.5),
    Math.round((h - side) / 2),
    side,
    side,
  );
  ctx.fillText(label, textOffset, h / 2);
  if (dark) {
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = "#202124";
    ctx.fillRect(0, 0, mark.width, mark.height);
  }
  marks.set(output, mark);
  return mark;
}

function markSize(width: number, height: number) {
  return Math.min(
    Math.max(13, Math.round(Math.min(width, height) / 56)),
    width / 23,
    height / 6,
  );
}
function watermark(
  ctx: CanvasRenderingContext2D,
  size = markSize(ctx.canvas.width, ctx.canvas.height),
) {
  const { width, height } = ctx.canvas;
  const inset = Math.round(size);
  const mark = marks.get(ctx) ?? drawMark(ctx, size, inset);
  ctx.save();
  ctx.globalAlpha = 0.32;
  ctx.drawImage(mark, width - mark.width - inset, height - mark.height - inset);
  ctx.restore();
}

function pngCanvas(width: number, height: number) {
  const image = document.createElement("canvas");
  image.width = width;
  image.height = height;
  const ctx = image.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw Error("Canvas unavailable.");
  return ctx;
}
type Tile = ReturnType<
  Awaited<ReturnType<typeof loadRenderCore>>["pngTiles"]
>[number];
async function readPixels(device: GPUDevice, texture: GPUTexture, tile?: Tile) {
  const width = tile?.cols ?? texture.width,
    height = tile?.rows ?? texture.height;
  // Some Chromium compositors return transparent black from drawImage(WebGPU).
  // Queue the copy before the browser presents and discards this texture.
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const cmd = device.createCommandEncoder();
    cmd.copyTextureToBuffer(
      { texture, origin: [tile?.left ?? 0, tile?.top ?? 0] },
      { buffer, bytesPerRow },
      [width, height],
    );
    device.queue.submit([cmd.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    return {
      buffer,
      bytes: new Uint8Array(buffer.getMappedRange()),
      bytesPerRow,
      width,
      height,
      bgra: texture.format === "bgra8unorm",
    };
  } catch (error) {
    buffer.destroy();
    throw error;
  }
}

function pngBands(width: number, height: number, signal?: AbortSignal) {
  const size = markSize(width, height);
  const markTop = height - Math.ceil(2.25 * size) - Math.round(size);
  // Limit each synchronous compression step to 1 MiB except for the mark.
  const stripRows = Math.max(1, Math.floor((1024 * 1024) / (4 * width)));
  type Readback = Awaited<ReturnType<typeof readPixels>>;
  const tiles: Omit<Readback, "buffer">[] = [];
  let stream: ReturnType<typeof pngStream> | undefined;
  let y = 0;
  return {
    async add(device: GPUDevice, texture: GPUTexture, tile?: Tile) {
      const { buffer, ...part } = await readPixels(device, texture, tile);
      try {
        // Hold only one GPU readback buffer. Earlier columns wait in CPU
        // memory until the rightmost tile completes the scanlines.
        if (tile && tile.x + tile.left + tile.cols < width) {
          tiles.push({ ...part, bytes: part.bytes.slice() });
          return;
        }
        tiles.push(part);
        if (!stream) {
          const [module] = await Promise.all([compileCore(), icon.decode()]);
          stream = pngStream(module, width, height);
        }
        const first = y;
        const end = first + part.height;

        let start = performance.now();
        while (y < end) {
          signal?.throwIfAborted();
          // Keep the entire watermark in the final strip, with the original scale.
          const rows =
            y >= markTop ? end - y : Math.min(end - y, markTop - y, stripRows);
          stream.write(rows, (data) => {
            let x = 0;
            for (const t of tiles) {
              const offset = (y - first) * t.bytesPerRow;
              unpackPixels(
                t.bytes.subarray(offset),
                t.bytesPerRow,
                t.bgra,
                { width: t.width, height: rows, data },
                width,
                x,
              );
              x += t.width;
            }
            if (y + rows === height) {
              const ctx = pngCanvas(width, rows);
              ctx.putImageData(new ImageData(data, width, rows), 0, 0);
              watermark(ctx, size);
              data.set(ctx.getImageData(0, 0, width, rows).data);
            }
          });
          y += rows;
          if (y < end && performance.now() - start >= 8) {
            if (
              typeof scheduler !== "undefined" &&
              typeof scheduler.yield === "function"
            )
              await scheduler.yield();
            else await new Promise((resolve) => setTimeout(resolve, 0));
            start = performance.now();
          }
        }
        tiles.length = 0;
      } finally {
        buffer.destroy();
      }
    },
    finish() {
      signal?.throwIfAborted();
      return stream!.finish();
    },
  };
}
async function exportPng(
  device: GPUDevice,
  texture: GPUTexture,
  signal?: AbortSignal,
) {
  const png = pngBands(texture.width, texture.height, signal);
  await png.add(device, texture);
  return png.finish();
}

// 768² columns of 12 packed u32 layers fit in the density grid’s 160³ pairs.
const columnWidth = 768;

async function prepareGPU(
  canvas: HTMLCanvasElement,
  onError: (message: string) => void,
) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter)
    throw Error(
      "WebGPU found no compatible graphics adapter. Check hardware acceleration or try another device.",
    );
  const ctx = canvas.getContext("webgpu");
  if (!ctx)
    throw Error(
      "The browser could not create a WebGPU canvas. Close other graphics tabs and reload.",
    );
  const device = await adapter.requestDevice();
  device.addEventListener(
    "uncapturederror",
    ({ error }) => onError("WebGPU: " + error.message),
    { once: true },
  );
  device.lost.then((info) => {
    if (info.reason !== "destroyed")
      onError("The graphics device disconnected. Reload to try again.");
  });
  const format = navigator.gpu.getPreferredCanvasFormat();
  const canvasUsage =
    GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  ctx.configure({
    device,
    format,
    usage: canvasUsage | GPUTextureUsage.TEXTURE_BINDING,
    alphaMode: "opaque",
  });
  const module = device.createShaderModule({
    code:
      scene +
      shader +
      normalsShader +
      layersShader.replace("COLUMN_WIDTH", columnWidth + "u"),
  });
  const errors = (await module.getCompilationInfo()).messages.filter(
    (x) => x.type === "error",
  );
  if (errors.length)
    throw Error(errors.map((e) => e.lineNum + " " + e.message).join("\n"));
  const uniforms = device.createBuffer({
    size: s.floats * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const [volume, compare] = await Promise.all([
    densityGrid(device, scene, uniforms),
    !params.has("aa") && liveSamples > 4
      ? device.createComputePipelineAsync({
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: convergence }),
            entryPoint: "compare",
          },
        })
      : undefined,
  ]);
  return {
    device,
    ctx,
    format,
    module,
    uniforms,
    volume,
    canvasUsage,
    compare,
  };
}

export async function renderer(
  canvas: HTMLCanvasElement,
  onError: (message: string) => void,
) {
  if (!window.isSecureContext)
    throw Error(
      "WebGPU requires a secure connection. Open this page over trusted HTTPS or localhost.",
    );
  if (!navigator.gpu)
    throw Error(
      "This browser does not expose WebGPU. Open the link directly in an up-to-date browser with WebGPU support.",
    );
  const [
    { device, ctx, format, module, uniforms, volume, canvasUsage, compare },
    packedLighting,
    oakImage,
    renderCore,
  ] = await Promise.all([
    prepareGPU(canvas, onError),
    fetch(studioURL).then((response) => {
      if (!response.ok || !response.body)
        throw Error("Cannot load studio lighting.");
      return new Response(
        response.body.pipeThrough(new DecompressionStream("gzip")),
      ).arrayBuffer();
    }),
    fetch(oakURL)
      .then((response) => response.blob())
      .then((blob) => createImageBitmap(blob)),
    loadRenderCore(),
  ]);
  const probe = renderCore.unpackLighting(new Uint8Array(packedLighting));
  const layout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: {},
      },
    ],
  });
  const group = device.createBindGroup({
    layout,
    entries: [{ binding: 0, resource: { buffer: uniforms } }],
  });
  const oak = device.createTexture({
    size: [1024, 1024],
    mipLevelCount: 11,
    format: "rgba8unorm-srgb",
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT,
  });
  let bitmap = oakImage;
  for (let mipLevel = 0; mipLevel <= 10; mipLevel++) {
    const size = 1024 >> mipLevel;
    device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: oak, mipLevel },
      [size, size],
    );
    const previous = bitmap;
    if (size > 1)
      bitmap = await createImageBitmap(previous, {
        resizeWidth: size / 2,
        resizeHeight: size / 2,
        resizeQuality: "high",
      });
    previous.close();
  }
  let offset = 0;
  function texture(
    width: number,
    height: number,
    layers: number,
    levels: number,
  ) {
    const t = device.createTexture({
      size: [width, height, layers],
      format: "rgba16float",
      mipLevelCount: levels,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    for (let i = 0; i < levels; i++) {
      const w = width >> i,
        h = height >> i;
      device.queue.writeTexture(
        { texture: t, mipLevel: i },
        probe,
        { offset, bytesPerRow: w * 8, rowsPerImage: h },
        [w, h, layers],
      );
      offset += w * h * layers * 8;
    }
    return t.createView();
  }
  const probes = lights.map(() => ({
    irradiance: texture(64, 32, 5, 1),
    environment: texture(512, 256, 1, 7),
  }));
  const sampler = device.createSampler({
    addressModeU: "repeat",
    magFilter: "linear",
    minFilter: "linear",
    mipmapFilter: "linear",
  });
  const lighting = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        texture: { viewDimension: "2d-array" },
        visibility: GPUShaderStage.FRAGMENT,
      },
      { binding: 1, texture: {}, visibility: GPUShaderStage.FRAGMENT },
      { binding: 2, sampler: {}, visibility: GPUShaderStage.FRAGMENT },
      {
        binding: 8,
        texture: { viewDimension: "3d" },
        visibility: GPUShaderStage.FRAGMENT,
      },
      {
        binding: 3,
        texture: { viewDimension: "3d" },
        visibility: GPUShaderStage.FRAGMENT,
      },
      {
        binding: 9,
        buffer: { type: "read-only-storage" },
        visibility: GPUShaderStage.FRAGMENT,
      },
      { binding: 7, texture: {}, visibility: GPUShaderStage.FRAGMENT },
      { binding: 6, texture: {}, visibility: GPUShaderStage.FRAGMENT },
      { binding: 4, sampler: {}, visibility: GPUShaderStage.FRAGMENT },
      {
        binding: 5,
        texture: { sampleType: "depth" },
        visibility: GPUShaderStage.FRAGMENT,
      },
    ],
  });

  let normals: GPUTexture,
    cameraDepth: GPUTexture,
    lightGroups: GPUBindGroup[] = [],
    shadowLight = -1,
    transmissionKey = "",
    volumeKey = "";
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [layout, lighting],
  });
  const attributes: GPUVertexAttribute[] = [
    "float32x3",
    "float32x3",
    "float32x2",
    "float32",
    "float32x2",
    "float32x2",
    "float32x2",
  ].map((f, i) => ({
    shaderLocation: i,
    format: f as GPUVertexFormat,
    offset: [0, 12, 24, 32, 36, 44, 52][i],
  }));
  const vertex: GPUVertexState = {
    module,
    entryPoint: "path",
    buffers: [{ arrayStride: stride * 4, stepMode: "instance", attributes }],
  };
  const primitive: GPUPrimitiveState = { topology: "triangle-strip" };
  const roofResources = lazy(() => {
    const roofPipeline = device.createRenderPipeline({
      layout: "auto",
      primitive,
      vertex: { ...vertex, entryPoint: "footprint" },
      fragment: {
        module,
        entryPoint: "storeLayer",
        targets: [{ format: "r8unorm", writeMask: 0 }],
      },
    });
    const roofGroup = device.createBindGroup({
      layout: roofPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 1, resource: { buffer: volume.scratch } },
      ],
    });
    const roofTarget = device
      .createTexture({
        size: [columnWidth, columnWidth],
        format: "r8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      })
      .createView();
    return { roofTarget, roofPipeline, roofGroup };
  });
  let columnsReady = false;
  const depthStencil: GPUDepthStencilState = {
    format: "depth24plus-stencil8",
    depthWriteEnabled: true,
    depthCompare: "less",
  };
  const surfacePass = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex,
    fragment: {
      module,
      entryPoint: "surfaceNormal",
      targets: [{ format: "rgba8unorm" }],
    },
    primitive,
    depthStencil,
  });
  const groundLayout = device.createBindGroupLayout({
    entries: [0, 1].map((binding) => ({
      binding,
      texture: {},
      visibility: GPUShaderStage.FRAGMENT,
    })),
  });
  const surfaceLayout = device.createPipelineLayout({
    bindGroupLayouts: [layout, lighting, groundLayout],
  });

  const surfacePipeline: GPURenderPipelineDescriptor = {
    layout: surfaceLayout,
    vertex,
    primitive,
    depthStencil,
    fragment: {
      module,
      entryPoint: "shade",
      targets: [{ format: "rgba16float" }],
    },
    multisample: { count: 4 },
  };
  // The single-sample normal pass cannot resolve visibility at MSAA edges.
  const pathDepth = device.createRenderPipeline({
    ...surfacePipeline,
    fragment: {
      module,
      entryPoint: "surfaceNormal",
      targets: [{ format: "rgba16float", writeMask: 0 }],
    },
  });
  // At equal depth preserve the first strand, as with the original less test.
  const firstSample: GPUStencilFaceState = {
    compare: "equal",
    passOp: "increment-clamp",
  };
  const pathDescriptor: GPURenderPipelineDescriptor = {
    ...surfacePipeline,
    depthStencil: {
      ...depthStencil,
      depthCompare: "equal",
      depthWriteEnabled: false,
      stencilFront: firstSample,
      stencilBack: firstSample,
    },
  };
  const mobile = matchMedia("(pointer: coarse)").matches;
  function pipelineSlot(descriptor: GPURenderPipelineDescriptor) {
    let pipeline: GPURenderPipeline | undefined;
    let compiling = false;
    return {
      get: () => (pipeline ??= device.createRenderPipeline(descriptor)),
      get compiling() {
        return compiling;
      },
      prepare: lazy(async () => {
        if (pipeline) return;
        compiling = true;
        try {
          pipeline = await device.createRenderPipelineAsync(descriptor);
        } catch {
          // Fall back to synchronous creation on devices that reject async compilation.
        } finally {
          compiling = false;
        }
      }),
    };
  }
  const pathsByEffect = new Map<string, ReturnType<typeof pipelineSlot>>();
  function materialPipeline(view: View, temporal: boolean) {
    const constants = shaderFeatures(view.materials, view.blend);
    const key = Number(temporal) + Object.values(constants).join("");
    let pipeline = pathsByEffect.get(key);
    if (!pipeline) {
      pipeline = pipelineSlot({
        ...pathDescriptor,
        label: "Filament " + key,
        multisample: { count: temporal ? 1 : 4 },
        fragment: { ...pathDescriptor.fragment!, constants },
      });
      pathsByEffect.set(key, pipeline);
    }
    return pipeline;
  }
  const peel = lazy(() =>
    device.createRenderPipeline({
      ...surfacePipeline,
      primitive: { topology: "triangle-list" },
      vertex: {
        module,
        entryPoint: "banana",
        buffers: [{ arrayStride: 24, attributes: attributes.slice(0, 2) }],
      },
    }),
  );
  const floors = [4, 1].map((count) =>
    pipelineSlot({
      layout: surfaceLayout,
      vertex: { module, entryPoint: "screen" },
      primitive,
      depthStencil: { ...depthStencil, depthWriteEnabled: false },
      fragment: {
        module,
        entryPoint: "floorColor",
        targets: [{ format: "rgba16float" }],
      },
      multisample: { count },
    }),
  );
  const displayLayout = device.createBindGroupLayout({
    entries: [{ binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} }],
  });
  const displayPipeline = (entryPoint: string) =>
    device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [displayLayout],
      }),
      vertex: { module, entryPoint: "screen" },
      primitive,
      fragment: { module, entryPoint, targets: [{ format }] },
    });
  const display = displayPipeline(normalDebug ? "normalDisplay" : "display");

  const blend: GPUBlendComponent = {
    srcFactor: "constant",
    dstFactor: "one-minus-constant",
  };
  const accumulate = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [displayLayout] }),
    vertex: { module, entryPoint: "screen" },
    primitive,
    fragment: {
      module,
      entryPoint: "copyFrame",
      targets: [
        { format: "rgba16float", blend: { color: blend, alpha: blend } },
      ],
    },
  });
  let refining = false;
  let previewSamples = 0;
  let generation = 0,
    wasMoving = false;
  let average: GPUTexture | undefined, averageGroup: GPUBindGroup | undefined;
  function sampleTarget(width: number, height: number) {
    return device.createTexture({
      size: [width, height],
      format: "rgba16float",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    });
  }
  function resetSamples(completed = 0) {
    generation++;
    refining = false;
    previewSamples = completed;
    average?.destroy();
    average = undefined;
    averageGroup = undefined;
  }
  const orbit = pipelineSlot({
    layout: "auto",
    vertex: { module, entryPoint: "screen" },
    primitive,
    fragment: {
      module,
      entryPoint: "resolveOrbit",
      targets: [{ format }, { format: "rgba16float" }],
    },
  });
  const motionPipelines = mobile
    ? Promise.all([orbit.prepare(), floors[1].prepare()])
    : undefined;
  let preparing: Promise<void> | undefined;
  const previousCamera = device.createBuffer({
    size: orbitLayout.floats * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const linearSampler = device.createSampler({
    minFilter: "linear",
    magFilter: "linear",
  });
  let history: { texture: GPUTexture; group: GPUBindGroup }[] = [];
  let previous: Float32Array | undefined;
  let phase = 0;
  let cutout: GPURenderPipeline | undefined;
  let hdr: GPUTexture, displayGroup: GPUBindGroup;
  const floorLight = device.createRenderPipeline({
    layout: pipelineLayout,
    vertex: { module, entryPoint: "screen" },
    primitive,
    fragment: {
      module,
      entryPoint: "floorLight",
      targets: [{ format: "rgba8unorm" }],
    },
  });
  const mirror = lazy(() =>
    device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module, entryPoint: "screen" },
      primitive,
      fragment: {
        module,
        entryPoint: "reflectionColor",
        targets: [{ format: "rgba8unorm" }],
      },
    }),
  );
  const blurPipelines = lazy(() =>
    [0, 1].map((verticalBlur) =>
      device.createRenderPipeline({
        layout: surfaceLayout,
        vertex: { module, entryPoint: "screen" },
        primitive,
        fragment: {
          module,
          entryPoint: "blurReflection",
          constants: { verticalBlur },
          targets: [{ format: "rgba8unorm" }],
        },
      }),
    ),
  );
  const imageTarget = (width: number, height: number) =>
    device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
  // Keep the shadow map in model space so camera moves reuse it.
  const shadowMap = imageTarget(gridSize * 3, gridSize * 3);
  function groundBindings(texture: GPUTexture) {
    return device.createBindGroup({
      layout: groundLayout,
      entries: [shadowMap, texture].map((tex, binding) => ({
        binding,
        resource: tex.createView(),
      })),
    });
  }
  let reflection: GPUTexture, groundGroup: GPUBindGroup;
  let scratch: GPUTexture, scratchGroup: GPUBindGroup;
  let depth: GPUTexture, msaa: GPUTexture;
  let buffers: GPUBuffer[] = [],
    model: Model;
  function upload(data: Float32Array | Uint16Array) {
    const b = device.createBuffer({
      size: data.byteLength,
      usage:
        data instanceof Uint16Array
          ? GPUBufferUsage.INDEX
          : GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
      mappedAtCreation: true,
    });
    new Uint8Array(b.getMappedRange()).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
    b.unmap();
    return b;
  }
  const bananaResources = lazy(() => {
    const mesh = bananaMesh();
    return {
      ...mesh,
      vertices: upload(mesh.vertices),
      indices: upload(mesh.indices),
      mass: upload(mesh.mass),
    };
  });
  // Keep one uploaded file while browsing demos. Returning to it needs no
  // disk read, parsing, or second GPU upload.
  let fileBuffers: { model: Model; buffers: GPUBuffer[] } | undefined;
  function discardFile() {
    fileBuffers?.buffers.forEach((b) => b.destroy());
    fileBuffers = undefined;
  }
  function load(m: Model, demo = false) {
    if (buffers !== fileBuffers?.buffers) buffers.forEach((b) => b.destroy());
    if (!demo && fileBuffers?.model !== m) discardFile();
    resetSamples();
    model = m;
    volumeKey = "";
    quality = new MotionQuality(mobile);
    lastView = undefined;
    previous = undefined;
    buffers =
      fileBuffers?.model === m ? fileBuffers.buffers : m.chunks.map(upload);
    if (!demo) fileBuffers = { model: m, buffers };
    m.chunks = [];
  }
  let quality = new MotionQuality(mobile),
    pending: Promise<void> | undefined,
    lastView: View | undefined;
  function exportTarget(
    size: { width: number; height: number } | undefined,
    transparent = false,
  ) {
    const { width, height } = size ?? canvas;
    const surface = Object.assign(document.createElement("canvas"), {
      width,
      height,
    });
    const context = surface.getContext("webgpu");
    if (!context) throw Error("Canvas unavailable.");
    context.configure({
      usage: canvasUsage,
      device,
      format,
      alphaMode: transparent ? "premultiplied" : "opaque",
    });
    return {
      transparent,
      size,
      surface,
      context,
      clientWidth: canvas.clientWidth,
      clientHeight: canvas.clientHeight,
    };
  }

  type Progress = {
    samples: number;
    signal: AbortSignal;
    update: (fraction: number) => void;
  };
  async function tiledPng(
    v: View,
    size: { width: number; height: number },
    transparent: boolean,
    progress: Progress,
  ) {
    const { width, height } = size;
    const tiles = renderCore.pngTiles(width, height);
    const image = pngBands(width, height, progress.signal);
    const target = exportTarget(
      { width: tiles[0].w, height: tiles[0].h },
      transparent,
    );
    let total = progress.samples || 64;
    const start = performance.now();
    try {
      for (const [i, tile] of tiles.entries()) {
        const output = { ...target, size, tile };
        let id = generation;
        for (let sample = 0; sample < total; sample++) {
          if (
            sample &&
            (sample % 4 === 0 || (sample === 2 && !i && !progress.samples))
          ) {
            await device.queue.onSubmittedWorkDone();
            if (!i && sample === 2 && !progress.samples)
              total = autoPngSamples(
                (performance.now() - start) * tiles.length,
              );
          }
          progress.signal.throwIfAborted();
          if (id !== generation || !frame(v, false, output, sample, total))
            throw Error("Export interrupted");
          id = generation;
          progress.update((i + (sample + 1) / total) / tiles.length);
        }
        await image.add(device, target.context.getCurrentTexture(), tile);
        if (id !== generation) throw Error("Export interrupted");
      }
      return image.finish();
    } finally {
      target.context.unconfigure();
      resetSamples();
    }
  }
  type Target =
    | boolean
    | (ReturnType<typeof exportTarget> & {
        output?: CanvasRenderingContext2D;
        tile?: Tile;
      });
  function draw(
    v: View,
    moving = false,
    exporting: Target = false,
    progress?: Progress,
  ) {
    const pngSamples = progress?.samples ?? initialPngSamples;
    const cached = v === lastView ? previewSamples : 0;
    // WebGPU discards presented canvas contents. Resolve the cached HDR frame again.
    if (
      exporting === true &&
      (pngSamples ? cached === pngSamples : cached >= 16)
    ) {
      const cmd = device.createCommandEncoder();
      const pass = cmd.beginRenderPass({
        colorAttachments: [
          {
            view: ctx.getCurrentTexture().createView(),
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(display);
      pass.setBindGroup(0, averageGroup ?? displayGroup);
      pass.draw(3);
      pass.end();
      device.queue.submit([cmd.finish()]);
      return exportPng(device, ctx.getCurrentTexture(), progress?.signal);
    }
    const png =
      exporting && (typeof exporting === "boolean" || !exporting.output);
    const auto = png && !pngSamples;
    let total = png ? pngSamples || 64 : moving || exporting ? 1 : liveSamples;
    const start = performance.now();
    if (!frame(v, moving, exporting, 0, total)) return;
    const id = generation;
    let check: ReturnType<typeof checkpoints> | undefined;
    let completed = 0;
    let sampleStart = start;
    async function refine() {
      for (let sample = 1; sample < total; sample++) {
        // Bound GPU backlog so input and export cancellation stay responsive.
        let split = false;
        if (!png || (auto && sample === 2) || sample % 4 === 0) {
          if (!png && compare && sample === 2)
            check = checkpoints(device, compare, ctx.getCurrentTexture());
          if (check && [4, 8, 16, 32].includes(sample)) {
            const more = await check.needsMore(
              ctx.getCurrentTexture(),
              sample < 32,
            );
            if (id !== generation) return;
            if (!more) break;
            if (sample === 32) {
              check.destroy();
              check = undefined;
            }
          } else await device.queue.onSubmittedWorkDone();
          if (id !== generation) return;
          if (png) {
            if (auto && sample === 2)
              total = autoPngSamples(performance.now() - start);
            progress?.update(sample / total);
          } else {
            const now = performance.now();
            split = now - sampleStart > 1000 / 60;
            const delay = refinementDelay(sample, now - start);
            if (delay)
              await new Promise((resolve) => setTimeout(resolve, delay));
            // The GPU completion already yields to input. Only wait for paint
            // when the page is hidden so background tabs stop refining.
            if (document.hidden) await new Promise(requestAnimationFrame);
          }
        }
        progress?.signal.throwIfAborted();
        if (id !== generation) return;
        sampleStart = performance.now();
        const drawn = frame(v, moving, exporting, sample, total, split);
        if (!drawn || (split && !(await drawn))) return;
      }
      if (!png) {
        // Preserve the actual preview for matching PNG requests after cleanup.
        const cmd = device.createCommandEncoder();
        cmd.copyTextureToTexture({ texture: average! }, { texture: hdr }, [
          hdr.width,
          hdr.height,
        ]);
        device.queue.submit([cmd.finish()]);
        completed = previewSamples;
      }
      if (png) {
        progress?.update(1);
        return exportPng(
          device,
          (typeof exporting === "object"
            ? exporting.context
            : ctx
          ).getCurrentTexture(),
          progress?.signal,
        );
      }
    }
    if (total === 1 && !png) return;
    refining = !png;
    const result = refine().finally(() => {
      check?.destroy();
      if (generation === id) resetSamples(completed);
    });
    if (png)
      return result.then((blob) => {
        if (!blob) throw Error("Export interrupted");
        return blob;
      });
    result.catch((error) => onError(String(error)));
  }
  function frame(
    v: View,
    moving = false,
    exporting: Target,
    sample: number,
    total: number,
    split = false,
  ) {
    if (!model || (moving && pending)) return;
    const offscreen = typeof exporting === "object" ? exporting : null;
    const transparent = offscreen?.transparent;
    const { clientWidth: w, clientHeight: h } = offscreen ?? canvas;
    if (!w || !h) return;
    const start = performance.now();
    // The material variant is known only once the model's first view arrives.
    if (motionPipelines && !lastView && !moving && !exporting && !sample) {
      const ready = Promise.all([
        motionPipelines,
        materialPipeline(v, true).prepare(),
      ]).then(() => {
        if (preparing === ready) preparing = undefined;
      });
      preparing = ready;
    }
    const motion = quality.settings(moving);
    const size = previewSize(
      w,
      h,
      devicePixelRatio,
      motion.scale,
      device.limits.maxTextureDimension2D,
    );
    const { width, height } = offscreen?.surface ?? size;
    if (
      !sample &&
      !exporting &&
      (moving || previewSamples > 0) &&
      moving === wasMoving &&
      !previous &&
      v === lastView &&
      width === canvas.width &&
      height === canvas.height
    )
      return;
    // The banana has its own geometry outside the camera depth prepass.
    let temporal = false;
    if (
      !normalDebug &&
      motion.prepareTemporal &&
      !exporting &&
      !v.banana &&
      lastView &&
      v.cam !== lastView.cam
    ) {
      // Prepare during reduced-resolution motion. Keep drawing until this material is ready.
      const material = materialPipeline(v, true);
      void orbit.prepare();
      void floors[1].prepare();
      void material.prepare();
      temporal =
        motion.temporal &&
        !orbit.compiling &&
        !floors[1].compiling &&
        !material.compiling;
    }
    if (
      !temporal ||
      !lastView ||
      lastView.materials !== v.materials ||
      lastView.blend !== v.blend ||
      lastView.layer !== v.layer ||
      lastView.hidden !== v.hidden ||
      lastView.bg !== v.bg ||
      lastView.customColor !== v.customColor ||
      lastView.light !== v.light ||
      lastView.intensity !== v.intensity ||
      lastView.temperature !== v.temperature ||
      lastView.cam.zoom !== v.cam.zoom
    )
      previous = undefined;

    if (!sample) {
      resetSamples();
    } else if (hdr.width !== width || hdr.height !== height) {
      lastView = undefined;
      return;
    }
    wasMoving = moving;
    lastView = exporting ? undefined : v;
    if (!offscreen && (width !== canvas.width || height !== canvas.height)) {
      canvas.width = width;
      canvas.height = height;
    }
    // Temporal reprojection shares the depth attachment with the shading pass.
    const sampleWalls =
      !temporal &&
      v.blend &&
      model.tools.length > 1 &&
      !model.sublayers &&
      v.materials.some((m) => m.preset === colorMixPreset);
    const preHeight = sampleWalls
      ? wallPrepassHeight(width, height, device.limits.maxTextureDimension2D)
      : height;
    const resized = !depth || depth.width !== width || depth.height !== height;
    if (resized) {
      msaa?.destroy();
      depth?.destroy();
      const target = (format: GPUTextureFormat) =>
        device.createTexture({
          size: [width, height],
          sampleCount: 4,
          format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
      depth = target(depthStencil.format);
      msaa = target("rgba16float");
      hdr?.destroy();
      hdr = sampleTarget(width, height);
      displayGroup = device.createBindGroup({
        layout: displayLayout,
        entries: [{ binding: 1, resource: hdr.createView() }],
      });
    }
    if (resized || cameraDepth.height !== preHeight) {
      previous = undefined;
      history.forEach(({ texture }) => texture.destroy());
      history = [];
      normals?.destroy();
      normals = imageTarget(width, preHeight);
      cameraDepth?.destroy();
      cameraDepth = device.createTexture({
        size: [width, preHeight],
        format: depthStencil.format,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      lightGroups = probes.map(({ irradiance, environment }) =>
        device.createBindGroup({
          layout: lighting,
          entries: [
            irradiance,
            environment,
            sampler,
            volume.view,
            volume.sampler,
            cameraDepth.createView({ aspect: "depth-only" }),
            oak.createView(),
            normals.createView(),
            volume.transmission,
            { buffer: volume.scratch },
          ].map((resource, binding) => ({ resource, binding })),
        }),
      );
    }
    const lightGroup = lightGroups[v.light];
    const { directions, floorRGB, softness } = lights[v.light];
    const surface = backgrounds[v.bg].floor;
    const glass = surface === "glass";
    const reflect =
      !transparent &&
      v.cam.el > 0 &&
      (glass || surface === "paper" || surface === "flat");
    const fullWidth = offscreen?.size?.width ?? width,
      fullHeight = offscreen?.size?.height ?? height;
    const divisor = Math.max(
      glass ? 4 : 8,
      Math.max(fullWidth, fullHeight) / (glass ? 480 : 240),
    );
    const rw = reflect ? Math.ceil(fullWidth / divisor) : 1,
      rh = reflect ? Math.ceil(fullHeight / divisor) : 1;
    if (!reflection || reflection.width !== rw || reflection.height !== rh) {
      reflection?.destroy();
      reflection = imageTarget(rw, rh);
      groundGroup = groundBindings(reflection);
      scratch?.destroy();
      scratch = imageTarget(rw, rh);
      scratchGroup = groundBindings(scratch);
    }
    const { layers } = model;
    const low = [...model.low],
      high = [...model.high];
    const banana = v.banana ? bananaResources() : undefined;
    const placement = banana
      ? [
          high[0] + 6 - banana.low[0],
          (low[1] + high[1] - banana.low[1] - banana.high[1]) / 2,
          low[2] - banana.low[2],
        ]
      : [0, 0, 0];
    if (banana) {
      for (let i = 0; i < 3; i++) {
        low[i] = Math.min(low[i], placement[i] + banana.low[i]);
        high[i] = Math.max(high[i], placement[i] + banana.high[i]);
      }
    }
    const sides = 8;
    const u = new Float32Array(s.floats);
    const useColumns = v.blend && model.tools.length > 1;
    const { x, y } = renderCore.writeCamera(
      u,
      v.cam,
      low,
      high,
      w,
      h,
      gridSize,
      useColumns ? columnWidth : 0,
      offscreen?.size,
    );
    if (model.beadProfile) u.set(model.beadProfile, s.beadProfile);
    u.set(placement, s.banana);

    u.set([softness, ...lightGain(v)], s.light);
    u.set(lights[v.light].floorRays, s.floorRays);
    u.set(beltVfa, s.beltVfa);
    u[s.normalDebug] = normalDebug;
    u[s.pan + 2] = v.hidden;
    u[s.pan + 3] = offscreen?.size ? 1 : size.displayScale;
    u.set(
      [
        ...rgb(backgrounds[v.bg].color ?? v.customColor),
        { flat: 0, paper: 1, mat: 2, oak: 3, glass: 4, stone: 5 }[surface],
      ],
      s.background,
    );
    u.set([width, height], s.size);
    if (offscreen?.tile)
      u.set(
        [offscreen.tile.x, offscreen.tile.y, fullWidth, fullHeight],
        s.tile,
      );
    const extras = [...floorRGB, rw, rh];
    for (let i = 0; i < s.directionsCount; i++) {
      const offset = s.directions + i * s.directionsStride;
      u.set(directions.slice(3 * i, 3 * i + 3), offset);
      u[offset + 3] = extras[i];
    }
    const transmitting = writeMaterials(u, model, v, renderCore);
    if (temporal) {
      if (!history.length) {
        const frames = [0, 1].map(() =>
          device.createTexture({
            size: [width, height],
            format: "rgba16float",
            usage:
              GPUTextureUsage.RENDER_ATTACHMENT |
              GPUTextureUsage.TEXTURE_BINDING,
          }),
        );
        history = frames.map((texture, i) => ({
          texture,
          group: device.createBindGroup({
            layout: orbit.get().getBindGroupLayout(0),
            entries: [
              { buffer: uniforms },
              hdr.createView(),
              frames[1 - i].createView(),
              cameraDepth.createView({ aspect: "depth-only" }),
              linearSampler,
              { buffer: previousCamera },
            ].map((resource, binding) => ({ resource, binding })),
          }),
        }));
      }
      phase = 1 - phase;
      const camera = new Float32Array(orbitLayout.floats);
      for (const axis of ["right", "up", "eye"] as const)
        camera.set(u.subarray(s[axis], s[axis] + 4), orbitLayout[axis]);
      camera.set([x, y], orbitLayout.pans);
      const params = previous ?? new Float32Array(orbitLayout.floats);
      params.set([x, y], orbitLayout.pans + 2);
      device.queue.writeBuffer(previousCamera, 0, params);
      previous = camera;
      // Keep the subpixel shift small to preserve fine filament texture.
      const offset = phase ? 0.25 : -0.25;
      u[s.pan] += offset / width;
      u[s.pan + 1] += offset / height;
    }

    if (sample) {
      const jx = renderCore.jitter(sample, radius, false);
      const jy = renderCore.jitter(sample, radius, true);
      u[s.pan] += (2 * jx) / fullWidth;
      u[s.pan + 1] -= (2 * jy) / fullHeight;
    }
    device.queue.writeBuffer(uniforms, 0, u);
    const cmd = device.createCommandEncoder();

    // Keep the first draw unchanged. Save it only if a second sample is needed.
    if (sample === 1) {
      average = sampleTarget(width, height);
      averageGroup = device.createBindGroup({
        layout: displayLayout,
        entries: [{ binding: 1, resource: average.createView() }],
      });
      cmd.copyTextureToTexture({ texture: hdr }, { texture: average }, [
        width,
        height,
      ]);
    }
    const left = layers[v.layer - 1] ?? layers.at(-1)!;
    let remaining = left;
    const counts = buffers.map((buffer) => {
      const n = buffer.size / (4 * stride);

      const count = Math.min(remaining, n);
      remaining -= count;
      return count;
    });
    function paths(pass: GPURenderPassEncoder, vertices = (sides + 1) * 2) {
      counts.forEach((count, i) => {
        if (count > 0) {
          pass.setVertexBuffer(0, buffers[i]);
          pass.draw(vertices, count);
        }
      });
    }
    const key = [left, v.hidden, v.banana].join("/");
    if (volumeKey !== key) {
      if (banana)
        volume.rebuild(
          cmd,
          [...buffers, banana.mass],
          [...counts, banana.mass.size / (4 * stride)],
        );
      else volume.rebuild(cmd, buffers, counts);
      transmissionKey = "";
      shadowLight = -1;
      volumeKey = key;
      columnsReady = false;
    }
    if (useColumns && !columnsReady) {
      const { roofTarget, roofPipeline, roofGroup } = roofResources();
      cmd.clearBuffer(volume.scratch);
      const roof = cmd.beginRenderPass({
        colorAttachments: [
          { view: roofTarget, loadOp: "clear", storeOp: "discard" },
        ],
      });
      roof.setPipeline(roofPipeline);
      roof.setBindGroup(0, roofGroup);
      paths(roof, 4);
      roof.end();
      columnsReady = true;
    }
    const dyeKey = transmitting
      ? v.materials
          .map((m) => (m.clear ? m.color + "/" + m.clear : ""))
          .join(",")
      : "";
    if (transmissionKey !== dyeKey) {
      if (transmitting) volume.fillTransmission(cmd);
      transmissionKey = dyeKey;
      shadowLight = -1;
    }
    if (shadowLight !== v.light) {
      const bake = cmd.beginRenderPass({
        colorAttachments: [
          { view: shadowMap.createView(), loadOp: "clear", storeOp: "store" },
        ],
      });
      bake.setPipeline(floorLight);
      bake.setBindGroup(0, group);
      bake.setBindGroup(1, lightGroup);
      bake.draw(3);
      bake.end();
      shadowLight = v.light;
    }
    if (reflect) {
      const reflected = cmd.beginRenderPass({
        colorAttachments: [
          { view: reflection.createView(), loadOp: "clear", storeOp: "store" },
        ],
      });
      reflected.setPipeline(mirror());
      reflected.setBindGroup(0, group);
      reflected.setBindGroup(1, lightGroup);
      reflected.draw(3);
      reflected.end();
      if (!glass) {
        // First write the horizontal pass to scratch, then filter back into the mirror.
        for (const [axis, pipeline] of blurPipelines().entries()) {
          const target = axis === 0 ? scratch : reflection;
          const blur = cmd.beginRenderPass({
            colorAttachments: [
              { view: target.createView(), loadOp: "clear", storeOp: "store" },
            ],
          });
          blur.setPipeline(pipeline);
          blur.setBindGroup(0, group);
          blur.setBindGroup(1, lightGroup);
          blur.setBindGroup(2, axis === 0 ? groundGroup : scratchGroup);
          blur.draw(3);
          blur.end();
        }
      }
    }
    const prepass = cmd.beginRenderPass({
      colorAttachments: [
        { view: normals.createView(), loadOp: "clear", storeOp: "store" },
      ],
      depthStencilAttachment: {
        view: cameraDepth.createView(),
        stencilReadOnly: true,
        depthClearValue: 1,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    prepass.setPipeline(surfacePass);
    prepass.setBindGroup(0, group);
    paths(prepass);
    prepass.end();
    if (!split) return shade(cmd);

    // Let input discard the expensive shading pass while the depth pass runs.
    const id = generation;
    device.queue.submit([cmd.finish()]);
    return device.queue.onSubmittedWorkDone().then(() => {
      if (generation !== id) return false;
      return shade(device.createCommandEncoder());
    });

    function shade(cmd: GPUCommandEncoder) {
      const pass = cmd.beginRenderPass({
        colorAttachments: [
          {
            view: (temporal ? hdr : msaa).createView(),
            resolveTarget: temporal ? undefined : hdr.createView(),
            loadOp: "clear",
            storeOp: temporal ? "store" : "discard",
          },
        ],
        depthStencilAttachment: {
          // Reuse the normal pass depth instead of rasterizing every strand again.
          ...(temporal
            ? { view: cameraDepth.createView(), depthReadOnly: true }
            : {
                view: depth.createView(),
                depthClearValue: 1,
                depthLoadOp: "clear" as const,
                depthStoreOp: "discard" as const,
              }),
          stencilClearValue: 0,
          stencilLoadOp: "clear",
          stencilStoreOp: "discard",
        },
      });
      pass.setBindGroup(0, group);
      pass.setBindGroup(1, lightGroup);
      pass.setBindGroup(2, groundGroup);
      if (!temporal) {
        pass.setPipeline(pathDepth);
        paths(pass);
      }
      pass.setPipeline(materialPipeline(v, temporal).get());
      paths(pass);
      if (banana) {
        pass.setPipeline(peel());
        pass.setVertexBuffer(0, banana.vertices);
        pass.setIndexBuffer(banana.indices, "uint16");
        pass.drawIndexed(banana.indices.size / 2);
      }
      if (!normalDebug && !transparent) {
        pass.setPipeline(floors[Number(temporal)].get());
        pass.draw(3);
      }
      pass.end();

      if (sample) {
        // Blend linear HDR and coverage together before tone mapping.
        const mix = cmd.beginRenderPass({
          colorAttachments: [
            {
              view: average!.createView(),
              loadOp: "load",
              storeOp: "store",
            },
          ],
        });
        const weight = renderCore.sampleWeight(sample);
        mix.setPipeline(accumulate);
        mix.setBindGroup(0, displayGroup);
        mix.setBlendConstant([weight, weight, weight, weight]);
        mix.draw(3);
        mix.end();
      }
      if (exporting && sample + 1 < total) {
        device.queue.submit([cmd.finish()]);
        return true;
      }
      const target = (offscreen?.context ?? ctx)
        .getCurrentTexture()
        .createView();
      const attachments: GPURenderPassColorAttachment[] = [
        { view: target, loadOp: "clear", storeOp: "store" },
      ];
      let resolveGroup = averageGroup ?? displayGroup;
      if (temporal) {
        attachments.push({
          view: history[phase].texture.createView(),
          loadOp: "clear",
          storeOp: "store",
        });
        resolveGroup = history[phase].group;
      }
      const output = cmd.beginRenderPass({ colorAttachments: attachments });
      output.setPipeline(
        temporal
          ? orbit.get()
          : transparent && !normalDebug
            ? (cutout ??= displayPipeline("cutout"))
            : display,
      );
      output.setBindGroup(0, resolveGroup);
      output.draw(3);
      output.end();
      device.queue.submit([cmd.finish()]);
      if (!moving && !exporting) previewSamples = sample + 1;
      if (moving) {
        const measurement = quality;
        pending = device.queue.onSubmittedWorkDone().then(
          () => {
            pending = undefined;
            measurement.sample(start, performance.now() - start);
          },
          (error) => onError("WebGPU submission failed. " + String(error)),
        );
      }
      if (offscreen?.output) {
        offscreen.output.drawImage(offscreen.surface, 0, 0);
        watermark(offscreen.output);
      }
      return true;
    }
  }
  return {
    fitZoom: renderCore.fitZoom,
    stopRefinement() {
      if (!refining) return;
      // Keep the camera for the first orbit frame. Zero samples let a tap restart refinement.
      resetSamples();
    },
    get pending() {
      return pending ?? preparing;
    },
    load,
    discardFile,
    draw,
    exportTarget,
    tiledPng,
    prepareWatermark: () => icon.decode(),
    destroy: () => {
      resetSamples();
      device.destroy();
    },
  };
}
