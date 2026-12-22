import { densityLayout } from "./pathLayout";
import {
  type Grade,
  benchmarkScene,
  benchmarkSize,
  measure,
  hardwareGrade,
} from "./benchmark";
import { checkpoints } from "./convergence";
import convergence from "./convergence.wgsl?raw";
import { compileCore, loadRenderCore } from "./core";
import { pngStream } from "./bridge";
import { emptyPng, PngExportError, unpackPixels } from "./png";

import { markSize, watermark, pngCanvas, prepareWatermark } from "./watermark";
import type { ExportProgress } from "./PreviewExport";
import { bananaMesh } from "./banana";
import oakURL from "./oak-veneer.webp?url";
import { densityGrid, gridSize } from "./density";
import {
  type PreviewMode,
  type Tier,
  sampleLimit,
  MotionQuality,
  MotionQueue,
  previewSize,
  wallPrepassHeight,
  autoPngSamples,
  refinementDelay,
} from "./quality";
import studioURL from "./studio.bin?url";

import layouts from "./sceneLayout.json";
import { orbitUniforms, writeMaterials } from "./sceneUniforms";
import lights from "./studio.json";

import scene from "./scene.wgsl?raw";
import layersShader from "./layers.wgsl?raw";
import normalsShader from "./normals.wgsl?raw";
import { defocus } from "./defocus";
import focusShader from "./defocus.wgsl?raw";
import shader from "./print.wgsl?raw";
import {
  backgrounds,
  floorKinds,
  defaultLens,
  colorMixPreset,
  lightGain,
  rgb,
  shaderFeatures,
  type View,
} from "./material";
import { layerHeights, pathAttributes, stride, type Model } from "./path";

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
const strandTilt = setting("strand_tilt", 1, 4);
const blur = setting("dof", 0, 4);
export const initialLens = {
  enabled: blur > 0,
  blur: blur || defaultLens.blur,
  focus: defaultLens.focus,
};
const radius = setting("aaw", 0.75, 2);
const samples = (name: string) =>
  radius ? Math.max(1, Math.round(setting(name, 64, 256))) : 1;
const liveSamples = samples("aa");
const shadeMode = params.get("shadeBatches");
const adaptiveShading = shadeMode !== "0" && shadeMode !== "base";
const shadowMode = params.get("shadowRows");
const rows = Number(shadowMode);
const shadowRows =
  Number.isInteger(rows) && rows > 0 && rows <= gridSize * 3 ? rows : 0;
const adaptiveShadow = !shadowRows && shadowMode !== "0";
const submitPerTile = params.get("msaaSubmit") === "tile";
const tileLimit = Number(params.get("msaaTile"));
const msaaTile = [256, 512, 768, 1024].includes(tileLimit) ? tileLimit : 0;
export const initialPngSamples =
  !radius || params.has("aaexport") ? samples("aaexport") : 0;
export const samplingEnabled = !!radius;

function lazy<T>(create: () => T) {
  let value: T | undefined;
  return () => (value ??= create());
}

type Tile = ReturnType<
  Awaited<ReturnType<typeof loadRenderCore>>["pngTiles"]
>[number];
type PixelRegion = Pick<Tile, "left" | "top" | "cols" | "rows">;
type Readback = Awaited<ReturnType<typeof readPixels>>;
type PngReadback = Omit<Readback, "buffer"> & { buffer?: GPUBuffer };
function paddedRowBytes(width: number) {
  return Math.ceil((width * 4) / 256) * 256;
}
async function readPixels(
  device: GPUDevice,
  texture: GPUTexture,
  tile?: PixelRegion,
) {
  const width = tile?.cols ?? texture.width,
    height = tile?.rows ?? texture.height;
  const bytesPerRow = paddedRowBytes(width);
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

// Opaque backgrounds cover every pixel. Count samples that pass the model's
// depth and stencil tests before drawing the floor. Keep the queries with the
// still frame so a cached PNG can use them without repeating the draw.
function modelVisibility(device: GPUDevice) {
  const batch = 256; // Each group starts at a 256-byte aligned resolve offset.
  const sets: GPUQuerySet[] = [];
  let count = 0;
  return {
    reset() {
      count = 0;
    },
    next() {
      const page = Math.floor(count / batch);
      const set = (sets[page] ??= device.createQuerySet({
        type: "occlusion",
        count: batch,
      }));
      const index = count % batch;
      count++;
      return { set, index };
    },
    async check() {
      const size = count * 8;
      if (!size) throw emptyPng();
      const results = device.createBuffer({
        size,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      const read = device.createBuffer({
        size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      try {
        const cmd = device.createCommandEncoder();
        for (let i = 0; i < count; i += batch)
          cmd.resolveQuerySet(
            sets[i / batch],
            0,
            Math.min(batch, count - i),
            results,
            i * 8,
          );
        cmd.copyBufferToBuffer(results, 0, read, 0, size);
        device.queue.submit([cmd.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        if (!new Uint8Array(read.getMappedRange()).some(Boolean))
          throw emptyPng();
      } finally {
        read.destroy();
        results.destroy();
      }
    },
  };
}

function pngBands(width: number, height: number, signal?: AbortSignal) {
  const size = markSize(width, height);
  const markTop = height - Math.ceil(2.25 * size) - Math.round(size);
  // Limit each synchronous compression step to 1 MiB except for the mark.
  const stripRows = Math.max(1, Math.floor((1024 * 1024) / (4 * width)));
  const tiles: Omit<Readback, "buffer">[] = [];
  let stream: ReturnType<typeof pngStream> | undefined;
  let y = 0;
  let visible = false;
  return {
    async add({ buffer, ...part }: PngReadback, tile?: Tile) {
      try {
        // Hold only one GPU readback buffer. Earlier columns wait in CPU
        // memory until the rightmost tile completes the scanlines.
        if (tile && tile.x + tile.left + tile.cols < width) {
          tiles.push(buffer ? { ...part, bytes: part.bytes.slice() } : part);
          return;
        }
        tiles.push(part);
        if (!stream) {
          const [module] = await Promise.all([
            compileCore(),
            prepareWatermark(),
          ]);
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
              const covered = unpackPixels(
                t.bytes.subarray(offset),
                t.bytesPerRow,
                t.bgra,
                { width: t.width, height: rows, data },
                width,
                x,
              );
              visible ||= covered;
              x += t.width;
            }
            if (y + rows === height) {
              // A transparent tile can be empty even when the full scene is visible.
              if (!visible) throw emptyPng();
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
        buffer?.destroy();
      }
    },
    finish() {
      signal?.throwIfAborted();
      return stream!.finish();
    },
  };
}
function pngFailure(cause: unknown) {
  return new PngExportError(
    "The GPU could not render the PNG. Try a smaller size or reload.",
    { cause },
  );
}

const columnWidth = 768;

// Some browsers report even an idle queue at 100 ms intervals. Splitting
// frames on that signal adds another full interval for every smaller batch.
async function slowQueueNotifications(queue: GPUQueue) {
  let slow = 0;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    await queue.onSubmittedWorkDone();
    if (performance.now() - start >= 50) slow++;
    if (slow === 2) return true;
    if (i === 1 && !slow) return false;
  }
  return false;
}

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
  let lost = false;
  device.addEventListener(
    "uncapturederror",
    ({ error }) => {
      if (!lost) onError("WebGPU: " + error.message);
    },
    { once: true },
  );
  device.lost.then((info) => {
    lost = true;
    if (info.reason === "destroyed") return;
    console.warn("WebGPU device lost", info.reason, info.message);
    onError("The graphics device disconnected. Reload to try again.");
  });
  const format = navigator.gpu.getPreferredCanvasFormat();
  const canvasUsage =
    GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  const module = device.createShaderModule({
    code:
      scene +
      shader +
      focusShader +
      normalsShader +
      layersShader.replace("COLUMN_WIDTH", columnWidth + "u"),
  });
  const [info, slowNotifications] = await Promise.all([
    module.getCompilationInfo(),
    slowQueueNotifications(device.queue),
  ]);
  const errors = info.messages.filter((x) => x.type === "error");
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
    info: adapter.info,
    slowNotifications,
    isLost: () => lost,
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
  onFirstFrame?: () => void,
  getDemoDraft?: () => View | undefined,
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
    {
      device,
      isLost,
      info,
      slowNotifications,
      ctx,
      format,
      module,
      uniforms,
      volume: allocateVolume,
      canvasUsage,
      compare,
    },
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
  type ShadingBudget = ReturnType<typeof renderCore.shadingBudget>;
  const { nextShadowRows, refinementBatches } = renderCore;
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

  let volume: ReturnType<typeof allocateVolume>;
  let normals: GPUTexture,
    cameraDepth: GPUTexture,
    lightGroups: GPUBindGroup[] = [],
    shadowLight = -1,
    transmissionKey = "",
    volumeKey = "";
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [layout, lighting],
  });
  const attributes: GPUVertexAttribute[] = pathAttributes.map(
    ({ size, offset }, shaderLocation) => ({
      shaderLocation,
      offset,
      format: size === 1 ? "float32" : size === 2 ? "float32x2" : "float32x3",
    }),
  );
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
    const roofGroup = (scratch: GPUBuffer) =>
      device.createBindGroup({
        layout: roofPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: { buffer: scratch } },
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
  // Render a single pixel from the central camera, independent of the
  // current refinement sample, orbit history or PNG tile.
  const focusPipeline = lazy(() =>
    device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex,
      primitive,
      depthStencil: { ...depthStencil, format: "depth32float" },
    }),
  );
  let focusFrame:
    | {
        camera: Float32Array;
        draw: (pass: GPURenderPassEncoder) => void;
      }
    | undefined;
  async function pickFocus(x: number, y: number) {
    if (!focusFrame || isLost()) return;
    const { camera, draw } = focusFrame;
    const u = camera.slice();
    const w = u[s.size],
      h = u[s.size + 1];
    u.set([Math.floor(x * w), Math.floor(y * h), w, h], s.tile);
    u.set([1, 1], s.size);
    const buffer = device.createBuffer({
      size: u.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const texture = device.createTexture({
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    try {
      device.queue.writeBuffer(buffer, 0, u);
      const cmd = device.createCommandEncoder();
      const pass = cmd.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: texture.createView(),
          depthClearValue: 1,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
      });
      pass.setPipeline(focusPipeline());
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout,
          entries: [{ binding: 0, resource: { buffer } }],
        }),
      );
      draw(pass);
      pass.end();
      device.queue.submit([cmd.finish()]);
      const pixel = await readPixels(device, texture);
      const depth = new Float32Array(pixel.bytes.buffer)[0];
      pixel.buffer.destroy();
      // project() places the center at 0.5 and spans five model lengths.
      if (depth < 1)
        return Math.max(
          -100,
          Math.min(100, Math.round((0.5 - depth) * 5000) / 10),
        );
    } finally {
      texture.destroy();
      buffer.destroy();
    }
  }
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
  const pathDepth = lazy(() =>
    device.createRenderPipeline({
      ...surfacePipeline,
      fragment: {
        module,
        entryPoint: "surfaceNormal",
        targets: [{ format: "rgba16float", writeMask: 0 }],
      },
    }),
  );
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
  function materialPipeline(view: View, singleSample: boolean) {
    const constants = shaderFeatures(
      view.materials,
      view.blend,
      backgrounds[view.bg].floor,
    );
    const key = Number(singleSample) + Object.values(constants).join("");
    let pipeline = pathsByEffect.get(key);
    if (!pipeline) {
      pipeline = pipelineSlot({
        ...pathDescriptor,
        label: "Filament " + key,
        multisample: { count: singleSample ? 1 : 4 },
        fragment: {
          ...pathDescriptor.fragment!,
          constants: {
            ...constants,
            strandTilt,
            traceInterfaces: Number(!singleSample),
          },
        },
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
  const visibility = modelVisibility(device);
  let configured = false;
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
  let hardware: Grade = "standard";
  let motionPipelines: Promise<unknown> | undefined;
  let preparing: Promise<void> | undefined;
  const previousCamera = device.createBuffer({
    size: orbitLayout.floats * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const linearSampler = device.createSampler({
    minFilter: "linear",
    magFilter: "linear",
  });
  let focusPasses: ReturnType<typeof defocus> | undefined;
  function postFocus() {
    return (focusPasses ??= defocus(
      device,
      module,
      format,
      linearSampler,
      uniforms,
    ));
  }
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
  const imageTarget = (width: number, height: number, mipLevelCount = 1) =>
    device.createTexture({
      mipLevelCount,
      size: [width, height],
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
  // Keep the shadow map in model space so camera moves reuse it.
  const shadowSize = gridSize * 3;
  const shadowMap = imageTarget(
    shadowSize,
    shadowSize,
    Math.floor(Math.log2(shadowSize)) + 1,
  );
  const shadowLevels = Array.from(
    { length: shadowMap.mipLevelCount },
    (_, baseMipLevel) =>
      shadowMap.createView({ baseMipLevel, mipLevelCount: 1 }),
  );
  const shadowFilter = lazy(() => {
    const pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "screen" },
      fragment: {
        module,
        entryPoint: "reduceShadow",
        targets: [{ format: "rgba8unorm" }],
      },
    });
    const linear = device.createSampler({
      minFilter: "linear",
      magFilter: "linear",
    });
    const groups = shadowLevels.slice(0, -1).map((resource) =>
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 1, resource },
          { binding: 4, resource: linear },
        ],
      }),
    );
    return (encoder: GPUCommandEncoder) => {
      groups.forEach((group, i) => {
        const pass = encoder.beginRenderPass({
          label: "Filter floor shadow",
          colorAttachments: [
            { view: shadowLevels[i + 1], loadOp: "clear", storeOp: "store" },
          ],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
      });
    };
  });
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
  let multisample: ReturnType<typeof multisampleTargets> | undefined;
  function multisampleTargets(
    fullWidth: number,
    fullHeight: number,
    tiled: boolean,
  ) {
    const width = tiled ? Math.min(fullWidth, msaaTile) : fullWidth;
    const height = tiled ? Math.min(fullHeight, msaaTile) : fullHeight;
    const target = (format: GPUTextureFormat) =>
      device.createTexture({
        size: [width, height],
        sampleCount: 4,
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    const tiles = [];
    let offsets: GPUBuffer | undefined, resolved: GPUTexture | undefined;
    if (tiled) {
      resolved = device.createTexture({
        size: [width, height],
        format: "rgba16float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      for (let y = 0; y < fullHeight; y += height)
        for (let x = 0; x < fullWidth; x += width)
          tiles.push({
            x,
            y,
            w: Math.min(fullWidth - x, width),
            h: Math.min(fullHeight - y, height),
          });
      offsets = device.createBuffer({
        size: tiles.length * 16,
        usage: GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      });
      const data = new Float32Array(offsets.getMappedRange());
      tiles.forEach(({ x, y }, i) => data.set([x, y, -width, -height], i * 4));
      offsets.unmap();
    }
    const depth = target(depthStencil.format),
      color = target("rgba16float");
    return {
      depth,
      color,
      resolved,
      offsets,
      tiles,
      tiled,
      fullWidth,
      fullHeight,
      destroy() {
        depth.destroy();
        color.destroy();
        offsets?.destroy();
        resolved?.destroy();
      },
    };
  }
  // The settled image is cached in HDR. Trade the larger MSAA attachments
  // for the next drag's pair instead of allocating them on the first move.
  function prepareMotionTargets() {
    if (!multisample || msaaTile || mobile) return;
    const motion = quality.settings(true);
    if (motion.temporal) return;
    const { width, height } = previewSize(
      canvas.clientWidth,
      canvas.clientHeight,
      devicePixelRatio,
      motion.scale,
      device.limits.maxTextureDimension2D,
      "motion",
    );
    if (width >= hdr.width || height >= hdr.height) return;
    multisample.destroy();
    multisample = multisampleTargets(width, height, false);
  }
  let buffers: GPUBuffer[] = [],
    model: Model | undefined;
  function upload(data: Float32Array | Uint16Array) {
    // Mapping every chunk at creation can exhaust Chromium's shared memory.
    const b = device.createBuffer({
      size: data.byteLength,
      usage:
        GPUBufferUsage.COPY_DST |
        (data instanceof Uint16Array
          ? GPUBufferUsage.INDEX
          : GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE),
    });
    device.queue.writeBuffer(b, 0, data);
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
  let heights: Float32Array;
  let fileBuffers:
    { model: Model; buffers: GPUBuffer[]; heights: Float32Array } | undefined;
  function discardFile() {
    fileBuffers?.buffers.forEach((b) => b.destroy());
    fileBuffers = undefined;
  }
  function load(m: Model, demo = false) {
    if (buffers !== fileBuffers?.buffers) buffers.forEach((b) => b.destroy());
    if (!demo && fileBuffers?.model !== m) discardFile();
    resetSamples();
    focusFrame = undefined;
    focusPasses?.resetFocus();
    model = m;
    volumeKey = "";
    quality = new MotionQuality(mobile, 60, mode, hardware);
    batches = 0;
    lastView = undefined;
    previous = undefined;
    if (fileBuffers?.model === m) {
      ({ buffers, heights } = fileBuffers);
    } else {
      heights = layerHeights(m);
      buffers = m.chunks.map(upload);
      if (!demo) fileBuffers = { model: m, buffers, heights };
    }
    m.chunks = [];
  }
  let batches = 0;
  let mode: PreviewMode = "auto";
  let quality = new MotionQuality(mobile, 60, mode, hardware),
    lastView: View | undefined;
  const motionQueue = new MotionQueue(slowNotifications);
  function nativeSize() {
    return previewSize(
      canvas.clientWidth,
      canvas.clientHeight,
      devicePixelRatio,
      1,
      device.limits.maxTextureDimension2D,
      "still",
    );
  }
  // Canvas textures belong to the compositor and can be discarded after
  // presentation. Keep the PNG attachment alive through readback.
  function pngTarget(
    size: { width: number; height: number } | undefined,
    transparent: boolean,
  ) {
    const { width, height } = size ?? nativeSize();
    return {
      video: false as const,
      transparent,
      size,
      surface: device.createTexture({
        size: [width, height],
        format,
        usage: canvasUsage,
      }),
      clientWidth: canvas.clientWidth,
      clientHeight: canvas.clientHeight,
    };
  }
  function videoSurface(size: { width: number; height: number }) {
    const { width, height } = size;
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
      alphaMode: "opaque",
    });
    return {
      video: true as const,
      transparent: false,
      size,
      surface,
      context,
      clientWidth: canvas.clientWidth,
      clientHeight: canvas.clientHeight,
    };
  }

  // A rejected command can still leave a readable, zero-filled buffer. Scope
  // each copy separately so a recovered copy doesn't mask a rendering error.
  async function checkedPng<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ) {
    const scopes = ["validation", "out-of-memory", "internal"] as const;
    for (const filter of scopes) device.pushErrorScope(filter);
    const result = await run().then(
      (value) => ({ value }),
      (failure: unknown) => ({ failure }),
    );
    const errors = await Promise.all(scopes.map(() => device.popErrorScope()));
    signal?.throwIfAborted();
    if (isLost())
      throw new PngExportError(
        "The graphics device disconnected. Reload to try again.",
      );
    const error = errors.find(Boolean);
    if (error) throw pngFailure(error);
    if ("failure" in result) throw result.failure;
    return result.value;
  }

  async function readPngPixels(
    texture: GPUTexture,
    signal?: AbortSignal,
    tile?: Tile,
  ): Promise<PngReadback> {
    async function copy(region?: PixelRegion) {
      let part: Readback | undefined;
      try {
        return await checkedPng(signal, async () => {
          part = await readPixels(device, texture, region);
          return part;
        });
      } catch (error) {
        part?.buffer.destroy();
        if (signal?.aborted || error instanceof PngExportError) throw error;
        throw pngFailure(error);
      }
    }

    try {
      return await copy(tile);
    } catch (error) {
      signal?.throwIfAborted();
      if (isLost()) throw error;
    }

    // Retry only this tile, before any of its rows reach the encoder.
    // A smaller staging buffer can succeed under GPU memory pressure.
    const width = tile?.cols ?? texture.width;
    const height = tile?.rows ?? texture.height;
    const bytesPerRow = paddedRowBytes(width);
    const bytes = new Uint8Array(bytesPerRow * height);
    const step = Math.max(1, Math.floor((1024 * 1024) / bytesPerRow));
    for (let y = 0; y < height; y += step) {
      signal?.throwIfAborted();
      const part = await copy({
        left: tile?.left ?? 0,
        top: (tile?.top ?? 0) + y,
        cols: width,
        rows: Math.min(step, height - y),
      });
      try {
        bytes.set(part.bytes, y * bytesPerRow);
      } finally {
        part.buffer.destroy();
      }
    }
    return {
      bytes,
      bytesPerRow,
      width,
      height,
      bgra: texture.format === "bgra8unorm",
    };
  }

  async function exportPng(texture: GPUTexture, signal?: AbortSignal) {
    const png = pngBands(texture.width, texture.height, signal);
    const pixels = await readPngPixels(texture, signal);
    await png.add(pixels);
    return png.finish();
  }

  type Progress = ExportProgress;
  async function tiledPng(
    v: View,
    size: { width: number; height: number },
    transparent: boolean,
    progress: Progress,
  ) {
    const { width, height } = size;
    const tiles = renderCore.pngTiles(width, height);
    visibility.reset();
    const image = pngBands(width, height, progress.signal);
    const target = pngTarget(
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
        const pixels = await readPngPixels(
          target.surface,
          progress.signal,
          tile,
        );
        await image.add(pixels, tile);
        if (id !== generation) throw Error("Export interrupted");
      }
      return image.finish();
    } finally {
      target.surface.destroy();
      resetSamples();
    }
  }
  type Target =
    | false
    | ((ReturnType<typeof pngTarget> | ReturnType<typeof videoSurface>) & {
        focusZ?: number;
        tile?: Tile;
      });
  function present(
    cmd: GPUCommandEncoder,
    target: GPUTextureView,
    transparent = false,
  ) {
    const pass = cmd.beginRenderPass({
      colorAttachments: [{ view: target, loadOp: "clear", storeOp: "store" }],
    });
    pass.setPipeline(
      transparent && !normalDebug
        ? (cutout ??= displayPipeline("cutout"))
        : display,
    );
    pass.setBindGroup(0, averageGroup ?? displayGroup);
    pass.draw(3);
    pass.end();
  }
  function draw(
    v: View,
    moving = false,
    exporting: Target = false,
    progress?: Progress,
  ) {
    if (isLost()) return;
    const pngSamples = progress?.samples ?? initialPngSamples;
    const cached = v === lastView ? previewSamples : 0;
    const png = exporting && !exporting.video ? exporting : undefined;
    if (
      png &&
      !png.size &&
      !png.transparent &&
      canvas.width === png.surface.width &&
      canvas.height === png.surface.height &&
      (pngSamples ? cached === pngSamples : cached >= 16)
    ) {
      const cmd = device.createCommandEncoder();
      const target = png.surface.createView();
      if (v.lens?.enabled && !normalDebug)
        postFocus().resolve(cmd, target, average ?? hdr);
      else present(cmd, target);
      device.queue.submit([cmd.finish()]);
      return exportPng(png.surface, progress?.signal);
    }
    const auto = png && !pngSamples;
    let total = png ? pngSamples || 64 : moving || exporting ? 1 : liveSamples;
    // Keep the dimensions fixed across the whole accumulation.
    const tier = exporting ? "high" : quality.stillTier;
    const adaptive = !moving && !exporting && !!compare;
    const transmission = adaptive && v.materials.some((m) => m.clear > 0);
    if (adaptive) total = sampleLimit(tier, transmission);
    const start = performance.now();
    const budget =
      adaptiveShading &&
      !slowNotifications &&
      !moving &&
      !exporting &&
      !msaaTile
        ? renderCore.shadingBudget()
        : undefined;
    const first = frame(
      v,
      moving,
      exporting,
      0,
      total,
      !png && total > 1 ? batches : 0,
      budget,
      tier,
    );
    if (!first) return;
    const id = generation;
    let check: ReturnType<typeof checkpoints> | undefined;
    let completed = 0;
    let sampleStart = start;
    let slowSamples = 0;
    async function refine() {
      const result = first instanceof Promise ? await first : first;
      if (!result || id !== generation || isLost()) return;
      if (typeof result === "object" && "replaceDraft" in result) {
        await device.queue.onSubmittedWorkDone();
        if (id !== generation || isLost()) return;
        budget?.finish(performance.now());
        batches = slowNotifications
          ? 0
          : refinementBatches(performance.now() - start);
        if (document.hidden) await new Promise(requestAnimationFrame);
        if (id !== generation || isLost()) return;
        sampleStart = performance.now();
        if (!(await result.replaceDraft(batches))) return;
      }
      for (let sample = 1; sample < total; sample++) {
        // Bound GPU backlog so input and export cancellation stay responsive.
        if (!png || (auto && sample === 2) || sample % 4 === 0) {
          if (!png && compare && sample === 2)
            check = checkpoints(device, compare, ctx.getCurrentTexture());
          if (check && [4, 8, 16, 32].includes(sample)) {
            const more = await check.needsMore(
              ctx.getCurrentTexture(),
              sample < 32,
            );
            if (id !== generation || isLost()) return;
            if (!more) break;
            if (sample === 32) {
              check.destroy();
              check = undefined;
            }
          } else await device.queue.onSubmittedWorkDone();
          if (id !== generation || isLost()) return;
          if (png) {
            if (auto && sample === 2)
              total = autoPngSamples(performance.now() - start);
            progress?.update(sample / total);
          } else {
            const now = performance.now();
            budget?.finish(now);
            // Skip upload, pipeline creation and throttled queue notifications.
            if (
              adaptive &&
              hardware === "low" &&
              mode === "auto" &&
              sample > 1 &&
              !slowNotifications &&
              !document.hidden &&
              tier === quality.stillTier
            ) {
              slowSamples = now - sampleStart > 120 ? slowSamples + 1 : 0;
              if (slowSamples === 2) {
                quality.slowStill();
                total = Math.min(
                  total,
                  sampleLimit(quality.stillTier, transmission),
                );
                if (sample >= total) break;
              }
            }
            if (budget && now - sampleStart > 40) budget.active = true;
            if (budget && now - sampleStart < 16) budget.active = false;
            batches = slowNotifications
              ? 0
              : refinementBatches(now - sampleStart);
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
        const drawn = frame(
          v,
          moving,
          exporting,
          sample,
          total,
          png ? 0 : batches,
          budget,
          tier,
        );
        if (!drawn || (drawn instanceof Promise && !(await drawn))) return;
      }
      if (!png && average) {
        // Preserve the actual preview for matching PNG requests after cleanup.
        const cmd = device.createCommandEncoder();
        cmd.copyTextureToTexture({ texture: average }, { texture: hdr }, [
          hdr.width,
          hdr.height,
        ]);
        device.queue.submit([cmd.finish()]);
      }
      if (!png) {
        completed = previewSamples;
      } else {
        progress?.update(1);
        return exportPng(png.surface, progress?.signal);
      }
    }
    if (total === 1 && !png && !(first instanceof Promise)) return;
    refining = !png;
    const result = refine().finally(() => {
      check?.destroy();
      if (generation === id) {
        resetSamples(completed);
        if (completed && !exporting && !isLost()) prepareMotionTargets();
      }
    });
    if (png)
      return result.then((blob) => {
        if (!blob) throw Error("Export interrupted");
        return blob;
      });
    result.catch((error) => {
      if (!isLost()) onError(String(error));
    });
  }
  function frame(
    v: View,
    moving = false,
    exporting: Target | "benchmark",
    sample: number,
    total: number,
    parts = 0,
    budget?: ShadingBudget,
    tier: Tier = "high",
  ) {
    if (isLost() || !model || (moving && motionQueue.pending)) return;
    const offscreen = typeof exporting === "object" ? exporting : null;
    const benchmarking = exporting === "benchmark";
    const transparent = benchmarking || offscreen?.transparent;
    const viewport = offscreen ?? canvas;
    const w = benchmarking ? benchmarkSize.width : viewport.clientWidth;
    const h = benchmarking ? benchmarkSize.height : viewport.clientHeight;
    if (!w || !h) return;
    const start = performance.now();
    const initial =
      !!compare &&
      !volumeKey &&
      !moving &&
      !exporting &&
      !sample &&
      !v.banana &&
      !normalDebug;
    // The draft already uses the motion material pipeline.
    if (
      !initial &&
      motionPipelines &&
      !lastView &&
      !moving &&
      !exporting &&
      !sample
    ) {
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
      moving ? "motion" : "still",
      tier,
    );
    const { width, height } = benchmarking
      ? benchmarkSize
      : (offscreen?.surface ?? size);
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
      if (!offscreen?.tile) visibility.reset();
      resetSamples();
    } else if (hdr.width !== width || hdr.height !== height) {
      lastView = undefined;
      return;
    }
    wasMoving = moving;
    // Applying a saved scene restores both its camera and its focus mode.
    if (
      !exporting &&
      lastView &&
      lastView.cam !== v.cam &&
      lastView.lens !== v.lens
    )
      focusPasses?.resetFocus();
    lastView = exporting ? undefined : v;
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
    const tiled =
      !benchmarking &&
      !!msaaTile &&
      !offscreen?.tile &&
      Math.max(width, height) > msaaTile;
    const resized = !hdr || hdr.width !== width || hdr.height !== height;
    if (
      multisample &&
      (multisample.fullWidth !== width ||
        multisample.fullHeight !== height ||
        multisample.tiled !== tiled)
    ) {
      multisample?.destroy();
      multisample = undefined;
    }
    if (resized) {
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
      lightGroups = [];
    }
    const { directions, floorRGB, softness } = lights[v.light];
    const surface = backgrounds[v.bg].floor;
    const glass = surface === "glass";
    const reflect =
      !transparent &&
      v.cam.el > 0 &&
      (glass || surface === "paper" || surface === "flat");
    const fullWidth = offscreen?.size?.width ?? width,
      fullHeight = offscreen?.size?.height ?? height;
    const [rw, rh] = reflect
      ? renderCore.reflectionSize(fullWidth, fullHeight, glass)
      : [1, 1];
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
    u[s.pan + 3] = benchmarking || offscreen?.size ? 1 : size.displayScale;
    u.set(
      [...rgb(backgrounds[v.bg].color ?? v.customColor), floorKinds[surface]],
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

    // A single uncalibrated material can shade floor rays directly from its slab.
    const singleTool = model.tools.length === 1 && !banana;
    // Surface flecks do not change the bulk medium casting the shadow.
    const singleMedium = transmitting && singleTool && !v.blend;
    u[s.singleMedium] = Number(singleMedium);
    const grid = densityLayout(
      low,
      high,
      transmitting,
      useColumns ? columnWidth : 0,
      { singleTool, singleMedium },
    );
    if (!transmitting) {
      u[s.center + 3] = grid.pitch;
      u.set(grid.cells, s.gridCells);
    }
    if (
      !volume ||
      grid.words !== volume.words ||
      grid.needsDye !== !!volume.fillTransmission ||
      grid.cells.some((n, i) => n !== volume.cells[i])
    ) {
      volume?.destroy();
      volume = allocateVolume(grid);
      volumeKey = "";
      lightGroups = [];
    }
    if (!lightGroups.length) {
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
      const orbitState = orbitUniforms(u, previous, x, y, width, height, phase);
      device.queue.writeBuffer(previousCamera, 0, orbitState.params);
      previous = orbitState.camera;
    }

    const lens = v.lens?.enabled && !normalDebug ? v.lens : undefined;
    if (!lens && !sample) focusPasses?.releaseTargets();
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
    function paths(
      pass: GPURenderPassEncoder,
      part: number,
      totalParts: number,
      vertices = (sides + 1) * 2,
      until = part + 1,
    ) {
      // Split the global path range so equal-depth strands retain their original order.
      let first = Math.floor((left * part) / totalParts);
      let end = Math.floor((left * until) / totalParts);
      for (let i = 0; i < counts.length && end > 0; i++) {
        const count = Math.min(end, counts[i]) - first;
        if (count > 0) {
          pass.setVertexBuffer(0, buffers[i]);
          pass.draw(vertices, count, 0, first);
        }
        first = Math.max(0, first - counts[i]);
        end -= counts[i];
      }
    }
    if (!exporting && !sample)
      focusFrame = { camera: u, draw: (pass) => paths(pass, 0, 1) };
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
      roof.setBindGroup(0, roofGroup(volume.scratch));
      paths(roof, 0, 1, 4);
      roof.end();
      columnsReady = true;
    }
    const dyeKey = transmitting
      ? v.materials
          .map((m) => (m.clear ? m.color + "/" + m.clear : ""))
          .join(",")
      : "";
    const shadowMaterial = singleMedium ? "slab/" + dyeKey : dyeKey;
    if (transmissionKey !== shadowMaterial) {
      volume.fillTransmission?.(cmd);
      transmissionKey = shadowMaterial;
      shadowLight = -1;
    }
    const separate = tiled && submitPerTile && !moving && !exporting;

    if (!benchmarking && shadowLight !== v.light) {
      if (
        (shadowRows || (adaptiveShadow && !slowNotifications)) &&
        !moving &&
        !exporting
      )
        return renderShadowRows();
      bakeShadow(cmd, 0, shadowMap.height);
      shadowLight = v.light;
    }
    return finishFrame(cmd);

    function bakeShadow(
      encoder: GPUCommandEncoder,
      y: number,
      height: number,
      bandHeight = shadowMap.height,
    ) {
      const bake = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: shadowLevels[0],
            loadOp: y ? "load" : "clear",
            storeOp: "store",
          },
        ],
      });
      bake.setPipeline(floorLight);
      bake.setBindGroup(0, group);
      bake.setBindGroup(1, lightGroup);
      // Sample the same offset in each band so a cheap edge cannot set the pace alone.
      for (let row = y; row < shadowMap.height; row += bandHeight) {
        bake.setScissorRect(
          0,
          row,
          shadowMap.width,
          Math.min(height, shadowMap.height - row),
        );
        bake.draw(3);
      }
      bake.end();
      // Only the final band has all the texels needed for floor bounce.
      if ((!transmitting || singleMedium) && y + height === bandHeight)
        shadowFilter()(encoder);
    }

    async function renderShadowRows() {
      const id = generation;
      // A cancelled bake must never leave a partially overwritten map in the cache.
      shadowLight = -1;
      device.queue.submit([cmd.finish()]);
      await device.queue.onSubmittedWorkDone();
      if (id !== generation || isLost()) return false;
      const bandHeight = adaptiveShadow
        ? Math.ceil(shadowMap.height / 6)
        : shadowMap.height;
      let height = adaptiveShadow ? 8 : shadowRows;
      let y = 0;
      while (y < bandHeight) {
        const encoder = device.createCommandEncoder();
        height = Math.min(height, bandHeight - y);
        bakeShadow(encoder, y, height, bandHeight);
        const start = performance.now();
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();
        if (id !== generation || isLost()) return false;
        y += height;
        if (adaptiveShadow && y < bandHeight)
          height = nextShadowRows(
            height,
            performance.now() - start,
            bandHeight - y,
          );
      }
      shadowLight = v.light;
      return finishFrame(device.createCommandEncoder());
    }

    function finishFrame(cmd: GPUCommandEncoder) {
      if (reflect) {
        const reflected = cmd.beginRenderPass({
          colorAttachments: [
            {
              view: reflection.createView(),
              loadOp: "clear",
              storeOp: "store",
            },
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
                {
                  view: target.createView(),
                  loadOp: "clear",
                  storeOp: "store",
                },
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
      const draftFirst = initial && preHeight === height;
      if (budget && (parts > 1 || performance.now() - start > 16))
        budget.active = true;
      if (draftFirst && budget?.active) return renderDraft(cmd, budget);
      if (parts || ((separate || budget?.active) && !draftFirst))
        return renderBatches(cmd, Math.max(1, parts), false);
      normalsPass(cmd, 0, 1);
      // Replace the draft before accumulation so its single-sample edges never enter the average.
      if (draftFirst) {
        shade(cmd, "draft");
        return { replaceDraft };
      }
      return shade(cmd);
    }

    function replaceDraft(count: number) {
      budget?.beginMsaa();
      if (budget && count > 1) budget.active = true;
      return count > 1 || separate || budget?.active
        ? renderBatches(device.createCommandEncoder(), Math.max(1, count), true)
        : shade(device.createCommandEncoder());
    }

    async function renderDraft(
      encoder: GPUCommandEncoder,
      plan: ShadingBudget,
    ) {
      const id = generation;
      normalsPass(encoder, 0, 1);
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      if (id !== generation || isLost()) return false;
      if (!(await shadeRanges(device.createCommandEncoder(), "draft", plan)))
        return false;
      return { replaceDraft };
    }

    async function shadeRanges(
      encoder: GPUCommandEncoder,
      stage: "draft" | "color",
      plan: ShadingBudget,
    ) {
      const id = generation;
      let first = 0;
      while (first < plan.divisions) {
        const end = plan.end(first);
        plan.begin(first, end, performance.now());
        // The caller waits for the last batch after recording any comparison.
        if (shade(encoder, stage, first, plan.divisions, undefined, end))
          return true;
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();
        if (id !== generation || isLost()) return false;
        plan.finish(performance.now());
        first = end;
        encoder = device.createCommandEncoder();
      }
      return false;
    }

    function normalsPass(cmd: GPUCommandEncoder, part: number, count: number) {
      const loadOp = part ? "load" : "clear";
      const pass = cmd.beginRenderPass({
        colorAttachments: [
          { view: normals.createView(), loadOp, storeOp: "store" },
        ],
        depthStencilAttachment: {
          view: cameraDepth.createView(),
          stencilReadOnly: true,
          depthClearValue: 1,
          depthLoadOp: loadOp,
          depthStoreOp: "store",
        },
      });
      pass.setPipeline(surfacePass);
      pass.setBindGroup(0, group);
      paths(pass, part, count);
      pass.end();
      if (lens && !sample && part + 1 === count)
        postFocus().prepare(
          cmd,
          cameraDepth,
          width,
          height,
          lens,
          temporal && (surface === "paper" || surface === "flat"),
          offscreen?.focusZ,
        );
    }

    async function renderBatches(
      encoder: GPUCommandEncoder,
      count: number,
      reuseNormals: boolean,
    ) {
      const id = generation;
      const n = tiled ? 1 : Math.min(count, Math.max(1, left));
      // Finish depth for all strands before shading any of them. Only the last
      // color batch resolves MSAA, updates the running average and presents.
      for (const stage of ["normals", "depth", "color"] as const) {
        if (stage === "normals" && reuseNormals) continue;
        if (stage === "depth" && n === 1 && !budget?.active) continue;
        if (stage === "color" && budget?.active)
          return shadeRanges(encoder, "color", budget);
        const byTile = separate && stage === "color";
        const steps = byTile
          ? (multisample ??= multisampleTargets(width, height, true)).tiles
              .length
          : n;
        for (let part = 0; part < steps; part++) {
          if (stage === "normals") normalsPass(encoder, part, n);
          else if (
            byTile
              ? shade(encoder, stage, 0, 1, part)
              : shade(encoder, stage, part, n)
          ) {
            // Between samples refine waits after scheduling any comparison readback.
            if (byTile && sample + 1 === total) {
              await device.queue.onSubmittedWorkDone();
              return generation === id && !isLost();
            }
            return true;
          }
          device.queue.submit([encoder.finish()]);
          await device.queue.onSubmittedWorkDone();
          if (generation !== id || isLost()) return false;
          encoder = device.createCommandEncoder();
        }
      }
      return false;
    }

    function shade(
      cmd: GPUCommandEncoder,
      stage: "draft" | "depth" | "color" = "color",
      part = 0,
      count = 1,
      tileIndex?: number,
      until = part + 1,
    ) {
      const draft = stage === "draft";
      const depthOnly = stage === "depth";
      const drawDepth = depthOnly || count === 1;
      const last = !depthOnly && until === count;
      const loadOp = part && !depthOnly ? "load" : "clear";
      const storeOp = last || depthOnly ? "discard" : "store";
      const targets =
        temporal || draft
          ? undefined
          : (multisample ??= multisampleTargets(width, height, tiled));
      if (targets?.resolved && targets.offsets) {
        const { resolved, offsets, tiles } = targets;
        const end = tileIndex === undefined ? tiles.length : tileIndex + 1;
        for (let i = tileIndex ?? 0; i < end; i++) {
          const tile = tiles[i];
          cmd.copyBufferToBuffer(offsets, i * 16, uniforms, s.tile * 4, 16);
          renderSurface(resolved, tile);
          cmd.copyTextureToTexture(
            { texture: resolved },
            { texture: hdr, origin: [tile.x, tile.y] },
            [tile.w, tile.h],
          );
        }
        if (end < tiles.length) return false;
        cmd.clearBuffer(uniforms, s.tile * 4, 16);
      } else renderSurface(hdr);
      if (!last) return false;
      function renderSurface(
        resolve: GPUTexture,
        tile?: { w: number; h: number },
      ) {
        const query =
          stage === "color" && !moving && !transparent && !offscreen?.video
            ? visibility.next()
            : undefined;
        const pass = cmd.beginRenderPass({
          occlusionQuerySet: query?.set,
          colorAttachments: [
            {
              view: (targets?.color ?? hdr).createView(),
              resolveTarget: targets && last ? resolve.createView() : undefined,
              loadOp,
              storeOp: targets ? storeOp : "store",
            },
          ],
          depthStencilAttachment: {
            // Reuse the normal pass depth instead of rasterizing every strand again.
            ...(!targets
              ? { view: cameraDepth.createView(), depthReadOnly: true }
              : {
                  view: targets.depth.createView(),
                  depthClearValue: 1,
                  depthLoadOp: (!part && drawDepth
                    ? "clear"
                    : "load") as GPULoadOp,
                  depthStoreOp: (last ? "discard" : "store") as GPUStoreOp,
                }),
            stencilClearValue: 0,
            stencilLoadOp: loadOp,
            stencilStoreOp: storeOp,
          },
        });
        pass.setBindGroup(0, group);
        pass.setBindGroup(1, lightGroup);
        pass.setBindGroup(2, groundGroup);
        if (tile) pass.setScissorRect(0, 0, tile.w, tile.h);
        if (targets && drawDepth) {
          pass.setPipeline(pathDepth());
          paths(pass, part, count);
        }
        if (!depthOnly) {
          if (query) pass.beginOcclusionQuery(query.index);
          pass.setPipeline(materialPipeline(v, !targets).get());
          paths(pass, part, count, undefined, until);
        }
        if (last && banana) {
          pass.setPipeline(peel());
          pass.setVertexBuffer(0, banana.vertices);
          pass.setIndexBuffer(banana.indices, "uint16");
          pass.drawIndexed(banana.indices.size / 2);
        }
        if (query) pass.endOcclusionQuery();
        if (last && !normalDebug && !transparent) {
          pass.setPipeline(floors[Number(!targets)].get());
          pass.draw(3);
        }
        pass.end();
      }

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
      if (benchmarking || (exporting && sample + 1 < total)) {
        device.queue.submit([cmd.finish()]);
        return true;
      }
      // Resizing clears the visible frame. Keep it through all asynchronous batches.
      if (!offscreen && (width !== canvas.width || height !== canvas.height)) {
        canvas.width = width;
        canvas.height = height;
      }
      // An opaque canvas is black from configure() until its first presentation.
      if (!offscreen && !configured) {
        ctx.configure({
          device,
          format,
          usage: canvasUsage | GPUTextureUsage.TEXTURE_BINDING,
          alphaMode: "opaque",
        });
        configured = true;
      }
      const target = (
        offscreen && !offscreen.video
          ? offscreen.surface
          : (offscreen?.context ?? ctx).getCurrentTexture()
      ).createView();
      if (temporal) {
        // Keep the unblurred history for reprojection. Alpha holds depth here.
        const attachments: GPURenderPassColorAttachment[] = [
          {
            view: target,
            loadOp: "clear",
            storeOp: lens ? "discard" : "store",
          },
          {
            view: history[phase].texture.createView(),
            loadOp: "clear",
            storeOp: "store",
          },
        ];
        const orbitPass = cmd.beginRenderPass({
          colorAttachments: attachments,
        });
        orbitPass.setPipeline(orbit.get());
        orbitPass.setBindGroup(0, history[phase].group);
        orbitPass.draw(3);
        orbitPass.end();
      }
      if (lens)
        postFocus().resolve(
          cmd,
          target,
          temporal ? history[phase].texture : (average ?? hdr),
          transparent,
        );
      else if (!temporal) present(cmd, target, transparent);
      device.queue.submit([cmd.finish()]);
      if (!exporting && onFirstFrame) {
        const ready = onFirstFrame;
        onFirstFrame = undefined;
        void device.queue.onSubmittedWorkDone().then(ready, (error) => {
          if (!isLost()) onError(String(error));
        });
      }
      if (!moving && !exporting && !draft) previewSamples = sample + 1;
      if (moving) {
        motionQueue.track(
          device.queue.onSubmittedWorkDone(),
          quality,
          start,
          (error) => {
            if (!isLost())
              onError("WebGPU submission failed. " + String(error));
          },
        );
      }

      return true;
    }
  }
  // Compile the single-sample draft alongside the hardware benchmark.
  const draft = compare && !normalDebug && getDemoDraft?.();
  if (draft) {
    void materialPipeline(draft, true).prepare();
    void floors[1].prepare();
  }
  hardware = await hardwareGrade(info, slowNotifications, async () => {
    const scene = benchmarkScene();
    try {
      load(scene.model, true);
      return await measure(async () => {
        if (!frame(scene.view, false, "benchmark", 0, 1))
          throw Error("Benchmark interrupted");
        await device.queue.onSubmittedWorkDone();
      });
    } finally {
      buffers.forEach((b) => b.destroy());
      buffers = [];
      model = undefined;
      volumeKey = "";
    }
  });
  if (mobile || hardware === "low")
    motionPipelines = Promise.all([orbit.prepare(), floors[1].prepare()]);
  return {
    pickFocus,
    setQuality(next: PreviewMode) {
      if (mode === next) return;
      mode = next;
      quality = new MotionQuality(mobile, 60, mode, hardware);
      resetSamples();
      previous = undefined;
    },
    fitZoom: renderCore.fitZoom,
    stopRefinement() {
      if (!refining) return;
      // Keep the camera for the first orbit frame. Zero samples let a tap restart refinement.
      resetSamples();
    },
    get pending() {
      return motionQueue.pending ?? preparing;
    },
    load,
    discardFile,
    draw,
    async exportPng(
      state: View,
      standard: { width: number; height: number } | undefined,
      transparent: boolean,
      progress: ExportProgress,
    ) {
      return checkedPng(progress.signal, async () => {
        const blob = await renderPng();
        if (!transparent) await visibility.check();
        return blob;
      });

      async function renderPng() {
        if (standard && Math.max(standard.width, standard.height) > 2048)
          return tiledPng(state, standard, transparent, progress);
        const target = pngTarget(standard, transparent);
        try {
          const image = draw(state, false, target, progress);
          if (!image) throw Error("No preview");
          return await image;
        } finally {
          target.surface.destroy();
        }
      }
    },
    videoTarget(size: { width: number; height: number }, followLayer = false) {
      const surface = videoSurface(size);
      let directCopy: boolean | undefined;
      let pixels: ImageData | undefined;
      return {
        async draw(view: View, output: CanvasRenderingContext2D) {
          draw(view, false, {
            ...surface,
            focusZ: followLayer ? heights[view.layer - 1] : undefined,
          });
          // Some compositors accept drawImage(WebGPU) but copy only black.
          // Probe once before watermarking and keep the direct path when it works.
          if (directCopy !== false) {
            output.drawImage(surface.surface, 0, 0);
            if (directCopy === undefined) {
              const sample = output.getImageData(
                size.width / 2,
                size.height / 2,
                2,
                2,
              ).data;
              directCopy = sample.some(
                (channel, i) => i % 4 !== 3 && channel !== 0,
              );
            }
          }
          if (!directCopy) {
            const frame = await readPixels(
              device,
              surface.context.getCurrentTexture(),
            );
            try {
              pixels ??= output.createImageData(size.width, size.height);
              unpackPixels(frame.bytes, frame.bytesPerRow, frame.bgra, pixels);
              output.putImageData(pixels, 0, 0);
            } finally {
              frame.buffer.destroy();
            }
          }
          watermark(output);
        },
        close: () => surface.context.unconfigure(),
      };
    },
    destroy: () => {
      resetSamples();
      device.destroy();
    },
  };
}
