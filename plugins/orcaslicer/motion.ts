import { backgrounds, type View } from "../../src/material";
import { webglMotion } from "./webgl";

type Backend = ReturnType<typeof webglMotion>;
type Read = (key: string) => Promise<ArrayBuffer | undefined>;

export function motionPreview(
  base: HTMLCanvasElement,
  direction: Parameters<typeof webglMotion>[1],
) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText =
    "position:absolute;inset:0;pointer-events:none;visibility:hidden";
  let gl: Backend | undefined,
    targets: ReturnType<Backend["configure"]> | undefined;
  let ready = "",
    density = "",
    lighting = "",
    blocked = "";
  let disabled = false;
  function hide() {
    canvas.style.visibility = "hidden";
    gl?.reset();
  }
  function dispose() {
    delete base.dataset.motion;
    canvas.removeEventListener("webglcontextlost", lost);
    hide();
    ready = density = lighting = blocked = "";
    targets = undefined;
    gl = undefined;
    if (canvas.isConnected) {
      canvas.remove();
      canvas
        .getContext("webgl2")
        ?.getExtension("WEBGL_lose_context")
        ?.loseContext();
    }
  }
  function fail(error: unknown) {
    disabled = true;
    console.warn("Using native motion", error);
    dispose();
  }
  const lost = () => fail("context lost");
  canvas.addEventListener("webglcontextlost", lost);
  function key(view: View) {
    const { cam, ...scene } = view;
    return JSON.stringify([
      scene,
      base.clientWidth,
      base.clientHeight,
      devicePixelRatio,
    ]);
  }
  return {
    get ready() {
      return !!ready;
    },
    hide,
    dispose,
    async prepare(view: View, read: Read, current: () => boolean) {
      if (disabled || view.blend || view.materials.some((m) => m.clear > 0))
        return;
      const next = key(view);
      if (next === ready || next === blocked) return;
      try {
        if (!gl) {
          base.after(canvas);
          gl = webglMotion(canvas, direction);
        }
        const volume = JSON.stringify([view.layer, view.hidden]);
        const light = JSON.stringify([
          view.light,
          backgrounds[view.bg].floor === "oak",
        ]);
        const grid = volume !== density,
          lights = lighting !== light;
        const data = await read(JSON.stringify([grid, lights]));
        if (!current()) return;
        if (!data) {
          blocked = next;
          return;
        }
        ready = "";
        delete base.dataset.motion;
        const count = gl.update(data, grid, lights);
        density = volume;
        lighting = light;
        while (gl.uploaded < count) {
          const paths = await read("paths:" + gl.chunks);
          if (!current()) return;
          if (!paths) throw Error("Missing motion geometry");
          gl.paths(paths);
        }
        targets?.dispose();
        targets = gl.configure(
          base.clientWidth,
          base.clientHeight,
          view.cam.zoom,
        );
        targets.draw(view.cam);
        gl.reset();
        ready = next;
        base.dataset.motion = "webgl2";
      } catch (e) {
        fail(e);
      }
    },
    draw(view: View) {
      if (!targets || ready !== key(view)) return false;
      try {
        targets.draw(view.cam);
        canvas.style.visibility = "visible";
        return true;
      } catch (e) {
        fail(e);
        return false;
      }
    },
  };
}
