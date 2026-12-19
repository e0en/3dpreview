import { motionPreview } from "./motion";
import { type Bounds, type CameraCore, zoomFor } from "../../src/framing";
import {
  backgrounds,
  colorBytes,
  renderMaterial,
  type View,
} from "../../src/material";
import { previewSize, MotionQuality, refinementDelay } from "../../src/quality";

declare const __CAMERA_WASM__: number[];
const cameraModule = new WebAssembly.Module(new Uint8Array(__CAMERA_WASM__));
const camera = new WebAssembly.Instance(cameraModule).exports as CameraCore & {
  direction(az: number, el: number, axis: number, component: number): number;
};
const fitZoom = zoomFor(camera);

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
    materials: v.materials.map(renderMaterial),
  };
}

export function nativePreview(
  canvas: HTMLCanvasElement,
  load: (slice?: Slice) => void,
  progress: (samples: number, settled?: boolean) => void,
  notify: (message: string) => void,
  transparent: () => boolean,
) {
  const socket = new WebSocket(document.body.dataset.endpoint!);
  socket.binaryType = "arraybuffer";
  let orbit = motionPreview(canvas, camera.direction);
  const ctx = canvas.getContext("2d")!;
  // The measured interval also includes GPU readback, IPC and the canvas copy.
  const quality = new MotionQuality(false, 30);
  let previousCamera: View["cam"] | undefined;
  let pending: Promise<void> | undefined,
    revision = 0,
    localMotion = false,
    released = false,
    loaded = false,
    timer = 0;
  function stopRefinement() {
    revision++;
    clearTimeout(timer);
  }
  function releaseIdle(id: number) {
    if (id !== revision || !orbit.ready) return;
    if (pending) {
      void pending.then(() => releaseIdle(id));
      return;
    }
    released = true;
    localMotion = true;
    request("release", () => {});
  }
  // The renderer answers each request in order. Keep only one frame in flight.
  function request(text: string, receive: (data: Reply | ArrayBuffer) => void) {
    if (socket.readyState !== WebSocket.OPEN) return;
    pending = new Promise<void>((resolve) => {
      const done = () => {
        localMotion = false;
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
        if (result.error && !text.startsWith("motion:")) notify(result.error);
        else receive(result);
      };
      socket.send(text);
    });
  }
  async function readMotion(key: string) {
    let bytes: ArrayBuffer | undefined;
    request("motion:" + key, (reply) => {
      if (reply instanceof ArrayBuffer) bytes = reply;
    });
    await pending;
    return bytes;
  }
  function sync() {
    if (pending || document.hidden) return;
    request("sync", (reply) => {
      if (reply instanceof ArrayBuffer) return;
      if (reply.empty && loaded) {
        stopRefinement();
        orbit.dispose();
        loaded = false;
        load();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      } else if (reply.tools) {
        stopRefinement();
        orbit.dispose();
        orbit = motionPreview(canvas, camera.direction);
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
    progress(0);
    if (motion && !transparent() && orbit.draw(view)) {
      if (released && !pending) {
        released = false;
        localMotion = true;
        request("prepare", () => {});
      }
      return;
    }
    const settings = quality.settings(motion);
    const temporal = settings.temporal && view.cam !== previousCamera;
    previousCamera = view.cam;
    const { width, height, displayScale } = previewSize(
      w,
      h,
      devicePixelRatio,
      settings.scale,
      4096,
    );
    const options = {
      ...nativeView(view, transparent()),
      width,
      height,
      viewport: [w, h],
      display_scale: displayScale,
      moving: temporal,
      temporal,
    };
    const start = performance.now();
    async function frame(samples: number) {
      if (pending) await pending;
      if (id !== revision || document.hidden) return;
      if (
        samples === 2 &&
        (options.transparent ||
          view.blend ||
          view.materials.some((m) => m.clear > 0))
      ) {
        if (orbit.allocated) {
          orbit.dispose();
          orbit = motionPreview(canvas, camera.direction);
        }
      } else if (samples === 2) {
        const current = () => id === revision && !document.hidden;
        await orbit.prepare(view, readMotion, current);
        if (!current()) return;
      }
      const before = performance.now();
      released = false;
      localMotion = !motion;
      request(JSON.stringify({ ...options, samples }), (data) => {
        const bytes = width * height * 4;
        const settled =
          !motion &&
          data instanceof ArrayBuffer &&
          data.byteLength === bytes + 1 &&
          new Uint8Array(data)[bytes] === 1;
        if (
          !(data instanceof ArrayBuffer) ||
          (!settled && data.byteLength !== bytes)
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
          new ImageData(new Uint8ClampedArray(data, 0, bytes), width, height),
          0,
          0,
        );
        orbit.hide();
        const now = performance.now();
        if (motion) quality.sample(before, now - before);
        else {
          progress(samples, settled);
          // Keep early feedback, then transfer one full RGBA frame per four samples.
          if (!settled && samples < targetSamples)
            timer = window.setTimeout(
              () => frame(Math.min(samples + 4, samples * 2, targetSamples)),
              refinementDelay(samples, now - start),
            );
          else if (orbit.ready)
            timer = window.setTimeout(() => releaseIdle(id), 800);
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
      // Local motion can interrupt readback. Native fallback still queues in frame().
      return localMotion && orbit.ready && !transparent() ? undefined : pending;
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
      orbit.dispose();
      clearInterval(poll);
      socket.onclose = null;
      socket.close();
    },
  };
}
