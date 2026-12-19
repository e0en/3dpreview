import { PreviewPanel, usePreview } from "./PreviewPanel";
import { PreviewHeader } from "./PreviewHeader";
import { saved, remember } from "./preferences";
import { useTranslation, LanguageProvider } from "./i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowRight,
  Video,
  Share2,
  Link2,
  Copy,
  SquareDashed,
  Info,
  ExternalLink,
  Layers,
  RefreshCw,
  RotateCcw,
  FolderOpen,
  Download,
  ChevronDown,
  X,
  ShieldCheck,
  LoaderCircle,
} from "lucide-react";
import { ios, sharedLaunch, claimShare, type InstallPrompt } from "./pwa";
import { aspectLabel, fps, videoSize, standardSizes } from "./turntable";
import { requests, instantiate } from "./bridge";
import { compileCore } from "./core";
import { initialPngSamples, renderer, samplingEnabled } from "./gpu";
import type { Model } from "./path";
import {
  hasPreview,
  restorePreview,
  savePreview,
  type Preview,
} from "./previewCache";
import { demos, type Demo } from "./demo";
import {
  presets,
  colorMixPreset,
  importedMaterial,
  restoreMaterial,
  swatches,
  backgrounds,
  benchyMaterials,
  material,
  type Material,
  type View,
} from "./material";
import {
  defaults,
  nozzles,
  infillPatterns,
  minLayerHeight,
  layerStep,
  sliceRules,
  type SliceSettings,
} from "./sliceSettings";
import "./style.css";

const requestedDemo = sharedLaunch
  ? null
  : new URLSearchParams(location.search).get("demo");
const linkedDemo = demos.find(
  (d) =>
    d.id ===
    (requestedDemo === "multicolor" ? "benchy-indx-8t" : requestedDemo),
);

function demoDefault(id: Demo["id"], tool: number) {
  if (id === "gridfinity") return material(presets.pla.id, swatches[8]);
  if (id === "benchy") return material(presets.glossy.id, swatches[0]);
  if (id === "twist-vase") return material(presets.clear.id, "#35B878");
  return benchyMaterials[tool];
}

function first(example: Demo) {
  return (
    restoreMaterial(saved(`lastMaterial:${example.id}`)) ??
    demoDefault(example.id, 0)
  );
}

function demoBackground(example: Demo) {
  const floor = example.id === "twist-vase" ? "stone" : "mat";
  return backgrounds.findIndex((b) => b.floor === floor);
}

const renderWarning = "Never share renders as photos of prints.";

function InstallApp() {
  const t = useTranslation();
  const [prompt, setPrompt] = useState<InstallPrompt>();
  const [installed, setInstalled] = useState(
    () => matchMedia("(display-mode: standalone)").matches,
  );
  useEffect(() => {
    function ready(event: Event) {
      event.preventDefault();
      setPrompt(event as InstallPrompt);
    }
    function done() {
      setInstalled(true);
      setPrompt(undefined);
    }
    window.addEventListener("beforeinstallprompt", ready);
    window.addEventListener("appinstalled", done);
    return () => {
      window.removeEventListener("beforeinstallprompt", ready);
      window.removeEventListener("appinstalled", done);
    };
  }, []);
  if (installed) return null;
  return (
    <section className="install-help">
      <h3>{t("Add to Home Screen")}</h3>
      <p>
        <strong>iPhone / iPad</strong>{" "}
        {t(
          "· In Safari, tap Share → Add to Home Screen. Enable Open as Web App if shown, then tap Add.",
        )}
      </p>
      <p>
        <strong>Android</strong>{" "}
        {t("· In Chrome, tap ⋮ → Add to Home screen → Install.")}
      </p>
      {prompt && (
        <button
          type="button"
          className="outline"
          onClick={async () => {
            setPrompt(undefined);
            try {
              await prompt.prompt();
            } catch {
              /* The browser may withdraw the prompt. */
            }
          }}
        >
          <Download />
          {t("Install app")}
        </button>
      )}
    </section>
  );
}

function SliceDialog({
  rules,
  initial,
  filename,
  apply,
  close,
}: {
  rules: ReturnType<typeof sliceRules>;
  initial: SliceSettings;
  filename: string;
  apply: (settings: SliceSettings) => void;
  close: () => void;
}) {
  const t = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [nozzle, setNozzle] = useState(initial.nozzle);
  const [height, setHeight] = useState(initial.layerHeight.toFixed(2));
  const [spiralVase, setSpiralVase] = useState(initial.spiralVase);
  const [pattern, setPattern] = useState(initial.infillPattern);
  const [density, setDensity] = useState(String(initial.infillDensity));
  const { maxLayerHeight, settingsError } = rules;
  const max = maxLayerHeight(nozzle);
  const settings = {
    nozzle,
    layerHeight: Number(height),
    spiralVase,
    infillPattern: pattern,
    infillDensity: spiralVase
      ? initial.infillDensity
      : density === ""
        ? NaN
        : Number(density),
  };
  const error = settingsError(settings);
  const densitySlider = Math.min(100, Math.max(0, Number(density)));
  const slider = Math.min(max, Math.max(minLayerHeight, settings.layerHeight));
  useLayoutEffect(() => {
    dialog.current!.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="slice-dialog"
      aria-labelledby="slice-title"
      onClose={close}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!error) apply(settings);
        }}
      >
        <div className="row">
          <h2 id="slice-title">{t("Slice settings")}</h2>
          <button type="button" aria-label={t("Close")} onClick={close}>
            <X />
          </button>
        </div>
        <p>{filename}</p>
        <label className="row">
          {t("Nozzle diameter")}
          <select
            value={nozzle}
            onChange={(e) => {
              const size = Number(e.target.value);
              setNozzle(size);
              if (settings.layerHeight > maxLayerHeight(size))
                setHeight(maxLayerHeight(size).toFixed(2));
            }}
          >
            {nozzles.map((n) => (
              <option key={n} value={n}>
                {n} mm
              </option>
            ))}
          </select>
        </label>
        <label className="row">
          {t("Layer height (mm)")}
          <input
            type="number"
            min={minLayerHeight}
            max={max}
            step={layerStep}
            required
            value={height}
            onChange={(e) => setHeight(e.target.value)}
          />
        </label>
        <input
          type="range"
          aria-label={t("Adjust layer height")}
          min={minLayerHeight}
          max={max}
          step={layerStep}
          value={slider}
          style={{
            backgroundSize:
              ((slider - minLayerHeight) / (max - minLayerHeight)) * 100 +
              "% 100%",
          }}
          onChange={(e) => setHeight(Number(e.target.value).toFixed(2))}
        />
        <div className="row">
          <output>{minLayerHeight} mm</output>
          <output>{max.toFixed(2)} mm</output>
        </div>
        <button
          type="button"
          role="switch"
          className="row switch"
          aria-checked={spiralVase}
          onClick={() => setSpiralVase(!spiralVase)}
        >
          {t("Spiral vase")}
          <i />
        </button>
        {spiralVase ? (
          <p>
            {t(
              "Use one unpainted solid or open-ended STL or OBJ shell. Three base layers, one continuous wall, no infill or top layers.",
            )}
          </p>
        ) : (
          <>
            <label className="row">
              {t("Infill pattern")}
              <select
                value={pattern}
                disabled={densitySlider === 0 || densitySlider === 100}
                onChange={(e) =>
                  setPattern(infillPatterns[e.target.selectedIndex])
                }
              >
                {infillPatterns.map((name) => (
                  <option key={name} value={name}>
                    {t(name)}
                  </option>
                ))}
              </select>
            </label>
            <label className="row">
              {t("Infill density (%)")}
              <input
                type="number"
                min="0"
                max="100"
                step="1"
                required
                value={density}
                onChange={(e) => setDensity(e.target.value)}
              />
            </label>
            <input
              type="range"
              aria-label={t("Adjust infill density")}
              min="0"
              max="100"
              value={densitySlider}
              style={{ backgroundSize: densitySlider + "% 100%" }}
              onChange={(e) => setDensity(e.target.value)}
            />
            <div className="row">
              <output>0%</output>
              <output>100%</output>
            </div>
          </>
        )}
        {error && <p role="alert">{t(error)}</p>}
        <div className="row actions">
          <button
            type="button"
            className="reset"
            onClick={() => {
              setNozzle(defaults.nozzle);
              setPattern(defaults.infillPattern);
              setSpiralVase(defaults.spiralVase);
              setDensity(String(defaults.infillDensity));
              setHeight(defaults.layerHeight.toFixed(2));
            }}
          >
            <RotateCcw />
            {t("Reset")}
          </button>
          <button className="primary" disabled={!!error}>
            {t("Slice")}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function App() {
  const t = useTranslation();
  const [firstVisit, setFirstVisit] = useState(
    () => !sharedLaunch && !linkedDemo && saved("introSeen") !== "1",
  );
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (firstVisit) {
      dialog.current!.showModal();
      remember("introSeen", "1");
    }
  }, [firstVisit]);
  const [demoStartup, setDemoStartup] = useState<Promise<void>>();
  const [turntable, setTurntable] = useState(true);
  const [timelapse, setTimelapse] = useState(false);
  const [seconds, setSeconds] = useState(8);
  const [exportType, setExportType] = useState<"png" | "video" | null>(null);
  const [encodedVideo, setEncodedVideo] = useState<File | null>(null);
  const [sharing, setSharing] = useState(false);
  const png = exportType === "png";
  const [videoResolution, setVideoResolution] = useState("1280");
  const [transparent, setTransparent] = useState(false);
  const [pngSamples, setPngSamples] = useState(initialPngSamples);
  const [pngResolution, setPngResolution] = useState("native");
  const resolution = png ? pngResolution : videoResolution;
  const setResolution = png ? setPngResolution : setVideoResolution;
  const exportDialog = useRef<HTMLDialogElement>(null);
  const recording = useRef<AbortController | null>(null);
  const [fraction, setFraction] = useState<number | null>(null);
  const [exportError, setExportError] = useState("");
  const [aspect, setAspect] = useState(1);
  const [nativeRatio, setNativeRatio] = useState("1:1");
  function updateExportSize(c: HTMLCanvasElement) {
    setAspect(c.clientWidth / c.clientHeight);
    setNativeRatio(aspectLabel(c.width, c.height));
  }
  const exportSizes = png
    ? [...standardSizes, { width: 3840, height: 2160 }]
    : standardSizes;
  const standard = exportSizes.find(
    ({ width, height }) => resolution === width + "x" + height,
  );

  const [demo, setDemo] = useState<Demo>(
    () => linkedDemo ?? demos.find((d) => d.id === saved("demo")) ?? demos[0],
  );
  const demoMaterials = useRef(new Map<number, Material>());
  const [options, setOptions] = useState(defaults);
  const [sliceFile, setSliceFile] = useState<{
    filename: string;
    rules: ReturnType<typeof sliceRules>;
  }>();
  const input = useRef<HTMLInputElement>(null);
  const gpu = useRef<Awaited<ReturnType<typeof renderer>> | null>(null);
  const [previous, setPrevious] = useState<{
    model: Model;
    name: string;
    plate: string;
    view: View;
    slot: number;
  }>();
  const [canReopen, setCanReopen] = useState(false);
  const restoring = useRef<Promise<Preview | undefined> | null>(null);
  const [saving, setSaving] = useState<Model>();
  const [model, setModel] = useState<Model>(),
    [file, setFile] = useState<string>(),
    [plates, setPlates] = useState<string[]>([]),
    [plate, setPlate] = useState("");
  const [fatal, fail] = useState(""),
    [highMemory, setHighMemory] = useState(false),
    [progress, setProgress] = useState("Reading paths…"),
    [busy, loading] = useState(true),
    [drag, drop] = useState(false);
  const preview = usePreview({
    gpu,
    model,
    busy,
    fatal,
    firstVisit,
    seconds,
    recording,
    initial: () => ({ materials: [first(demo)], bg: demoBackground(demo) }),
    onEdit(next) {
      if (!file && model && model.tools.length > 1)
        demoMaterials.current.set(model.tools[slot], next);
      else if (!file) remember(`lastMaterial:${demo.id}`, JSON.stringify(next));
    },
    onResize(c) {
      if (exportDialog.current?.open) updateExportSize(c);
    },
  });
  const {
    canvas,
    spin,
    liveAngle,
    latest,
    state,
    set,
    slot,
    select,
    wide,
    notify,
  } = preview;
  const { cancelRender, render } = preview.frames;
  const cam = state.cam;
  useEffect(() => {
    let disposed = false;
    let failed = false;
    const cached =
      linkedDemo || sharedLaunch || saved("lastView") === "demo"
        ? null
        : restorePreview().catch(() => undefined);
    if (!cached)
      hasPreview()
        .then(setCanReopen)
        .catch(() => {});
    const incoming = sharedLaunch ? claimShare().catch(() => null) : null;
    const ready = renderer(canvas.current!, (reason) => {
      recording.current?.abort();
      spin(false);
      fail(reason);
    })
      .then((r) => {
        if (disposed) return r.destroy();
        gpu.current = r;
      })
      .catch((e) => {
        failed = true;
        worker.current?.terminate();
        worker.current = null;
        fail(e.message);
      });
    void Promise.all([incoming, cached])
      .then(async ([shared, preview]) => {
        if (disposed || failed) return;
        if (!preview && !sharedLaunch) {
          setDemoStartup(ready);
          load({ ready });
          return;
        }
        await ready;
        if (disposed || !gpu.current) return;
        if (preview) return displaySaved(preview);
        load({ source: shared ?? undefined });
        if (!shared)
          notify("Could not open the share. Share one file or use Open file.");
      })
      .catch((e) => fail(e.message));
    return () => {
      disposed = true;
      recording.current?.abort();
      worker.current?.terminate();
      gpu.current?.destroy();
    };
  }, []);
  const openDisabled = !!fatal || (!model && busy && !demoStartup);
  const starting = busy && !fatal && !sliceFile && !model;
  useEffect(() => {
    if (starting) return;
    if (import.meta.env.PROD && "serviceWorker" in navigator)
      navigator.serviceWorker.register("/sw.js").catch(() => {
        // A local HTTPS preview may support WebGPU without offline caching.
      });
  }, [starting]);
  const worker = useRef<Worker | null>(null);
  function stopLoad() {
    restoring.current = null;
    worker.current?.terminate();
    worker.current = null;
    setSliceFile(undefined);
    setDemoStartup(undefined);
    loading(false);
  }
  function openFiles(files: FileList) {
    if (!files.length) return;
    const pair = Array.from(files);
    const obj = pair.find((f) => /\.obj$/i.test(f.name)),
      mtl = pair.find((f) => /\.mtl$/i.test(f.name));
    if (files.length === 2 && obj && mtl) return load({ source: obj, mtl });
    if (files.length > 1 || mtl)
      return notify(
        "Choose one model, optionally with its OBJ material file (.mtl).",
      );
    load({ source: files[0] });
  }
  function load({
    source,
    path,
    example = demo,
    mtl,
    ready = gpu.current ? undefined : demoStartup,
  }: {
    source?: File;
    path?: string;
    example?: Demo;
    mtl?: File;
    ready?: Promise<void>;
  } = {}) {
    if ((!gpu.current && !ready) || recording.current) return;
    spin(false);
    if (
      source &&
      !/\.(gcode|bgcode|3mf|stl|obj|step|stp)$/i.test(source.name)
    ) {
      if (!model && !worker.current) load();
      return notify("Open STL, OBJ, STEP, 3MF, G-code or BGCode.");
    }
    restoring.current = null;
    worker.current?.terminate();
    setSliceFile(undefined);
    setHighMemory(false);
    setProgress("Reading paths…");
    loading(true);
    notify("");
    setPlates([]);
    const job = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
    });
    worker.current = job;

    job.onerror = () => {
      if (job !== worker.current) return;
      stopLoad();
      notify("Cannot process the file. Try a smaller print.");
    };
    job.onmessage = async ({
      data,
    }: {
      data: {
        model: Model;
        progress?: string;
        needsSettings?: boolean;
        warning?: boolean;
        error?: string;
        plates?: string[];
      };
    }) => {
      if (job !== worker.current) return;
      if (data.warning) return setHighMemory(true);
      if (data.needsSettings && source) {
        const module = await compileCore();
        if (job === worker.current)
          setSliceFile({
            filename: source.name,
            rules: sliceRules(requests(instantiate(module))),
          });
        return;
      }
      if (data.progress) return setProgress(data.progress);
      if (ready) await ready;
      if (job !== worker.current || !gpu.current) return;
      stopLoad();
      if (data.error) return notify(data.error);
      if (data.plates) {
        pending.current = source;
        setPlates(data.plates);
        return;
      }
      showModel(data.model, source?.name, path, example);
    };
    job.postMessage({
      sharedCore: true,
      file: source,
      mtl,
      demo: source ? undefined : example.id,
      plate: path,
      settings: source ? null : defaults,
    });
    // Let the worker read the model while the renderer compiles the shared core.
    compileCore().then(
      (module) => {
        if (job === worker.current) job.postMessage({ module });
      },
      () => {
        // Renderer initialization reports the failure and stops the worker.
      },
    );
  }
  function displaySaved(preview: Preview) {
    loading(false);
    setCanReopen(true);
    showModel(preview.model, preview.name, preview.plate, demo, true);
  }
  function returnToFile() {
    if (!previous) return;
    spin(false);
    notify("");
    setPlates([]);
    showModel(previous.model, previous.name, previous.plate, demo, true);
    set(previous.view);
    select(previous.slot);
  }
  async function reopen() {
    spin(false);
    loading(true);
    setHighMemory(false);
    setProgress("Restoring preview…");
    notify("");
    setPlates([]);
    const request = restorePreview();
    restoring.current = request;
    const preview = await request.catch(() => undefined);
    if (restoring.current !== request) return;
    restoring.current = null;
    if (preview) return displaySaved(preview);
    loading(false);
    setCanReopen(false);
    notify("Could not restore the preview. Open the file again.");
  }
  function showModel(
    m: Model,
    source: string | undefined,
    path: string | undefined,
    example: Demo,
    restored = false,
  ) {
    // The renderer releases its CPU buffers after upload.
    const chunks = m.chunks;
    try {
      gpu.current!.load(m, !source);
    } catch {
      if (restored) {
        load();
        return;
      }
      fail("Cannot process the file. Try a smaller print.");
      return;
    }
    if (source) setPrevious(undefined);
    else if (file && model)
      setPrevious({ model, name: file, plate, view: latest.current, slot });
    if (source && !restored) {
      setSaving(m);
      savePreview({ name: source, plate: path ?? "", model: { ...m, chunks } })
        .then(() => setCanReopen(true))
        .catch(() =>
          notify("Could not save this preview. Check browser storage."),
        )
        .finally(() =>
          setSaving((current) => (current === m ? undefined : current)),
        );
    }
    remember("lastView", source ? "file" : "demo");
    if (source && new URLSearchParams(location.search).has("demo")) {
      const url = new URL(location.href);
      url.searchParams.delete("demo");
      history.replaceState(null, "", url);
    }
    pending.current = undefined;
    if (source && m.sliceSettings) setOptions(m.sliceSettings);
    setModel(m);
    setFile(source);
    if (!source) {
      setDemo(example);
      remember("demo", example.id);
      if (example.id !== demo.id) {
        const url = new URL(location.href);
        url.searchParams.set("demo", example.id);
        history.replaceState(null, "", url);
      }
    }
    setPlate(path ?? "");
    preview.show(
      m,
      source
        ? {}
        : {
            bg: demoBackground(example),
            blend:
              !!m.colorMix ||
              m.tools.some(
                (t) => demoMaterials.current.get(t)?.preset === colorMixPreset,
              ),
            materials: m.tools.map((t, i) => {
              if (m.tools.length === 1) return first(example);
              return (
                demoMaterials.current.get(t) ??
                (example.id === "benchy-indx-8t"
                  ? benchyMaterials[t]
                  : importedMaterial(m, i))
              );
            }),
          },
    );
  }
  const pending = useRef<File | undefined>(undefined);
  const basename = file?.replace(/\.[^.]+$/, "") || demo.id;
  const buildLayers = timelapse && state.layer > 1;
  const canExport = png || turntable || buildLayers;
  const canShare =
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function" &&
    (png || (encodedVideo && navigator.canShare({ files: [encodedVideo] })));
  function openExport(type: "png" | "video") {
    const az = liveAngle.current;
    spin(false);
    gpu.current?.draw(az === null ? state : { ...state, cam: { ...cam, az } });
    updateExportSize(canvas.current!);
    setExportError("");
    setExportType(type);
  }
  useLayoutEffect(() => {
    if (exportType) exportDialog.current?.showModal();
  }, [exportType]);
  async function shareExport(file: File) {
    if (!navigator.canShare({ files: [file] })) {
      setExportError("This file cannot be shared. Save it instead.");
      return;
    }
    setExportError("");
    setSharing(true);
    try {
      await navigator.share({ files: [file] });
      exportDialog.current?.close();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        setExportError("Sharing failed. Save the file instead.");
    } finally {
      setSharing(false);
    }
  }
  async function saveExport(action: "download" | "copy" | "share" | "encode") {
    if (encodedVideo) {
      if (action === "share") return shareExport(encodedVideo);
      download(encodedVideo, encodedVideo.name);
      exportDialog.current?.close();
      return;
    }
    const r = gpu.current,
      target = canvas.current;
    if (!r || !target || recording.current || !canExport) return;
    const controller = new AbortController();
    recording.current = controller;
    const { signal } = controller;
    let exportContext: GPUCanvasContext | undefined;
    cancelRender();
    setFraction(0);
    setExportError("");
    try {
      if (png) {
        const tiled =
          standard && Math.max(standard.width, standard.height) > 2048;
        const surface =
          !tiled && (standard || transparent)
            ? r.exportTarget(standard, transparent)
            : undefined;
        exportContext = surface?.context;
        const progress = { signal, samples: pngSamples, update: setFraction };
        const image = tiled
          ? r.tiledPng(state, standard, transparent, progress)
          : r.draw(state, false, surface ?? true, progress);
        if (!image) throw Error("No preview");
        if (action === "copy") {
          await navigator.clipboard.write([
            new ClipboardItem({ "image/png": image }),
          ]);
          signal.throwIfAborted();
          notify("Image copied.");
          exportDialog.current?.close();
        } else {
          const blob = await image;
          signal.throwIfAborted();
          const name = basename + ".png";
          if (action === "share") {
            await shareExport(new File([blob], name, { type: blob.type }));
          } else {
            download(blob, name);
            exportDialog.current?.close();
          }
        }
        return;
      }
      const video = standard ?? videoSize(aspect, 1, +resolution);
      const surface = r.exportTarget(video);
      exportContext = surface.context;
      const { encodeVideo } = await import("./video");
      await r.prepareWatermark();
      const result = await encodeVideo(
        video,
        { turntable, timelapse: buildLayers, az: cam.az, layer: state.layer },
        seconds,
        signal,
        (output, { az, layer }) => {
          r.draw({ ...state, layer, cam: { ...cam, az } }, false, {
            ...surface,
            output,
          });
        },
        setFraction,
      );
      signal.throwIfAborted();
      const suffix =
        (turntable ? "-turntable" : "") + (buildLayers ? "-timelapse" : "");
      setEncodedVideo(
        new File([result.blob], basename + suffix + result.extension, {
          type: result.blob.type,
        }),
      );
    } catch (e) {
      if (signal.aborted) exportDialog.current?.close();
      else if (action === "copy")
        setExportError("Could not copy the image. Save the PNG instead.");
      else if (png)
        setExportError("Unable to export. Check browser permissions.");
      else
        setExportError(e instanceof Error ? e.message : "Video export failed.");
    } finally {
      exportContext?.unconfigure();
      recording.current = null;
      setFraction(null);
      render(false);
    }
  }
  function closeExport() {
    if (sharing) return;
    if (recording.current) recording.current.abort();
    else exportDialog.current?.close();
  }

  const videoButton = (
    <button
      className={wide ? undefined : "primary"}
      title={t("Export video")}
      aria-label={t("Export video")}
      aria-haspopup="dialog"
      disabled={!model || busy || !!fatal}
      onClick={() => openExport("video")}
    >
      <Video />
      {!wide && <span>{t("Export video")}</span>}
    </button>
  );
  return (
    <main
      className={wide ? "wide" : ""}
      onDragOver={(e) => {
        e.preventDefault();
        drop(true);
      }}
      onDragLeave={(e) => {
        if (
          !(e.relatedTarget instanceof Node) ||
          !e.currentTarget.contains(e.relatedTarget)
        )
          drop(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        drop(false);
        openFiles(e.dataTransfer.files);
      }}
    >
      <PreviewHeader
        icon="/icon.svg"
        name="3D Print Preview"
        settingsContent={(close) => (
          <>
            {" "}
            <InstallApp />
            <button
              type="button"
              className="about-link"
              aria-label={t("About")}
              title={t("About")}
              aria-haspopup="dialog"
              onClick={() => {
                close();
                dialog.current!.showModal();
              }}
            >
              <Info />
              {t("About")}
            </button>
          </>
        )}
        save={{
          title: t("Save watermarked PNG.") + " " + t(renderWarning),
          "aria-description": t(renderWarning),
          "aria-haspopup": "dialog",
          disabled: !model || busy || !!fatal,
          onClick: () => openExport("png"),
        }}
        afterSave={!wide && videoButton}
      >
        <dialog
          ref={dialog}
          className="about-dialog"
          onClose={() => setFirstVisit(false)}
          aria-labelledby="about-title"
          onKeyDown={(e) => e.stopPropagation()}
        >
          <form method="dialog">
            <div className="row">
              <img src="/icon.svg" alt="" />
              <h2 id="about-title">3D Print Preview</h2>
              <button aria-label={t("Close")}>
                <X />
              </button>
            </div>
            <p className="intro">{t("Preview layers, colors and finishes.")}</p>
            {firstVisit ? (
              <p>{t("This preview does not check printability.")}</p>
            ) : (
              <>
                <p>{t("Open STL, OBJ, STEP, 3MF, G-code or BGCode.")}</p>
                <p>
                  {t(
                    "Turn on Color mixing under Filament to preview how alternating layers blend.",
                  )}
                </p>
              </>
            )}
            <div className="privacy">
              <ShieldCheck />
              {t("Files stay on your device.")}
            </div>
            {!firstVisit && (
              <p>
                {t(
                  "This browser keeps your last file preview. You can reopen or delete it from the demo screen.",
                )}
              </p>
            )}
            <p className="render-note">{t(renderWarning)}</p>
            {firstVisit ? (
              <>
                <p className="independent">
                  {t(
                    "This is an independent project unaffiliated with Prusa Research or Printables.",
                  )}
                </p>
                <div className="intro-actions">
                  <button
                    type="button"
                    className="outline"
                    disabled={openDisabled}
                    onClick={() => {
                      dialog.current!.close();
                      input.current?.click();
                    }}
                  >
                    <FolderOpen />
                    {t("Open file")}
                  </button>
                  <button className="primary">
                    {t("Get started")}
                    <ArrowRight />
                  </button>
                </div>
              </>
            ) : (
              <>
                <h3>{t("Limitations")}</h3>
                <ul>
                  <li>
                    {t("Mixed colors are approximate and may vary with zoom.")}
                  </li>
                  <li>{t("No printability checks or G-code export.")}</li>
                  <li>
                    {t(
                      "Requires WebGPU. G-code and BGCode up to 1 GiB, other files up to 200 MiB.",
                    )}
                  </li>
                </ul>
                <p>
                  {t(
                    "This is an independent project unaffiliated with Prusa Research or Printables.",
                  )}
                </p>
                <div className="row actions">
                  <div className="license-links">
                    <a
                      href="https://2501.dev/"
                      target="_blank"
                      rel="author noopener"
                    >
                      {t("Created by e0en")} · 2501.dev <ExternalLink />
                    </a>
                    <a
                      href="https://github.com/e0en/3dpreview"
                      target="_blank"
                      rel="noopener"
                    >
                      {t("Source code on GitHub")} <ExternalLink />
                    </a>
                    <a href="/licenses.txt" target="_blank" rel="noopener">
                      {t("Third-party licenses")} <ExternalLink />
                    </a>
                  </div>
                  <button className="primary">{t("Done")}</button>
                </div>
              </>
            )}
          </form>
        </dialog>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={
            ios
              ? "application/octet-stream"
              : ".stl,.obj,.mtl,.step,.stp,.3mf,.gcode,.bgcode,model/stl,model/obj,model/mtl,model/3mf,model/step"
          }
          onChange={(e) => {
            if (e.target.files) openFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <button
          className="outline"
          aria-label={t("Open file")}
          title={t("Open STL, OBJ, STEP, 3MF, G-code or BGCode")}
          onClick={() => input.current?.click()}
          disabled={openDisabled}
        >
          <FolderOpen />
          <span>{t("Open file")}</span>
        </button>
      </PreviewHeader>
      <dialog
        className="slice-dialog export-dialog"
        ref={exportDialog}
        onClose={() => {
          setEncodedVideo(null);
          setExportType(null);
        }}
        aria-labelledby="export-title"
        onCancel={(e) => {
          e.preventDefault();
          closeExport();
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <h2 id="export-title">{png ? t("Save PNG") : t("Export video")}</h2>
        {encodedVideo && (
          <p role="status">
            {t("Encoding complete")} · {encodedVideo.name}
          </p>
        )}
        <div hidden={!!encodedVideo}>
          {!png && (
            <>
              <button
                className="row switch"
                role="switch"
                aria-checked={turntable}
                disabled={fraction !== null}
                onClick={() => setTurntable(!turntable)}
              >
                <RotateCcw /> {t("Turntable")} <i />
              </button>
              <button
                className="row switch"
                role="switch"
                aria-checked={buildLayers}
                disabled={fraction !== null || state.layer < 2}
                onClick={() => setTimelapse(!timelapse)}
              >
                <Layers /> {t("Timelapse")} <i />
              </button>
              <p aria-live="polite">
                {buildLayers
                  ? turntable
                    ? t(
                        "Rotate 360° while building from layer 1 to layer {layer}.",
                      ).replace("{layer}", String(state.layer))
                    : t(
                        "Build from layer 1 to layer {layer} with a fixed camera.",
                      ).replace("{layer}", String(state.layer))
                  : turntable
                    ? t(
                        "One seamless 360° turn. Enable repeat in your player to loop the video.",
                      )
                    : t("Select at least one animation to export.")}
                {state.layer < 2 &&
                  t(" Select layer 2 or higher to enable Timelapse.")}
              </p>
              <label className="row">
                {t("Duration")}
                <select
                  value={seconds}
                  disabled={fraction !== null}
                  onChange={(e) => setSeconds(+e.target.value)}
                >
                  {[4, 8, 12, 20].map((n) => (
                    <option key={n} value={n}>
                      {n} {t("s")}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <label className="row">
            {t("Resolution")}
            <select
              value={resolution}
              disabled={fraction !== null}
              onChange={(e) => setResolution(e.target.value)}
            >
              {png ? (
                <option value="native">
                  {t("Original size")} ({nativeRatio})
                </option>
              ) : (
                <optgroup label={t("Current aspect ratio")}>
                  {[720, 1280, 1920].map((n) => {
                    const { width, height } = videoSize(aspect, 1, n);
                    return (
                      <option key={n} value={n}>
                        {width} × {height} ({aspectLabel(width, height)})
                      </option>
                    );
                  })}
                </optgroup>
              )}
              <optgroup label={t("Standard sizes")}>
                {exportSizes.map(({ width, height }) => {
                  const id = width + "x" + height;
                  return (
                    <option key={id} value={id}>
                      {width} × {height} ({aspectLabel(width, height)})
                    </option>
                  );
                })}
              </optgroup>
            </select>
          </label>
          {png && (
            <label className="row">
              {t("Quality")}
              <select
                value={pngSamples}
                disabled={fraction !== null || !samplingEnabled}
                onChange={(e) => setPngSamples(+e.target.value)}
              >
                <option value={0}>{t("Automatic")}</option>
                <option value={1}>{t("Fast")} (1×)</option>
                <option value={4}>4×</option>
                <option value={16}>16×</option>
                <option value={64}>{t("Maximum")} (64×)</option>
                {![0, 1, 4, 16, 64].includes(initialPngSamples) && (
                  <option value={initialPngSamples}>
                    {initialPngSamples}×
                  </option>
                )}
              </select>
            </label>
          )}
          {png && (
            <button
              className="row switch"
              role="switch"
              aria-checked={transparent}
              disabled={fraction !== null}
              onClick={() => setTransparent(!transparent)}
            >
              <SquareDashed /> {t("Transparent background")} <i />
            </button>
          )}
          {standard && (
            <p>
              {t(
                "Center and zoom stay fixed. A different aspect ratio may crop or reveal more of the scene.",
              )}
            </p>
          )}
          {png ? (
            <p>
              {t("Save watermarked PNG.")} {t(renderWarning)}
            </p>
          ) : (
            <p>
              {t("Watermarked ·")} {fps}{" "}
              {t("fps · MP4 or WebM depending on your browser.")}
            </p>
          )}
          {fraction !== null && !sharing && (
            <div role="status">
              <progress value={fraction} aria-label={t("Export progress")} />{" "}
              {png
                ? t("Rendering") + " " + Math.floor(fraction * 100) + "%"
                : t("Encoding") + " " + Math.floor(fraction * 100) + "%"}
            </div>
          )}
          {png &&
            typeof navigator.clipboard?.write === "function" &&
            typeof ClipboardItem !== "undefined" && (
              <button
                className="outline copy-image"
                disabled={fraction !== null}
                onClick={() => saveExport("copy")}
              >
                <Copy />
                {t("Copy image")}
              </button>
            )}
        </div>
        {exportError && <p role="alert">{t(exportError)}</p>}
        <div className="row actions">
          <button className="reset" disabled={sharing} onClick={closeExport}>
            {t("Cancel")}
          </button>
          {!png && !encodedVideo ? (
            <button
              className="primary"
              disabled={fraction !== null || !canExport}
              onClick={() => saveExport("encode")}
            >
              <Video />
              {t("Start encoding")}
            </button>
          ) : (
            <>
              <button
                className={canShare ? "outline" : "primary"}
                disabled={sharing || fraction !== null}
                onClick={() => saveExport("download")}
              >
                <Download />
                {t("Download")}
              </button>
              {canShare && (
                <button
                  className="primary"
                  disabled={sharing || fraction !== null}
                  onClick={() => saveExport("share")}
                >
                  <Share2 />
                  {t("Share")}
                </button>
              )}
            </>
          )}
        </div>
      </dialog>
      {sliceFile && (
        <SliceDialog
          initial={options}
          {...sliceFile}
          close={() => {
            stopLoad();
            if (!model) load();
          }}
          apply={(settings) => {
            setSliceFile(undefined);
            worker.current?.postMessage({ settings });
          }}
        />
      )}
      <PreviewPanel
        preview={preview}
        banana
        plate={plate}
        videoButton={videoButton}
        onEscape={() => setPlates([])}
        demoMaterial={
          !file && model ? demoDefault(demo.id, model.tools[slot]) : undefined
        }
        title={
          <>
            {" "}
            {file ? (
              file
            ) : (
              <>
                <label className="demo-picker">
                  {demo.name} <ChevronDown />
                  <select
                    aria-label={t("Demo model")}
                    value={demo.id}
                    disabled={busy}
                    onChange={(e) => {
                      const choice = demos.find((d) => d.id === e.target.value);
                      if (choice) load({ example: choice });
                    }}
                  >
                    {demos.map((d) => (
                      <option value={d.id} key={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>
                <small>{t("DEMO")}</small>
                {typeof navigator.clipboard?.writeText === "function" && (
                  <button
                    className="demo-link"
                    title={t("Copy demo link")}
                    aria-label={t("Copy demo link")}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(
                          new URL("/?demo=" + demo.id, location.origin).href,
                        );
                        notify("Demo link copied.");
                      } catch {
                        notify("Could not copy the link.");
                      }
                    }}
                  >
                    <Link2 />
                  </button>
                )}
              </>
            )}
          </>
        }
        details={
          <>
            {" "}
            {saving && saving === model && <p>{t("Saving preview…")}</p>}
            {!file && (
              <details className="credits" key={demo.id}>
                <summary>{t("Credits")}</summary>
                <p>{t(demo.credit)}</p>
              </details>
            )}
            {model?.repair && (
              <p role="status" className="repair">
                <strong>
                  {model.repair === "winding"
                    ? t("Auto-fixed face orientation")
                    : model.repair === "base"
                      ? t("Rebuilt the flat base")
                      : model.repair === "vase"
                        ? t("Temporarily capped open rims for slicing")
                        : model.repair === "flap"
                          ? t("Removed a small dangling triangle")
                          : t("Auto-closed a small mesh gap")}
                </strong>
                <br />
                {t("Preview only. Original file unchanged.")}
              </p>
            )}
            {file ? (
              <button onClick={() => load()}>{t("Back to demo")}</button>
            ) : (
              (previous || canReopen) &&
              model && (
                <>
                  <button
                    disabled={busy || (!previous && !!saving) || !!exportType}
                    onClick={previous ? returnToFile : reopen}
                  >
                    {t(previous ? "Return to file" : "Reopen last file")}
                  </button>
                  {canReopen && (
                    <button
                      disabled={busy || !!saving}
                      onClick={async () => {
                        if (
                          !window.confirm(
                            t(
                              "Delete the saved preview? Your original file will stay unchanged.",
                            ),
                          )
                        )
                          return;
                        gpu.current!.discardFile();
                        setPrevious(undefined);
                        try {
                          await savePreview(undefined);
                          setCanReopen(false);
                        } catch {
                          notify(
                            "Could not clear the saved preview. Check browser storage.",
                          );
                        }
                      }}
                    >
                      {t("Delete saved preview")}
                    </button>
                  )}
                </>
              )
            )}
          </>
        }
      >
        {fatal ? (
          <div className="status failure" role="alert">
            {fatal.length <= 300 ? (
              t(fatal)
            ) : (
              <>
                <strong>{t("WebGPU could not render this scene.")}</strong>
                <details>
                  <summary>{t("Technical details")}</summary>
                  {fatal}
                </details>
              </>
            )}
            <button className="primary" onClick={() => location.reload()}>
              <RefreshCw /> {t("Reload")}
            </button>
          </div>
        ) : (
          busy &&
          !sliceFile && (
            <div className="status">
              <LoaderCircle />
              <span>
                {t(gpu.current ? progress : "Starting WebGPU…")}
                {highMemory && " · " + t("Memory use may be high")}
              </span>
              {model && <button onClick={stopLoad}>{t("Cancel")}</button>}
            </div>
          )
        )}
        {drag && (
          <div className="drop">
            {t("Drop STL, OBJ, STEP, 3MF, G-code or BGCode")}
          </div>
        )}
        {plates.length > 0 && (
          <div className="status choose">
            <strong>{t("Select a plate")}</strong>
            {plates.map((p) => (
              <button
                key={p}
                onClick={() => load({ source: pending.current, path: p })}
              >
                {p}
              </button>
            ))}
            <button onClick={() => setPlates([])}>{t("Cancel")}</button>
          </div>
        )}
      </PreviewPanel>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <LanguageProvider>
    <App />
  </LanguageProvider>,
);
