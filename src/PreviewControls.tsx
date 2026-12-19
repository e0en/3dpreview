import { useTranslation } from "./i18n";
import { SavedScenes } from "./SavedScenes";
import { saved, remember } from "./preferences";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  Play,
  Pause,
  Pipette,
  Crosshair,
  Trash2,
  Layers,
  RotateCcw,
  Minus,
  Plus,
  Maximize,
  Minimize,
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
} from "lucide-react";
import { previewFrames } from "./previewFrames";
import { TouchCamera } from "./touch";
import type { Model } from "./path";
import {
  names,
  presetButtons,
  colorMix,
  importedMaterial,
  matches,
  restorePresets,
  type CustomPreset,
  swatches,
  backgrounds,
  neutralLight,
  rgb,
  material,
  type Material,
  type View,
} from "./material";
import lights from "./studio.json";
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

export function isDark(color: string) {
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

export function ThemePicker() {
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

type Controls = {
  picking: boolean | "miss";
  setPicking: (value: boolean) => void;
  state: View;
  change: (patch: Partial<View>) => void;
  spin: (active: boolean) => void;
  liveAngle: React.RefObject<number | null>;
};
export function PreviewViewport({
  picking,
  setPicking,
  pick,
  mark,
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
  disabled,
  showHint,
  videoButton,
  count,
  escape,
  children,
}: Controls & {
  mark: { x: number; y: number } | null;
  pick: (x: number, y: number) => void;
  canvas: React.RefObject<HTMLCanvasElement | null>;
  frames: ReturnType<typeof previewFrames>;
  home: () => View["cam"];
  wide: boolean;
  focus: (active: boolean) => void;
  spinning: boolean;
  disabled: boolean;
  showHint?: boolean;
  videoButton?: ReactNode;
  count: number;
  escape: () => void;
  children?: ReactNode;
}) {
  const t = useTranslation();
  const cam = state.cam;
  const touches = useRef(new TouchCamera());
  const mouse = useRef<PointerEvent<HTMLCanvasElement> | null>(null);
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
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") {
        spin(false);
        if (picking) setPicking(false);
        else escape();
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
            count,
            Math.max(1, state.layer + (e.key === "ArrowUp" ? 1 : -1)),
          ),
        });
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  return (
    <>
      <canvas
        ref={canvas}
        style={picking ? { cursor: "crosshair" } : undefined}
        data-zoom={cam.zoom.toFixed(3)}
        aria-label={t(
          "3D print. Drag to rotate. Pinch or scroll to zoom. Tap then drag, or Shift-drag, to pan.",
        )}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          if (picking) {
            if (!e.isPrimary || e.button !== 0 || disabled) return;
            const rect = e.currentTarget.getBoundingClientRect();
            pick(
              (e.clientX - rect.left) / rect.width,
              (e.clientY - rect.top) / rect.height,
            );
            return;
          }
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
      {children}
      {mark && (
        <span
          role="status"
          aria-label={t("Focus set")}
          className="focus-mark"
          style={{ left: mark.x * 100 + "%", top: mark.y * 100 + "%" }}
        />
      )}
      {picking && (
        <div className="pick-hint">
          <Crosshair />
          <span role="status">
            {picking === "miss"
              ? t("No print at this point. Pick a point on the model.")
              : t("Pick a point on the model")}
          </span>
          <button onClick={() => setPicking(false)} aria-label={t("Cancel")}>
            <X />
          </button>
        </div>
      )}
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
          disabled={disabled}
          onClick={() => spin(!spinning)}
        >
          {spinning ? <Pause /> : <Play />}
          {showHint && (
            <span id="turntable-hint" role="tooltip">
              {t("Play turntable")}
            </span>
          )}
        </button>
        {wide && state.lens?.enabled && (
          <button
            title={t("Pick focus on model")}
            aria-pressed={!!picking}
            disabled={disabled}
            onClick={() => {
              spin(false);
              setPicking(!picking);
            }}
          >
            <Crosshair />
          </button>
        )}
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
    </>
  );
}
export function PreviewSettings({
  picking,
  setPicking,
  state,
  change,
  spin,
  liveAngle,
  model,
  slot,
  select,
  open,
  expand,
  edit,
  notify,
  home,
  fileInput,
  demoMaterial,
}: Controls & {
  model?: Pick<Model, "tools" | "colors" | "colorMix">;
  slot: number;
  select: (index: number) => void;
  open: boolean;
  expand: (active: boolean) => void;
  edit: (patch: Partial<Material>) => void;
  notify: (text: string) => void;
  home: (banana: boolean) => View["cam"];
  fileInput?: boolean;
  demoMaterial?: Material;
}) {
  const t = useTranslation();
  const [scene, showScene] = useState(false);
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
  const settings = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (settings.current) settings.current.scrollTop = 0;
  }, [scene, open]);
  const { lens } = state;
  const background = backgrounds[state.bg];
  const paperColor =
    background.floor === "paper" ? background.color : state.customColor;
  function setPaperColor(customColor: string) {
    change({ bg: backgrounds.findIndex((b) => !b.color), customColor });
  }
  function toggleStar(color: string) {
    const next = favorite.includes(color)
      ? favorite.filter((x) => x !== color)
      : [color, ...favorite].slice(0, 10);
    remember("favorites", next.join(","));
    fav(next);
  }
  return (
    <aside className={open ? "expanded" : ""}>
      <nav>
        <button
          aria-pressed={!scene}
          onClick={() => {
            setPicking(false);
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
      <div ref={settings} className={scene ? "settings" : "settings filament"}>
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
                    <i style={{ backgroundColor: state.materials[i].color }} />T
                    {n}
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
                      demoMaterial ??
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
                onChange={(e) => change({ intensity: e.target.valueAsNumber })}
              />
              <output>{state.intensity}%</output>
            </label>
            {lens && (
              <div
                className="lens"
                role="group"
                aria-label={t("Depth of field")}
              >
                <button
                  className="row switch"
                  role="switch"
                  aria-checked={lens.enabled}
                  onClick={() =>
                    change({ lens: { ...lens, enabled: !lens.enabled } })
                  }
                >
                  {t("Depth of field")}
                  <i />
                </button>
                {lens.enabled && (
                  <>
                    <label className="light-control">
                      <span>{t("Blur")}</span>
                      <input
                        type="range"
                        min={0.1}
                        max={4}
                        step={0.1}
                        aria-label={t("Blur strength")}
                        aria-valuetext={lens.blur.toFixed(1) + "%"}
                        value={lens.blur}
                        style={{
                          backgroundSize:
                            ((lens.blur - 0.1) / 3.9) * 100 + "% 100%",
                        }}
                        onChange={(e) =>
                          change({
                            lens: { ...lens, blur: e.target.valueAsNumber },
                          })
                        }
                      />
                      <output>{lens.blur.toFixed(1)}%</output>
                    </label>
                    <button
                      className="pick-focus"
                      aria-pressed={!!picking}
                      disabled={!model}
                      onClick={() => {
                        spin(false);
                        setPicking(!picking);
                      }}
                    >
                      {picking ? <X /> : <Crosshair />}
                      {picking
                        ? t("Cancel focus selection")
                        : t("Pick focus on model")}
                    </button>
                    <p>
                      {t(
                        "Focus stays at the same distance as the model turns.",
                      )}
                    </p>
                  </>
                )}
              </div>
            )}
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
                lens: state.lens,
                light: state.light,
                temperature: state.temperature,
                intensity: state.intensity,
                bg: state.bg,
                customColor: state.customColor,
              })}
              apply={(scene) => {
                spin(false);
                change({ ...scene, lens: lens ? scene.lens : undefined });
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
            {fileInput && (
              <p>
                {t(
                  "Open STL, OBJ, STEP, 3MF, G-code or BGCode. Use Slice settings to adjust nozzle diameter, layer height and infill, or enable Spiral vase. Select a tool to edit its filament.",
                )}
              </p>
            )}{" "}
          </>
        )}
      </div>
      <footer>
        <ShieldCheck />
        {t("Files stay on your device")}
      </footer>
    </aside>
  );
}
