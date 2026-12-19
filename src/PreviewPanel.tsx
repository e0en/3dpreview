import {
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  type RefObject,
  type ReactNode,
} from "react";
import { Box, X } from "lucide-react";
import { useTranslation } from "./i18n";
import { saved, remember } from "./preferences";
import { PreviewViewport, PreviewSettings, isDark } from "./PreviewControls";
import { previewFrames } from "./previewFrames";
import { turnAngle } from "./turntable";
import {
  initialCamera,
  dimensions,
  type Bounds,
  type zoomFor,
} from "./framing";
import {
  camera,
  backgrounds,
  neutralLight,
  colorMixPreset,
  material,
  importedMaterial,
  type Material,
  type View,
} from "./material";
import type { Model } from "./path";

type PreviewModel = Bounds &
  Pick<Model, "tools" | "colors" | "colorMix" | "sliceSettings"> & {
    layers: number | number[];
  };
function layerCount(m: PreviewModel) {
  return typeof m.layers === "number" ? m.layers : m.layers.length;
}
type Renderer = {
  pending?: Promise<void>;
  fitZoom: ReturnType<typeof zoomFor>;
  stopRefinement(): void;
  pickFocus?(x: number, y: number): Promise<number | undefined>;
  draw(view: View, moving: boolean): void;
};
type Options = {
  gpu: RefObject<Renderer | null>;
  model?: PreviewModel;
  busy?: boolean;
  fatal?: string;
  firstVisit?: boolean;
  seconds?: number;
  recording?: RefObject<AbortController | null>;
  initial?: () => { lens?: View["lens"]; materials: Material[]; bg: number };
  onEdit?: (next: Material) => void;
  onResize?: (canvas: HTMLCanvasElement) => void;
};
export function usePreview({
  gpu,
  model,
  busy = false,
  fatal,
  firstVisit = false,
  seconds = 8,
  recording,
  initial,
  onEdit,
  onResize,
}: Options) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [message, notify] = useState("");
  const [hintPending, setHintPending] = useState(
    () => saved("turntableSeen") !== "1",
  );
  const [spinning, setSpinning] = useState(false);
  const [state, set] = useState<View>(() => ({
    cam: camera,
    layer: 1,
    blend: false,
    ...(initial?.() ?? { bg: 0, materials: [material()] }),
    light: 0,
    ...neutralLight,
    customColor: "#BAD4EF",
    hidden: 0,
    banana: false,
  }));
  function home(banana = state.banana) {
    return banana
      ? camera
      : initialCamera(gpu.current?.fitZoom, model, canvas.current);
  }
  const [slot, select] = useState(0),
    [open, expand] = useState(false),
    [wide, focus] = useState(false);
  const current = state.materials[slot];
  const latest = useRef(state);
  latest.current = state;
  const showHint =
    hintPending && !firstVisit && !!model && !busy && !fatal && !spinning;
  useEffect(() => {
    if (!showHint) return;
    remember("turntableSeen", "1");
    const dismiss = () => setHintPending(false);
    const timer = window.setTimeout(dismiss, 6000);
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", dismiss);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", dismiss);
    };
  }, [showHint]);

  const liveAngle = useRef<number | null>(null);
  function spin(active: boolean) {
    const az = liveAngle.current;
    if (!active && az !== null) {
      liveAngle.current = null;
      set((s) => ({ ...s, cam: { ...s.cam, az } }));
    }
    setSpinning(active);
  }
  const [frames] = useState(() =>
    previewFrames(
      () => gpu.current,
      (moving) => {
        if (!recording?.current && liveAngle.current === null)
          gpu.current?.draw(latest.current, moving);
      },
    ),
  );
  const { cancelRender, render } = frames;
  useLayoutEffect(() => {
    if (!spinning) return;
    cancelRender();
    gpu.current?.stopRefinement();
    const start = performance.now(),
      angle = liveAngle.current ?? latest.current.cam.az;
    let id: number,
      stopped = false;
    async function tick() {
      const r = gpu.current;
      if (!r) return;
      // A late GPU completion shouldn't cost another full display interval.
      if (r.pending) await r.pending;
      if (stopped || recording?.current) return;
      const az = turnAngle(angle, (performance.now() - start) / 1000, seconds);
      liveAngle.current = az;
      const view = latest.current;
      r.draw({ ...view, cam: { ...view.cam, az } }, true);
      id = requestAnimationFrame(tick);
    }
    id = requestAnimationFrame(tick);
    return () => {
      stopped = true;
      cancelAnimationFrame(id);
    };
  }, [spinning, seconds]);

  useEffect(() => {
    const resize = new ResizeObserver(() => {
      // ResizeObserver runs before paint. Waiting another frame stretches the old image.
      if (recording?.current) return;
      frames.resize();
      const c = canvas.current;
      if (c?.clientHeight) onResize?.(c);
    });
    resize.observe(canvas.current!);

    document.addEventListener("visibilitychange", frames.resize);
    return () => {
      resize.disconnect();
      cancelRender();
      document.removeEventListener("visibilitychange", frames.resize);
    };
  }, []);
  const renderedModel = useRef<PreviewModel | undefined>(undefined);
  useLayoutEffect(() => {
    if (model && !spinning && !recording?.current) {
      render(renderedModel.current === model);
      renderedModel.current = model;
    }
  }, [state, model, spinning]);
  useEffect(() => {
    if (message) {
      const id = setTimeout(() => notify(""), 5000);
      return () => clearTimeout(id);
    }
  }, [message]);
  function change(patch: Partial<View>) {
    set((s) => ({ ...s, ...patch }));
  }
  const [picking, showPicker] = useState<boolean | "miss">(false);
  const [mark, setMark] = useState<{ x: number; y: number } | null>(null);
  const pickId = useRef(0);
  function setPicking(active: boolean) {
    ++pickId.current;
    showPicker(active);
    if (active) setMark(null);
  }
  useEffect(() => setPicking(false), [model, busy, state.lens]);
  useEffect(() => {
    if (spinning) setPicking(false);
    setMark(null);
  }, [model, spinning, state.cam, state.layer, state.lens?.enabled]);
  useEffect(() => {
    if (!mark) return;
    const timer = setTimeout(() => setMark(null), 1100);
    return () => clearTimeout(timer);
  }, [mark]);
  async function pick(x: number, y: number) {
    const lens = state.lens;
    if (!lens?.enabled) return;
    const id = ++pickId.current;
    try {
      const depth = await gpu.current?.pickFocus?.(x, y);
      if (latest.current !== state || id !== pickId.current) return;
      if (depth === undefined) showPicker("miss");
      else {
        setMark({ x, y });
        change({ lens: { ...lens, focus: depth } });
      }
    } catch {
      if (id !== pickId.current) return;
      setPicking(false);
      notify("Could not set focus. Please try again.");
    }
  }
  function edit(patch: Partial<Material>) {
    const next = { ...current, ...patch };
    onEdit?.(next);
    change({
      ...(patch.preset === colorMixPreset && { blend: true }),
      materials: state.materials.map((m, i) => (i === slot ? next : m)),
    });
  }

  function show(m?: PreviewModel, override: Partial<View> = {}) {
    spin(false);
    select(0);
    expand(false);
    change({
      cam: initialCamera(gpu.current?.fitZoom, m, canvas.current),
      layer: m ? layerCount(m) : 1,
      materials: m
        ? m.tools.map((_, i) => importedMaterial(m, i))
        : [material()],
      banana: false,
      hidden: 0,
      blend: !!m?.colorMix,
      ...override,
    });
  }
  return {
    state,
    picking,
    setPicking,
    pick,
    mark,
    set,
    show,
    canvas,
    frames,
    spin,
    liveAngle,
    latest,
    slot,
    select,
    wide,
    notify,
    model,
    busy,
    fatal,
    home,
    change,
    open,
    expand,
    focus,
    spinning,
    showHint,
    edit,
    message,
  };
}

export function PreviewPanel({
  preview,
  title,
  plate,
  details,
  children,
  videoButton,
  fileInput,
  demoMaterial,
  onEscape,
}: {
  preview: ReturnType<typeof usePreview>;
  title: ReactNode;
  plate?: string;
  details?: ReactNode;
  children?: ReactNode;
  videoButton?: ReactNode;
  fileInput?: boolean;
  demoMaterial?: Material;
  onEscape?: () => void;
}) {
  const t = useTranslation();
  const {
    model,
    busy,
    fatal,
    state,
    change,
    spin,
    liveAngle,
    canvas,
    frames,
    home,
    wide,
    focus,
    spinning,
    showHint,
    expand,
    message,
    notify,
    slot,
    select,
    open,
    edit,
    picking,
    setPicking,
  } = preview;
  const controls = { state, change, spin, liveAngle, picking, setPicking };
  const dark = isDark(backgrounds[state.bg].color ?? state.customColor);
  return (
    <>
      <section className="viewport">
        <PreviewViewport
          pick={preview.pick}
          mark={preview.mark}
          {...controls}
          {...{
            canvas,
            frames,
            home,
            wide,
            focus,
            spinning,
            showHint,
            videoButton,
          }}
          count={model ? layerCount(model) : 1}
          disabled={!model || busy || !!fatal}
          escape={() => {
            focus(false);
            expand(false);
            onEscape?.();
          }}
        >
          {title && !picking && (
            <div className={dark ? "caption on-dark" : "caption"}>
              <div>
                <Box />
                {title}
              </div>
              {model && (
                <p>
                  {dimensions(model)} {plate}
                  {model.sliceSettings && (
                    <>
                      <br />
                      {model.sliceSettings.nozzle} {t("mm nozzle ·")}{" "}
                      {model.sliceSettings.layerHeight.toFixed(2)}{" "}
                      {t("mm layers")}
                      {model.sliceSettings.spiralVase && t(" · Spiral vase")}
                    </>
                  )}
                </p>
              )}
              {details}
            </div>
          )}
        </PreviewViewport>
        {children}
        {message && (
          <div role="status" className={busy ? "status notice" : "status"}>
            {t(message)}
            <button onClick={() => notify("")}>
              <X />
            </button>
          </div>
        )}
      </section>
      <PreviewSettings
        {...controls}
        {...{ model, slot, select, open, expand, edit, notify, demoMaterial }}
        home={home}
        fileInput={fileInput}
      />
    </>
  );
}
