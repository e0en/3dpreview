import { type Bounds, type CameraCore, zoomFor } from "../../src/framing";
import { backgrounds, presets, type View } from "../../src/material";
import {
  livePixelBudget,
  MotionQuality,
  refinementDelay,
} from "../../src/quality";

declare const __CAMERA_WASM__: number[];
const cameraModule = new WebAssembly.Module(new Uint8Array(__CAMERA_WASM__));
const fitZoom = zoomFor(
  new WebAssembly.Instance(cameraModule).exports as CameraCore,
);

const names = Object.entries(presets)
  .sort((a, b) => a[1].id - b[1].id)
  .map(([name]) => name);
const colorBytes = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
export const targetSamples = 64;
export type Slice = Bounds & {
  tools: number[];
  colors: string[];
  layers: number;
};
type Reply = Bounds & {
  error?: string;
  saved?: string;
  empty?: boolean;
  slicing?: boolean;
  layers: number;
  tools?: { id: number; color: string | null }[];
};

export function nativeView(v: View, transparent: boolean) {
  const bg = backgrounds[v.bg];
  return {
    azimuth: v.cam.az,
    elevation: v.cam.el,
    zoom: v.cam.zoom,
    pan: [v.cam.x, v.cam.y],
    background:
      bg.floor === "paper"
        ? bg.name.toLowerCase()
        : bg.floor === "flat"
          ? { custom: colorBytes(v.customColor) }
          : bg.floor,
    transparent,
    light: v.light,
    temperature: v.temperature,
    intensity: v.intensity,
    blend: v.blend,
    layers: v.layer,
    hidden: ["Support", "Tower", "Brim"].filter((_, i) => v.hidden & (1 << i)),
    materials: v.materials.map((m) => ({
      preset: names[m.preset],
      color: colorBytes(m.color),
      roughness: m.rough / 100,
      transmission: m.clear / 100,
      silk: m.silk,
      particles: m.particles,
      glitter: m.glitter,
    })),
  };
}

export function nativePreview(
  canvas: HTMLCanvasElement,
  load: (slice?: Slice) => void,
  progress: (samples: number) => void,
  notify: (message: string) => void,
  transparent: () => boolean,
) {
  const socket = new WebSocket(document.body.dataset.endpoint!);
  socket.binaryType = "arraybuffer";
  const ctx = canvas.getContext("2d")!;
  // The measured interval also includes GPU readback, IPC and the canvas copy.
  const quality = new MotionQuality(false, 30);
  let previousCamera: View["cam"] | undefined;
  let pending: Promise<void> | undefined,
    revision = 0,
    loaded = false,
    timer = 0;
  function stopRefinement() {
    revision++;
    clearTimeout(timer);
  }
  // The renderer answers each request in order. Keep only one frame in flight.
  function request(text: string, receive: (data: Reply | ArrayBuffer) => void) {
    if (socket.readyState !== WebSocket.OPEN) return;
    pending = new Promise<void>((resolve) => {
      const done = () => {
        pending = undefined;
        resolve();
      };
      socket.onclose = () => {
        done();
        notify("Renderer disconnected. Reopen 3DPreview.");
      };
      socket.onmessage = ({ data }) => {
        done();
        const result = data instanceof ArrayBuffer ? data : JSON.parse(data);
        if (result.error) notify(result.error);
        else receive(result);
      };
      socket.send(text);
    });
  }
  function sync() {
    if (pending || document.hidden) return;
    request("sync", (reply) => {
      if (reply instanceof ArrayBuffer) return;
      if (reply.empty && loaded) {
        stopRefinement();
        loaded = false;
        load();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      } else if (reply.tools) {
        stopRefinement();
        const colors: string[] = [];
        for (const { id, color } of reply.tools) if (color) colors[id] = color;
        loaded = true;
        load({
          low: reply.low,
          high: reply.high,
          framing: reply.framing,
          colors,
          tools: reply.tools.map((t) => t.id),
          layers: reply.layers,
        });
      }
    });
  }
  socket.onopen = sync;
  socket.onerror = () => notify("Renderer disconnected. Reopen 3DPreview.");
  const poll = window.setInterval(sync, 1500);
  function draw(view: View, motion: boolean) {
    stopRefinement();
    const id = revision;
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!loaded || !w || !h || document.hidden) return;
    const settings = quality.settings(motion);
    const temporal = settings.temporal && view.cam !== previousCamera;
    previousCamera = view.cam;
    const ratio =
      settings.scale *
      Math.min(
        devicePixelRatio,
        Math.sqrt(livePixelBudget / (w * h)),
        4096 / Math.max(w, h),
      );
    const width = Math.max(1, Math.round(w * ratio)),
      height = Math.max(1, Math.round(h * ratio));
    const options = {
      ...nativeView(view, transparent()),
      width,
      height,
      moving: temporal,
      temporal,
    };
    const start = performance.now();
    progress(0);
    async function frame(samples: number) {
      if (pending) await pending;
      if (id !== revision || document.hidden) return;
      const before = performance.now();
      request(JSON.stringify({ ...options, samples }), (data) => {
        if (
          !(data instanceof ArrayBuffer) ||
          data.byteLength !== width * height * 4
        ) {
          notify("Invalid preview frame");
          return;
        }
        if (!motion && id !== revision) return;
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        ctx.putImageData(
          new ImageData(new Uint8ClampedArray(data), width, height),
          0,
          0,
        );
        const now = performance.now();
        if (motion) quality.sample(before, now - before);
        else {
          progress(samples);
          if (samples < targetSamples)
            timer = window.setTimeout(
              () => frame(Math.min(samples + 2, samples * 2)),
              refinementDelay(samples, now - start),
            );
        }
      });
    }
    void frame(1);
  }
  return {
    draw,
    fitZoom,
    stopRefinement,
    get pending() {
      return pending;
    },
    async save() {
      const id = revision;
      if (pending) await pending;
      if (id === revision && loaded)
        request("save", (reply) => {
          if (!(reply instanceof ArrayBuffer) && reply.saved)
            notify(reply.saved);
        });
    },
    destroy() {
      stopRefinement();
      clearInterval(poll);
      socket.onclose = null;
      socket.close();
    },
  };
}
