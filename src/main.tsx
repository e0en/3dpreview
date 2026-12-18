import { SavedScenes } from "./SavedScenes";
import { saved, remember } from "./preferences";
import { useTranslation, LanguageProvider, LanguagePicker } from "./i18n";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import {
  Play,
  Pause,
  Video,
  Share2,
  Link2,
  Copy,
  Box,
  Pipette,
  SquareDashed,
  Info,
  Settings,
  ExternalLink,
  Trash2,
  Layers,
  RefreshCw,
  RotateCcw,
  Minus,
  Plus,
  Maximize,
  Minimize,
  FolderOpen,
  Download,
  SlidersHorizontal,
  Image as Photo,
  Check,
  ChevronDown,
  ChevronUp,
  X,
  ShieldCheck,
  House,
  Sun,
  Moon,
  Monitor,
  Star,
  Grip,
  LoaderCircle,
} from "lucide-react";
import { ios, sharedLaunch, claimShare, type InstallPrompt } from "./pwa";
import { previewFrames } from "./previewFrames";
import { TouchCamera } from "./touch";
import {
  aspectLabel,
  fps,
  turnAngle,
  videoSize,
  standardSizes,
} from "./turntable";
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
  names,
  presets,
  presetButtons,
  colorMix,
  colorMixPreset,
  importedMaterial,
  matches,
  restoreMaterial,
  restorePresets,
  type CustomPreset,
  swatches,
  backgrounds,
  benchyMaterials,
  neutralLight,
  rgb,
  material,
  camera,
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
import lights from "./studio.json";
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

const backgroundOptions = backgrounds.map((background, index) => ({
  ...background,
  index,
}));
const backgroundColors = backgroundOptions.filter(
  (option) => option.floor === "paper",
);
const surfaces = backgroundOptions.filter(
  (option) => option.floor !== "paper" && option.floor !== "flat",
);

function demoBackground(example: Demo) {
  const floor = example.id === "twist-vase" ? "stone" : "mat";
  return backgrounds.findIndex((b) => b.floor === floor);
}

function isDark(color: string) {
  const [r, g, b] = rgb(color).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.18;
}

function contrast(color: string) {
  return isDark(color) ? "white" : "#191a1c";
}

function ColorInput({
  label,
  children,
  groupLabel = label,
  active = true,
  color,
  onChange,
  favorites,
  onFavorite,
}: {
  label: string;
  children: ReactNode;
  groupLabel?: string;
  active?: boolean;
  color: string;
  onChange: (value: string) => void;
  favorites: string[];
  onFavorite: (value: string) => void;
}) {
  const t = useTranslation();
  const hex = color.toUpperCase();
  const starred = favorites.includes(hex);
  const star = useRef<HTMLButtonElement>(null);
  return (
    <>
      <div className="row color-row">{label}</div>
      <div className="colors" role="group" aria-label={groupLabel}>
        {children}
        <div className="hex">
          <label
            className="pick"
            title={t("Pick a color")}
            style={{ backgroundColor: hex, color: contrast(hex) }}
          >
            <Pipette />
            <input
              aria-label={label}
              type="color"
              value={hex}
              onChange={(e) => onChange(e.target.value.toUpperCase())}
            />
          </label>
          <input
            aria-label={t("Hex") + " " + label.toLowerCase()}
            key={hex}
            defaultValue={hex}
            spellCheck={false}
            maxLength={7}
            pattern="#?([a-fA-F0-9]{3}|[a-fA-F0-9]{6})"
            title={t("Enter a 3 or 6 digit hex color")}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !active && e.currentTarget.value === hex)
                onChange(hex);
              if (e.key === "Escape") e.currentTarget.value = hex;
              if (e.key === "Enter" || e.key === "Escape")
                e.currentTarget.blur();
            }}
            onBlur={(e) => {
              const value = e.target.value.replace(/^#/, "").toUpperCase();
              const next =
                value.length === 3 ? value.replace(/./g, "$&$&") : value;
              e.target.value = hex;
              if (/^[A-F0-9]{6}$/.test(next) && "#" + next !== hex)
                onChange("#" + next);
            }}
          />
          <button
            ref={star}
            className="favorite"
            aria-label={t("Favorite color")}
            aria-pressed={starred}
            title={starred ? t("Remove favorite") : t("Save favorite")}
            onClick={() => onFavorite(hex)}
          >
            <Star fill={starred ? "currentColor" : "none"} />
          </button>
        </div>
      </div>
      {favorites.length > 0 && (
        <div
          className="favorites"
          role="group"
          aria-label={t("Favorite colors")}
        >
          <span>{t("Favorite colors")}</span>
          {favorites.map((c) => (
            <div key={c} className="favorite-swatch">
              <Swatch
                color={c}
                selected={active && c === hex}
                onChange={onChange}
              />
              <button
                type="button"
                className="remove-favorite"
                title={t("Remove favorite")}
                aria-label={t("Remove favorite") + " " + c}
                onClick={(event) => {
                  onFavorite(c);
                  if (event.detail === 0) star.current?.focus();
                }}
              >
                <X />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Swatch({
  color,
  name = color,
  selected,
  onChange,
}: {
  color: string;
  name?: string;
  selected: boolean;
  onChange: (color: string) => void;
}) {
  return (
    <button
      type="button"
      title={name}
      aria-label={name}
      style={{ backgroundColor: color, color: contrast(color) }}
      aria-pressed={selected}
      onClick={() => onChange(color)}
    >
      {selected && <Check />}
    </button>
  );
}

function ThemePicker() {
  const t = useTranslation();
  const [theme, setTheme] = useState(() => {
    const choice = saved("theme");
    return choice === "light" || choice === "dark" ? choice : "system";
  });
  useLayoutEffect(() => {
    const system = matchMedia("(prefers-color-scheme: dark)");
    const root = document.documentElement;
    function apply() {
      root.dataset.theme =
        theme === "system" ? (system.matches ? "dark" : "light") : theme;
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", getComputedStyle(root).backgroundColor);
    }
    apply();
    if (theme === "system") {
      system.addEventListener("change", apply);
      return () => system.removeEventListener("change", apply);
    }
  }, [theme]);
  return (
    <label className="theme">
      {theme === "system" ? (
        <Monitor />
      ) : theme === "light" ? (
        <Sun />
      ) : (
        <Moon />
      )}
      {t("Appearance")}
      <select
        aria-label={t("Appearance")}
        value={theme}
        onChange={(e) => {
          setTheme(e.target.value);
          remember("theme", e.target.value);
        }}
      >
        <option value="system">{t("System")}</option>
        <option value="light">{t("Light")}</option>
        <option value="dark">{t("Dark")}</option>
      </select>
    </label>
  );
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

function AppSettings({
  firstVisit,
  onClose,
}: {
  firstVisit: boolean;
  onClose: () => void;
}) {
  const t = useTranslation();
  const settings = useRef<HTMLDialogElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (firstVisit) {
      dialog.current!.showModal();
      remember("introSeen", "1");
    }
  }, [firstVisit]);
  return (
    <>
      <button
        className="settings-button"
        aria-label={t("Settings")}
        title={t("Settings")}
        aria-haspopup="dialog"
        onClick={() => settings.current!.showModal()}
      >
        <Settings />
      </button>
      <dialog
        ref={settings}
        className="about-dialog app-settings"
        aria-labelledby="settings-title"
        onKeyDown={(e) => e.stopPropagation()}
      >
        <form method="dialog">
          <div className="row">
            <h2 id="settings-title">{t("Settings")}</h2>
            <button aria-label={t("Close")}>
              <X />
            </button>
          </div>
          <LanguagePicker />
          <ThemePicker />
          <InstallApp />
          <button
            type="button"
            className="about-link"
            aria-label={t("About")}
            title={t("About")}
            aria-haspopup="dialog"
            onClick={() => {
              settings.current!.close();
              dialog.current!.showModal();
            }}
          >
            <Info />
            {t("About")}
          </button>
        </form>
      </dialog>
      <dialog
        ref={dialog}
        className="about-dialog"
        aria-labelledby="about-title"
        onKeyDown={(e) => e.stopPropagation()}
        onClose={onClose}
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
          <p>{t("Open STL, OBJ, STEP, 3MF, G-code or BGCode.")}</p>
          <p>
            {t(
              "Turn on Color mixing under Filament to preview how alternating layers blend.",
            )}
          </p>
          <div className="privacy">
            <ShieldCheck />
            {t("Files stay on your device.")}
          </div>
          <p>
            {t(
              "This browser keeps your last file preview. You can reopen or delete it from the demo screen.",
            )}
          </p>
          <p className="render-note">{t(renderWarning)}</p>
          <h3>{t("Limitations")}</h3>
          <ul>
            <li>{t("Mixed colors are approximate and may vary with zoom.")}</li>
            <li>{t("No printability checks or G-code export.")}</li>
            <li>
              {t(
                "Requires WebGPU. G-code and BGCode up to 1 GiB, other files up to 200 MiB.",
              )}
            </li>
          </ul>
          <p>{t("Not affiliated with Prusa Research or Printables.")}</p>
          <div className="row actions">
            <div className="license-links">
              <a href="https://2501.dev/" target="_blank" rel="author noopener">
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
            <button className="primary">
              {firstVisit ? t("Get started") : t("Done")}
            </button>
          </div>
        </form>
      </dialog>
    </>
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

function initialCamera(
  fitZoom: Awaited<ReturnType<typeof renderer>>["fitZoom"] | undefined,
  model: Model | undefined,
  canvas: HTMLCanvasElement | null,
) {
  if (!model || !canvas || !fitZoom) return camera;
  const { low, high } = model;
  const width = high[0] - low[0],
    depth = high[1] - low[1];
  return {
    ...camera,
    az: depth > width * 1.5 ? -30 : camera.az,
    el: model.framing?.el ?? camera.el,
    zoom: fitZoom(model, canvas.clientWidth, canvas.clientHeight),
  };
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
  const [hintPending, setHintPending] = useState(
    () => saved("turntableSeen") !== "1",
  );
  const [spinning, setSpinning] = useState(false);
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
  const canvas = useRef<HTMLCanvasElement>(null),
    input = useRef<HTMLInputElement>(null);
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
  const [state, set] = useState<View>(() => ({
    cam: camera,
    layer: 1,
    materials: [first(demo)],
    blend: false,
    bg: demoBackground(demo),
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
    [scene, showScene] = useState(false),
    [open, expand] = useState(false),
    [wide, focus] = useState(false);
  const [fatal, fail] = useState(""),
    [highMemory, setHighMemory] = useState(false),
    [progress, setProgress] = useState("Reading paths…"),
    [busy, loading] = useState(true),
    [message, notify] = useState(""),
    [drag, drop] = useState(false);
  const [custom, setCustom] = useState(() =>
    restorePresets(saved("filamentPresets")),
  );
  const [draft, setDraft] = useState<string | null>(null);
  function storePresets(next: CustomPreset[]) {
    if (!remember("filamentPresets", JSON.stringify(next))) {
      notify("Could not save presets. Check browser storage.");
      return false;
    }
    setCustom(next);
    return true;
  }
  const [favorite, fav] = useState(() =>
    Array.from(
      new Set(
        saved("favorites")
          ?.toUpperCase()
          .split(",")
          .filter((c) => /^#[0-9A-F]{6}$/.test(c)),
      ),
    ).slice(0, 10),
  );
  const current = state.materials[slot],
    cam = state.cam;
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
        if (!recording.current && liveAngle.current === null)
          gpu.current?.draw(latest.current, moving);
      },
    ),
  );
  const { cancelRender, render } = frames;
  const touches = useRef(new TouchCamera());
  const mouse = useRef<PointerEvent<HTMLCanvasElement> | null>(null);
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
      if (stopped || recording.current) return;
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
    let disposed = false;
    let failed = false;
    const resize = new ResizeObserver(() => {
      // ResizeObserver runs before paint. Waiting another frame stretches the old image.
      if (recording.current) return;
      frames.resize();
      const c = canvas.current;
      if (exportDialog.current?.open && c && c.clientHeight)
        updateExportSize(c);
    });
    resize.observe(canvas.current!);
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
      resize.disconnect();
      worker.current?.terminate();
      cancelRender();
      gpu.current?.destroy();
    };
  }, []);
  const renderedModel = useRef<Model | undefined>(undefined);
  useEffect(() => {
    if (model && !spinning && !recording.current) {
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
    ready,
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
    select(0);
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
    const cam = initialCamera(gpu.current?.fitZoom, m, canvas.current);
    set((s) => ({
      ...s,
      cam,
      bg: source ? s.bg : demoBackground(example),
      hidden: 0,
      banana: false,
      layer: m.layers.length,
      blend:
        !!m.colorMix ||
        (!source &&
          m.tools.some(
            (t) => demoMaterials.current.get(t)?.preset === colorMixPreset,
          )),
      materials: m.tools.map((t, i) => {
        if (!source) {
          if (m.tools.length === 1) return first(example);
          const custom = demoMaterials.current.get(t);
          if (custom) return custom;
          if (example.id === "benchy-indx-8t") return benchyMaterials[t];
        }
        return importedMaterial(m, i);
      }),
    }));
    expand(false);
  }
  const pending = useRef<File | undefined>(undefined);
  function change(patch: Partial<View>) {
    set((s) => ({ ...s, ...patch }));
  }
  function edit(patch: Partial<Material>) {
    const next = { ...current, ...patch };
    if (!file && model && model.tools.length > 1)
      demoMaterials.current.set(model.tools[slot], next);
    else if (!file) remember(`lastMaterial:${demo.id}`, JSON.stringify(next));
    change({
      ...(patch.preset === colorMixPreset && { blend: true }),
      materials: state.materials.map((m, i) => (i === slot ? next : m)),
    });
  }
  function zoom(f: number) {
    change({
      cam: { ...cam, zoom: Math.max(0.25, Math.min(15, cam.zoom * f)) },
    });
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    const { clientWidth, clientHeight } = e.currentTarget;
    if (e.pointerType === "touch") {
      const next = touches.current.move(
        e.nativeEvent,
        clientWidth,
        clientHeight,
      );
      if (next) change({ cam: next });
      return;
    }
    const prev = mouse.current;
    if (!prev || prev.pointerId !== e.pointerId) return;
    mouse.current = e;
    const dx = e.clientX - prev.clientX,
      dy = e.clientY - prev.clientY;
    if (e.shiftKey || e.buttons !== 1) {
      change({
        cam: {
          ...cam,
          x: cam.x + (2 * dx) / clientWidth,
          y: cam.y - (2 * dy) / clientHeight,
        },
      });
    } else
      change({
        cam: {
          ...cam,
          az: (cam.az - dx * 0.45) % 360,
          el: Math.max(-89, Math.min(89, cam.el + dy * 0.38)),
        },
      });
  }
  function endPointer(e: PointerEvent<HTMLCanvasElement>) {
    frames.end(e.pointerId);
    if (e.pointerType === "touch")
      touches.current.end(e.nativeEvent, e.type !== "pointerup");
    else if (mouse.current?.pointerId === e.pointerId) mouse.current = null;
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (exportDialog.current?.open) return;
      if (e.key === "Escape") {
        spin(false);
        focus(false);
        expand(false);
        setPlates([]);
      }
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement
      )
        return;
      if (e.key === "0") {
        spin(false);
        change({ cam: home() });
      }
      if (e.key === "+" || e.key === "=") zoom(1.2);
      if (e.key === "-") zoom(1 / 1.2);
      if (e.key === "ArrowUp" || e.key === "ArrowDown")
        change({
          layer: Math.min(
            model?.layers.length ?? 1,
            Math.max(1, state.layer + (e.key === "ArrowUp" ? 1 : -1)),
          ),
        });
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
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
  const settings = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (settings.current) settings.current.scrollTop = 0;
  }, [scene, open]);
  const background = backgrounds[state.bg];
  const paperColor =
    background.floor === "paper" ? background.color : state.customColor;
  function setPaperColor(customColor: string) {
    change({ bg: backgrounds.findIndex((b) => !b.color), customColor });
  }
  const count = model?.layers.length ?? 1;
  function toggleStar(color: string) {
    const next = favorite.includes(color)
      ? favorite.filter((x) => x !== color)
      : [color, ...favorite].slice(0, 10);
    remember("favorites", next.join(","));
    fav(next);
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
      <header>
        <img src="/icon.svg" alt="" />
        <h1>3D Print Preview</h1>
        <AppSettings
          firstVisit={firstVisit}
          onClose={() => setFirstVisit(false)}
        />
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={
            ios ? undefined : ".stl,.obj,.mtl,.step,.stp,.3mf,.gcode,.bgcode"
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
          disabled={!!fatal || (!model && busy)}
        >
          <FolderOpen />
          <span>{t("Open file")}</span>
        </button>
        <button
          className="primary"
          aria-label={t("Save PNG")}
          title={`${t("Save watermarked PNG.")} ${t(renderWarning)}`}
          aria-description={t(renderWarning)}
          aria-haspopup="dialog"
          disabled={!model || busy || !!fatal}
          onClick={() => openExport("png")}
        >
          <Download />
          <span>{t("Save PNG")}</span>
        </button>
        {!wide && videoButton}
      </header>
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
      <section className="viewport">
        <canvas
          ref={canvas}
          data-zoom={cam.zoom.toFixed(3)}
          aria-label={t(
            "3D print. Drag to rotate. Pinch or scroll to zoom. Tap then drag, or Shift-drag, to pan.",
          )}
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            frames.down(e.pointerId);
            const az = liveAngle.current ?? cam.az;
            spin(false);
            if (e.pointerType === "touch")
              touches.current.down(e.nativeEvent, { ...cam, az });
            else mouse.current = e;
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onLostPointerCapture={endPointer}
          onPointerMove={move}
          onWheel={(e) => zoom(Math.exp(-e.deltaY * 0.0015))}
        />
        <div
          className={
            isDark(background.color ?? state.customColor)
              ? "caption on-dark"
              : "caption"
          }
        >
          <div>
            <Box />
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
          </div>
          {model && (
            <p>
              {model.high
                .map((n, i) => (n - model.low[i]).toFixed(1))
                .join(" × ")}{" "}
              mm {plate}
              {model.sliceSettings && (
                <>
                  <br />
                  {model.sliceSettings.nozzle} {t("mm nozzle ·")}{" "}
                  {model.sliceSettings.layerHeight.toFixed(2)} {t("mm layers")}
                  {model.sliceSettings.spiralVase && t(" · Spiral vase")}
                </>
              )}
            </p>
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
        </div>
        <div className="tools">
          <button
            title={t("Fit view (0)")}
            onClick={() => {
              spin(false);
              change({ cam: home() });
            }}
          >
            <House />
          </button>
          <button title={t("Zoom in (+)")} onClick={() => zoom(1.2)}>
            <Plus />
          </button>
          <button title={t("Zoom out (-)")} onClick={() => zoom(1 / 1.2)}>
            <Minus />
          </button>
          <button
            title={spinning ? t("Pause turntable") : t("Play turntable")}
            aria-label={spinning ? t("Pause turntable") : t("Play turntable")}
            aria-pressed={spinning}
            aria-describedby={showHint ? "turntable-hint" : undefined}
            disabled={!model || busy || !!fatal}
            onClick={() => spin(!spinning)}
          >
            {spinning ? <Pause /> : <Play />}
            {showHint && (
              <span id="turntable-hint" role="tooltip">
                {t("Play turntable")}
              </span>
            )}
          </button>
          {wide && videoButton}
          <button
            title={wide ? t("Exit full view") : t("Full view")}
            onClick={() => focus(!wide)}
          >
            {wide ? <Minimize /> : <Maximize />}
          </button>
        </div>
        <div className="layer">
          <Layers />
          <strong>{t("Layer")}</strong>
          <input
            aria-label={t("Layer")}
            type="range"
            min={1}
            max={count}
            value={state.layer}
            style={{
              backgroundSize:
                (count === 1 ? 100 : (100 * (state.layer - 1)) / (count - 1)) +
                "% 100%",
            }}
            onChange={(e) => change({ layer: +e.target.value })}
          />
          <b>
            {state.layer} <em>/ {count}</em>
          </b>
        </div>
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
        {message && (
          <div role="status" className={busy ? "status notice" : "status"}>
            {t(message)}
            <button onClick={() => notify("")}>
              <X />
            </button>
          </div>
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
      </section>
      <aside className={open ? "expanded" : ""}>
        <nav>
          <button
            aria-pressed={!scene}
            onClick={() => {
              showScene(false);
              expand(true);
            }}
          >
            <SlidersHorizontal />
            {t("Filament")}
          </button>
          <button
            aria-pressed={scene}
            onClick={() => {
              showScene(true);
              expand(true);
            }}
          >
            <Photo />
            {t("Scene")}
          </button>
          <button
            className="mobile"
            aria-label={t("Toggle settings")}
            aria-expanded={open}
            onClick={() => expand(!open)}
          >
            {open ? <ChevronDown /> : <ChevronUp />}
          </button>
        </nav>
        <div
          ref={settings}
          className={scene ? "settings" : "settings filament"}
        >
          {!scene ? (
            <>
              {model && model.tools.length > 1 && (
                <div
                  className="filament-slots"
                  role="group"
                  aria-label={t("Filament slot")}
                >
                  {model.tools.map((n, i) => (
                    <button
                      key={n}
                      aria-pressed={i === slot}
                      title={state.materials[i].color}
                      style={{ order: n }}
                      onClick={() => select(i)}
                    >
                      <i
                        style={{ backgroundColor: state.materials[i].color }}
                      />
                      T{n}
                    </button>
                  ))}
                </div>
              )}
              <div className="library">
                <div className="row">
                  {t("Material presets")}
                  <button
                    className="reset"
                    onClick={() =>
                      edit(
                        (!file && model
                          ? demoDefault(demo.id, model.tools[slot])
                          : undefined) ??
                          (model ? importedMaterial(model, slot) : material()),
                      )
                    }
                  >
                    <RotateCcw /> {t("Reset")}
                  </button>
                </div>
                <div className="presets">
                  {presetButtons.map(({ id: i, color }) => {
                    const value = material(i, color ?? current.color);
                    return (
                      <button
                        key={i}
                        aria-pressed={matches(current, value)}
                        onClick={() => edit(value)}
                      >
                        <i
                          className={`orb o${i}`}
                          style={{ backgroundColor: value.color }}
                        />
                        {t(names[i])}
                      </button>
                    );
                  })}
                </div>
                <div className="row personal">
                  {t("My presets")}
                  <button className="reset" onClick={() => setDraft("")}>
                    <Plus /> {t("Save preset")}
                  </button>
                </div>
                {draft !== null && (
                  <form
                    className="savePreset"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const name = draft.trim();
                      if (
                        name &&
                        storePresets([
                          { name, settings: current },
                          ...custom.filter((p) => p.name !== name),
                        ])
                      )
                        setDraft(null);
                    }}
                  >
                    <input
                      required
                      autoFocus
                      maxLength={48}
                      placeholder={t("Preset name")}
                      aria-label={t("Preset name")}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                    />
                    <button disabled={!draft.trim()}>
                      {custom.some((p) => p.name === draft.trim())
                        ? t("Update")
                        : t("Save")}
                    </button>
                    <button
                      type="button"
                      aria-label={t("Cancel")}
                      onClick={() => setDraft(null)}
                    >
                      <X />
                    </button>
                  </form>
                )}
                {custom.map(({ name, settings }) => (
                  <div key={name} className="customPreset">
                    <button
                      aria-pressed={matches(current, settings)}
                      title={name}
                      onClick={() => edit(settings)}
                    >
                      <i
                        className={`orb o${settings.preset}`}
                        style={{ backgroundColor: settings.color }}
                      />
                      <span>{name}</span>
                      <small>{t(names[settings.preset])}</small>
                    </button>
                    <button
                      aria-label={t("Delete") + " " + name}
                      onClick={() => {
                        if (
                          window.confirm(
                            t("Delete “{name}”?").replace("{name}", () => name),
                          )
                        )
                          storePresets(custom.filter((p) => p.name !== name));
                      }}
                    >
                      <Trash2 />
                    </button>
                  </div>
                ))}
              </div>
              <hr />
              <ColorInput
                label={t("Color")}
                color={current.color}
                onChange={(color) => edit({ color })}
                favorites={favorite}
                onFavorite={toggleStar}
                groupLabel={t("Filament colors")}
              >
                {swatches.map((c) => (
                  <Swatch
                    key={c}
                    color={c}
                    selected={c === current.color.toUpperCase()}
                    onChange={(color) => edit({ color })}
                  />
                ))}
                {colorMix.map(({ name, settings }) => (
                  <Swatch
                    key={settings.color}
                    name={`${t("Color mixing")} · ${t(name)}`}
                    color={settings.color}
                    selected={settings.color === current.color.toUpperCase()}
                    onChange={(color) => edit({ color })}
                  />
                ))}
              </ColorInput>
              {(["rough", "clear"] as const).map((k) => (
                <label key={k}>
                  <span className="row">
                    {k === "rough" ? t("Roughness") : t("Transparency")}
                    <output>{current[k]}%</output>
                  </span>
                  <input
                    type="range"
                    aria-label={
                      k === "rough" ? t("Roughness") : t("Transparency")
                    }
                    value={current[k]}
                    style={{ backgroundSize: current[k] + "% 100%" }}
                    onChange={(e) => edit({ [k]: +e.target.value })}
                  />
                </label>
              ))}
              <hr />
              {(["Silk", "Particles", "Glitter"] as const).map((n, i) => {
                const k = n.toLowerCase() as "silk" | "particles" | "glitter";
                return (
                  <button
                    key={k}
                    className="row switch"
                    role="switch"
                    aria-checked={current[k]}
                    onClick={() => edit({ [k]: !current[k] })}
                  >
                    {[<Sun />, <Grip />, <Star />][i]}
                    {t(n)}
                    <i />
                  </button>
                );
              })}
              <button
                className="row switch"
                role="switch"
                title={t("Blend alternating layers across all filament slots")}
                aria-checked={state.blend}
                onClick={() => change({ blend: !state.blend })}
              >
                <Layers />
                {t("Color mixing")}
                <i />
              </button>
            </>
          ) : (
            <>
              <div className="row">
                {t("Lighting")}
                <button className="reset" onClick={() => change(neutralLight)}>
                  <RotateCcw /> {t("Reset")}
                </button>
              </div>
              <div className="lights" role="group" aria-label={t("Lighting")}>
                {lights.map(({ name }, i) => (
                  <button
                    key={name}
                    aria-pressed={state.light === i}
                    onClick={() => change({ light: i })}
                  >
                    <i />
                    {t(name)}
                  </button>
                ))}
              </div>
              <label className="light-control">
                <span>{t("Temp.")}</span>
                <input
                  className="temperature"
                  type="range"
                  min={2500}
                  max={10500}
                  step={100}
                  aria-label={t("Color temperature")}
                  aria-valuetext={state.temperature + " K"}
                  value={state.temperature}
                  onChange={(e) =>
                    change({ temperature: e.target.valueAsNumber })
                  }
                />
                <output>{state.temperature} K</output>
              </label>
              <label className="light-control">
                <span>{t("Intensity")}</span>
                <input
                  type="range"
                  max={200}
                  aria-label={t("Light intensity")}
                  aria-valuetext={state.intensity + "%"}
                  value={state.intensity}
                  style={{ backgroundSize: state.intensity / 2 + "% 100%" }}
                  onChange={(e) =>
                    change({ intensity: e.target.valueAsNumber })
                  }
                />
                <output>{state.intensity}%</output>
              </label>
              <ColorInput
                label={t("Background color")}
                color={paperColor}
                active={
                  background.floor === "paper" || background.floor === "flat"
                }
                onChange={setPaperColor}
                favorites={favorite}
                onFavorite={toggleStar}
              >
                {backgroundColors.map(({ name, color, index: i }) => (
                  <Swatch
                    key={name}
                    name={t(name)}
                    color={color}
                    selected={state.bg === i}
                    onChange={() => change({ bg: i })}
                  />
                ))}
              </ColorInput>
              <div className="row">{t("Background material")}</div>
              <div
                className="surfaces"
                role="group"
                aria-label={t("Background material")}
              >
                {surfaces.map(({ name, color, floor, index: i }) => (
                  <button
                    key={name}
                    title={t(name)}
                    aria-pressed={state.bg === i}
                    onClick={() => change({ bg: i })}
                  >
                    <b
                      className={floor}
                      style={{
                        backgroundColor: color,
                        color: contrast(color),
                      }}
                    >
                      {state.bg === i && <Check />}
                    </b>
                    {t(name)}
                  </button>
                ))}
              </div>
              <SavedScenes
                capture={() => ({
                  cam: { ...cam, az: liveAngle.current ?? cam.az },
                  light: state.light,
                  temperature: state.temperature,
                  intensity: state.intensity,
                  bg: state.bg,
                  customColor: state.customColor,
                })}
                apply={(scene) => {
                  spin(false);
                  change(scene);
                }}
                notify={notify}
              />
              <hr />
              <div className="row">{t("Visible paths")}</div>
              {["Support", "Wipe tower", "Skirt & brim"].map((n, i) => (
                <button
                  className="row switch"
                  key={n}
                  role="switch"
                  aria-checked={!(state.hidden & (1 << i))}
                  onClick={() => change({ hidden: state.hidden ^ (1 << i) })}
                >
                  {t(n)}
                  <i />
                </button>
              ))}
              <hr />
              <button
                className="row switch"
                role="switch"
                aria-checked={state.banana}
                onClick={() =>
                  change({ banana: !state.banana, cam: home(!state.banana) })
                }
              >
                {t("Banana for scale")}
                <i />
              </button>
              <p>
                {t(
                  "Drag to rotate. Pinch or scroll to zoom. To pan, tap once, then immediately drag with one finger, or Shift-drag with a mouse.",
                )}
              </p>
              <p>
                {t(
                  "Open STL, OBJ, STEP, 3MF, G-code or BGCode. Use Slice settings to adjust nozzle diameter, layer height and infill, or enable Spiral vase. Select a tool to edit its filament.",
                )}
              </p>
            </>
          )}
        </div>
        <footer>
          <ShieldCheck />
          {t("Files stay on your device")}
        </footer>
      </aside>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <LanguageProvider>
    <App />
  </LanguageProvider>,
);
