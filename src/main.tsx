import { PreviewPanel, usePreview } from "./PreviewPanel";
import { PreviewHeader } from "./PreviewHeader";
import { previewMode, previewModes } from "./quality";
import { saved, remember } from "./preferences";
import { useTranslation, LanguageProvider } from "./i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Monitor,
  ArrowRight,
  Link2,
  Info,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  FolderOpen,
  SlidersHorizontal,
  Download,
  ChevronDown,
  X,
  ShieldCheck,
  LoaderCircle,
} from "lucide-react";
import { ios, sharedLaunch, claimShare, type InstallPrompt } from "./pwa";
import {
  useExportSession,
  usePreviewExport,
  renderWarning,
} from "./PreviewExport";
import { requests, instantiate } from "./bridge";
import { compileCore } from "./core";
import {
  initialLens,
  initialPngSamples,
  renderer,
  samplingEnabled,
} from "./gpu";
import type { Model } from "./path";
import {
  droppedFiles,
  fileError,
  modelFiles,
  pickFiles,
  readOriginal,
  sourceStatus,
  type OpenFile,
  type SliceSource,
  type FileLinks,
} from "./modelFiles";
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

const vaseDefaults: SliceSettings = {
  ...defaults,
  nozzle: 0.6,
  layerHeight: 0.25,
  spiralVase: true,
};

function SliceDialog({
  reset,
  reslice,
  rules,
  initial,
  filename,
  apply,
  close,
}: {
  rules: ReturnType<typeof sliceRules>;
  reslice: boolean;
  reset: SliceSettings;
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
              setNozzle(reset.nozzle);
              setPattern(reset.infillPattern);
              setSpiralVase(reset.spiralVase);
              setDensity(String(reset.infillDensity));
              setHeight(reset.layerHeight.toFixed(2));
            }}
          >
            <RotateCcw />
            {t("Reset")}
          </button>
          <button className="primary" disabled={!!error}>
            {t(reslice ? "Reslice" : "Slice")}
          </button>
        </div>
      </form>
    </dialog>
  );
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
  const session = useExportSession();
  const { seconds, recording } = session;
  const [demo, setDemo] = useState<Demo>(
    () => linkedDemo ?? demos.find((d) => d.id === saved("demo")) ?? demos[0],
  );
  const demoMaterials = useRef(new Map<number, Material>());
  const [options, setOptions] = useState(defaults);
  const [original, setOriginal] = useState<SliceSource>();
  const links = original?.links;
  const [sourceMessage, setSourceMessage] = useState("");
  useEffect(() => {
    setSourceMessage("");
    if (!links) return;
    let revision = 0;
    const check = async () => {
      if (document.hidden) return;
      const id = ++revision;
      const message = await sourceStatus(links);
      if (id === revision) setSourceMessage(message);
    };
    void check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      revision++;
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [links]);
  const [sliceFile, setSliceFile] = useState<{
    reslice: boolean;
    reset: SliceSettings;
    filename: string;
    rules: ReturnType<typeof sliceRules>;
  }>();
  const input = useRef<HTMLInputElement>(null);
  const gpu = useRef<Awaited<ReturnType<typeof renderer>> | null>(null);
  const [previous, setPrevious] = useState<{
    model: Model;
    original?: SliceSource;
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
    [progress, setProgress] = useState("Loading demo model…"),
    [busy, loading] = useState(true),
    [firstFrame, setFirstFrame] = useState(false),
    [drag, drop] = useState(false);
  const [initialQuality] = useState(() => previewMode(saved("previewQuality")));
  const quality = useRef(initialQuality);
  const preview = usePreview({
    gpu,
    model,
    busy,
    fatal,
    firstVisit,
    seconds,
    recording,
    initial: () => ({
      lens: initialLens,
      materials: [first(demo)],
      bg: demoBackground(demo),
    }),
    onEdit(next) {
      if (!file && model && model.tools.length > 1)
        demoMaterials.current.set(model.tools[slot], next);
      else if (!file) remember(`lastMaterial:${demo.id}`, JSON.stringify(next));
    },
    onResize: session.onResize,
  });
  const {
    canvas,
    spin,

    latest,
    state,
    set,
    slot,
    select,
    wide,
    notify,
  } = preview;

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
    let paint = 0;
    let demoDraft: View | undefined;
    const ready = renderer(
      canvas.current!,
      (reason) => {
        recording.current?.abort();
        spin(false);
        fail(reason);
      },
      () => {
        if (disposed) return;
        // Keep the spinner through a paint opportunity for the first frame.
        paint = requestAnimationFrame(() => {
          paint = requestAnimationFrame(() => setFirstFrame(true));
        });
      },
      () => demoDraft,
    )
      .then((r) => {
        if (disposed) return r.destroy();
        r.setQuality(quality.current);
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
          if (demo.id === "benchy") demoDraft = latest.current;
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
      cancelAnimationFrame(paint);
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
  const fileRequest = useRef(0);
  function stopLoad() {
    restoring.current = null;
    worker.current?.terminate();
    worker.current = null;
    setSliceFile(undefined);
    setDemoStartup(undefined);
    loading(false);
  }
  function openFiles(files: OpenFile[]) {
    if (!files.length) return;
    const obj = files.find((f) => /\.obj$/i.test(f.file.name)),
      mtl = files.find((f) => /\.mtl$/i.test(f.file.name));
    if (files.length === 2 && obj && mtl) return load(modelFiles(obj, mtl));
    if (files.length > 1 || mtl)
      return notify(
        "Choose one model, optionally with its OBJ material file (.mtl).",
      );
    load(modelFiles(files[0]));
  }
  async function chooseFiles() {
    if (ios) return input.current?.click();
    const id = ++fileRequest.current;
    try {
      const files = await pickFiles();
      if (id !== fileRequest.current) return;
      if (files) openFiles(files);
      else input.current?.click();
    } catch (error) {
      if (
        id !== fileRequest.current ||
        (error instanceof DOMException && error.name === "AbortError")
      )
        return;
      input.current?.click();
    }
  }
  async function reslice() {
    if (!original) return load({ reslice: true });
    const id = ++fileRequest.current;
    try {
      const files = original.links
        ? await readOriginal(original.links, true)
        : original;
      if (id === fileRequest.current)
        load({ ...files, path: plate || undefined, reslice: true });
    } catch (error) {
      if (id === fileRequest.current) setSourceMessage(fileError(error));
    }
  }
  function load({
    source,
    path,
    example = demo,
    mtl,
    links,
    reslice = false,
    ready = gpu.current ? undefined : demoStartup,
  }: {
    source?: File;
    path?: string;
    example?: Demo;
    mtl?: File;
    links?: FileLinks;
    reslice?: boolean;
    ready?: Promise<void>;
  } = {}) {
    fileRequest.current++;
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
    setProgress(source ? "Opening file…" : "Loading demo model…");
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
    const reset =
      !source && example.id === "twist-vase" ? vaseDefaults : defaults;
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
      if (data.needsSettings) {
        const module = await compileCore();
        if (job === worker.current)
          setSliceFile({
            reslice,
            reset,
            filename: source?.name ?? example.name,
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
      const original = links ? { links } : source && { source, mtl };
      showModel(data.model, source?.name, path, example, {
        original: data.model.sliceSettings ? original : undefined,
        reslice,
      });
    };
    job.postMessage({
      sharedCore: true,
      file: source,
      mtl,
      demo: source ? undefined : example.id,
      plate: path,
      settings: source || reslice ? null : reset,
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
    showModel(preview.model, preview.name, preview.plate, demo, {
      restored: true,
      original: preview.links ? { links: preview.links } : undefined,
    });
  }
  function returnToFile() {
    if (!previous) return;
    fileRequest.current++;
    spin(false);
    notify("");
    setPlates([]);
    showModel(previous.model, previous.name, previous.plate, demo, {
      restored: true,
      original: previous.original,
    });
    set(previous.view);
    select(previous.slot);
  }
  async function reopen() {
    fileRequest.current++;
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
    {
      restored,
      original: nextOriginal,
      reslice,
    }: { restored?: boolean; original?: SliceSource; reslice?: boolean },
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
      setPrevious({
        model,
        original,
        name: file,
        plate,
        view: latest.current,
        slot,
      });
    setOriginal(nextOriginal);
    if (source && !restored) {
      setSaving(m);
      savePreview({
        name: source,
        links: nextOriginal?.links,
        plate: path ?? "",
        model: { ...m, chunks },
      })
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
    if (reslice && model) {
      const indices = m.tools.map((tool) => model.tools.indexOf(tool));
      select(Math.max(0, indices.indexOf(slot)));
      set((view) => ({
        ...view,
        layer: Math.max(
          1,
          Math.round((view.layer * m.layers.length) / model.layers.length),
        ),
        materials: indices.map(
          (old, i) => view.materials[old] ?? importedMaterial(m, i),
        ),
        hidden: indices.reduce(
          (mask, old, i) =>
            old >= 0 && view.hidden & (1 << old) ? mask | (1 << i) : mask,
          0,
        ),
      }));
      return;
    }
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
  const { exportModal, exportType, videoButton, save } = usePreviewExport(
    { ...preview, busy: busy || !firstFrame },
    session,
    gpu,
    basename,
    initialPngSamples,
    samplingEnabled,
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
        const id = ++fileRequest.current;
        droppedFiles(e.dataTransfer).then((files) => {
          if (id === fileRequest.current) openFiles(files);
        });
      }}
    >
      <PreviewHeader
        icon="/icon.svg"
        name="3DPreview"
        settingsContent={(close) => (
          <>
            <label className="theme">
              <Monitor />
              {t("Preview quality")}
              <select
                aria-label={t("Preview quality")}
                defaultValue={quality.current}
                onChange={(e) => {
                  const next = previewMode(e.target.value);
                  quality.current = next;
                  remember("previewQuality", next);
                  gpu.current?.setQuality(next);
                  preview.frames.render(false);
                }}
              >
                {Object.entries(previewModes).map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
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
        save={save}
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
              <h2 id="about-title">3DPreview</h2>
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
                      void chooseFiles();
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
            if (e.target.files)
              openFiles(Array.from(e.target.files, (file) => ({ file })));
            e.target.value = "";
          }}
        />
        <button
          className="outline"
          aria-label={t("Open file")}
          title={t("Open STL, OBJ, STEP, 3MF, G-code or BGCode")}
          onClick={chooseFiles}
          disabled={openDisabled}
        >
          <FolderOpen />
          <span>{t("Open file")}</span>
        </button>
      </PreviewHeader>
      {exportModal}
      {sliceFile && (
        <SliceDialog
          initial={
            sliceFile.reslice && model?.sliceSettings
              ? model.sliceSettings
              : options
          }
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
        fileInput
        preview={preview}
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
            {links && sourceMessage && (
              <p role="status">
                <strong>{t(sourceMessage)}</strong>
              </p>
            )}
            {(original || (!file && model?.sliceSettings)) && (
              <button
                className="reslice"
                aria-haspopup="dialog"
                disabled={busy || !!exportType || !!fatal}
                onClick={reslice}
              >
                <SlidersHorizontal />
                {t("Reslice")}
              </button>
            )}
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
          (busy || (model && !firstFrame)) &&
          !sliceFile && (
            <div className="status" role="status">
              <LoaderCircle />
              <span>
                {t(
                  !busy
                    ? "Drawing preview…"
                    : gpu.current
                      ? progress
                      : "Preparing preview…",
                )}
                {highMemory && " · " + t("Memory use may be high")}
              </span>
              {busy && model && (
                <button onClick={stopLoad}>{t("Cancel")}</button>
              )}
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
