import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { Download, SquareDashed, X } from "lucide-react";
import {
  LanguagePicker,
  LanguageProvider,
  useTranslation,
} from "../../src/i18n";
import {
  PreviewSettings,
  PreviewViewport,
  ThemePicker,
  isDark,
} from "../../src/PreviewControls";
import {
  camera,
  material,
  importedMaterial,
  neutralLight,
  backgrounds,
  colorMixPreset,
  type Material,
  type View,
} from "../../src/material";
import { previewFrames } from "../../src/previewFrames";
import { turnAngle } from "../../src/turntable";
import icon from "../../public/icon.svg?inline";
import "../../src/style.css";
import "./preview.css";
import { nativePreview, targetSamples, type Slice } from "./native";

function Preview() {
  const t = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const gpu = useRef<ReturnType<typeof nativePreview> | null>(null);
  const [model, setModel] = useState<Slice>();
  const [state, set] = useState<View>({
    cam: camera,
    light: 0,
    ...neutralLight,
    layer: 1,
    materials: [material()],
    blend: false,
    bg: 0,
    customColor: "#BAD4EF",
    hidden: 0,
    banana: false,
  });
  const [slot, select] = useState(0),
    [open, expand] = useState(false),
    [wide, focus] = useState(false);
  const [samples, progress] = useState(0),
    [message, notify] = useState("");
  const [transparent, setTransparent] = useState(false);
  const [spinning, setSpinning] = useState(false);
  const liveAngle = useRef<number | null>(null);
  const latest = useRef({ state, transparent });
  latest.current = { state, transparent };
  function spin(active: boolean) {
    const az = liveAngle.current;
    if (!active && az !== null) {
      liveAngle.current = null;
      set((s) => ({ ...s, cam: { ...s.cam, az } }));
    }
    setSpinning(active);
  }
  function change(patch: Partial<View>) {
    set((s) => ({ ...s, ...patch }));
  }
  function edit(patch: Partial<Material>) {
    change({
      ...(patch.preset === colorMixPreset && { blend: true }),
      materials: state.materials.map((m, i) =>
        i === slot ? { ...m, ...patch } : m,
      ),
    });
  }
  const [frames] = useState(() =>
    previewFrames(
      () => gpu.current,
      (moving) => {
        const { state, transparent } = latest.current;
        if (liveAngle.current === null)
          gpu.current?.draw(state, moving, transparent);
      },
    ),
  );
  useEffect(() => {
    const target = canvas.current!;
    const renderer = nativePreview(
      target,
      (slice) => {
        frames.cancelRender();
        spin(false);
        select(0);
        setModel(slice);
        progress(0);
        change({
          cam: camera,
          layer: slice?.layers ?? 1,
          materials: slice
            ? slice.tools.map((_, i) => importedMaterial(slice, i))
            : [material()],
          blend: false,
        });
      },
      progress,
      notify,
    );
    gpu.current = renderer;
    const resize = new ResizeObserver(frames.resize);
    resize.observe(target);
    document.addEventListener("visibilitychange", frames.resize);
    return () => {
      resize.disconnect();
      document.removeEventListener("visibilitychange", frames.resize);
      frames.cancelRender();
      renderer.destroy();
    };
  }, []);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => notify(""), 5000);
    return () => clearTimeout(timer);
  }, [message]);
  const rendered = useRef<Slice | undefined>(undefined);
  useLayoutEffect(() => {
    if (model && !spinning) frames.render(rendered.current === model);
    rendered.current = model;
  }, [model, state, transparent, spinning]);
  useLayoutEffect(() => {
    if (!spinning) return;
    frames.cancelRender();
    gpu.current?.stopRefinement();
    const start = performance.now(),
      angle = latest.current.state.cam.az;
    let id: number,
      stopped = false;
    async function tick() {
      const r = gpu.current!;
      if (r.pending) await r.pending;
      if (stopped) return;
      const az = turnAngle(angle, (performance.now() - start) / 1000, 8);
      liveAngle.current = az;
      const { state, transparent } = latest.current;
      r.draw({ ...state, cam: { ...state.cam, az } }, true, transparent);
      id = requestAnimationFrame(tick);
    }
    id = requestAnimationFrame(tick);
    return () => {
      stopped = true;
      cancelAnimationFrame(id);
    };
  }, [spinning]);
  const controls = { state, change, spin, liveAngle };
  const dark =
    !transparent && isDark(backgrounds[state.bg].color ?? state.customColor);
  return (
    <main className={wide ? "wide" : ""}>
      <header>
        <img src={icon} alt="" />
        <h1>3D Print Preview</h1>
        <LanguagePicker />
        <ThemePicker />
        <button
          className="outline"
          title={t("Transparent background")}
          aria-label={t("Transparent background")}
          aria-pressed={transparent}
          onClick={() => setTransparent(!transparent)}
        >
          <SquareDashed />
        </button>
        <button
          className="primary"
          disabled={!model || samples !== targetSamples || spinning}
          onClick={() => gpu.current?.save()}
        >
          <Download />
          {t("Save PNG")}
        </button>
      </header>
      <section className={transparent ? "viewport transparent" : "viewport"}>
        <PreviewViewport
          {...controls}
          {...{ canvas, frames, wide, focus, spinning }}
          count={model?.layers ?? 1}
          disabled={!model}
          home={() => camera}
          escape={() => {
            focus(false);
            expand(false);
          }}
        >
          {model && (
            <div className={dark ? "caption on-dark" : "caption"}>
              <div>
                {t(
                  document.body.dataset.exported === "yes"
                    ? "Exported file"
                    : "Latest slice",
                )}
                <small>{samples ? samples + " / " + targetSamples : "…"}</small>
              </div>
            </div>
          )}
        </PreviewViewport>
        {!model && !message && (
          <div className="status">
            {t("Slice a plate in OrcaSlicer to start.")}
          </div>
        )}
        {message && (
          <div className="status" role="status">
            {t(message)}
            <button onClick={() => notify("")}>
              <X />
            </button>
          </div>
        )}
      </section>
      <PreviewSettings
        {...controls}
        {...{ model, slot, select, open, expand, edit, notify }}
      />
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <LanguageProvider>
    <Preview />
  </LanguageProvider>,
);
