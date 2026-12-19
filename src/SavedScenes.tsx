import { useState } from "react";
import { Bookmark, ChevronDown, Ellipsis, Plus, X } from "lucide-react";
import { useTranslation } from "./i18n";
import {
  backgrounds,
  camera,
  defaultLens,
  neutralLight,
  type View,
} from "./material";
import { remember, saved } from "./preferences";
import lights from "./studio.json";

const key = "savedScenes:v1";
type Scene = Pick<
  View,
  "cam" | "light" | "temperature" | "intensity" | "bg" | "customColor" | "lens"
>;
type Entry = { name: string; scene: Scene };

function viewLabel(elevation: number) {
  if (elevation >= 60) return "From above";
  if (elevation <= -60) return "From below";
  return Math.abs(elevation) < 10 ? "Level view" : "Angled view";
}

function restore(): Entry[] {
  const data = saved(key);
  if (!data) return [];
  try {
    const list = JSON.parse(data);
    if (!Array.isArray(list)) return [];
    const entries: Entry[] = [];
    for (const item of list) {
      if (
        typeof item?.name !== "string" ||
        !item.name.trim() ||
        entries.some((e) => e.name === item.name)
      )
        continue;
      const { name, cam, temperature, intensity, customColor } = item;
      const light = lights.findIndex((l) => l.name === item.light);
      const bg = backgrounds.findIndex((b) => b.name === item.bg);
      const validCamera =
        cam &&
        [cam.az, cam.el, cam.zoom, cam.x, cam.y].every(Number.isFinite) &&
        Math.abs(cam.el) <= 89 &&
        cam.zoom >= 0.25 &&
        cam.zoom <= 15;
      entries.push({
        name,
        scene: {
          lens:
            item.lens &&
            typeof item.lens.enabled === "boolean" &&
            Number.isFinite(item.lens.blur) &&
            item.lens.blur > 0 &&
            item.lens.blur <= 4 &&
            (item.lens.focus === "nearest" ||
              (Number.isFinite(item.lens.focus) &&
                Math.abs(item.lens.focus) <= 100))
              ? {
                  enabled: item.lens.enabled,
                  blur: item.lens.blur,
                  focus: item.lens.focus,
                }
              : defaultLens,
          light: light < 0 ? 0 : light,
          bg: bg < 0 ? 0 : bg,
          temperature:
            Number.isFinite(temperature) &&
            temperature >= 2500 &&
            temperature <= 10500
              ? temperature
              : neutralLight.temperature,
          intensity:
            Number.isFinite(intensity) && intensity >= 0 && intensity <= 200
              ? intensity
              : neutralLight.intensity,
          customColor:
            typeof customColor === "string" &&
            /^#[0-9a-f]{6}$/i.test(customColor)
              ? customColor
              : "#BAD4EF",
          cam: validCamera
            ? { az: cam.az, el: cam.el, zoom: cam.zoom, x: cam.x, y: cam.y }
            : camera,
        },
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function SavedScenes({
  capture,
  apply,
  notify,
}: {
  capture: () => Scene;
  apply: (scene: Scene) => void;
  notify: (message: string) => void;
}) {
  const t = useTranslation();
  const [entries, setEntries] = useState(restore);
  const [open, setOpen] = useState(false);
  const [actions, setActions] = useState<string>();
  const [draft, setDraft] = useState<{ name: string; original?: string }>();
  const name = draft?.name.trim();
  const duplicate = entries.some(
    (e) => e.name === name && e.name !== draft?.original,
  );

  function closeEditor() {
    setDraft(undefined);
    setActions(undefined);
  }
  function store(next: Entry[]) {
    // Persist names so reordering a palette does not change saved scenes.
    const data = next.map(({ name, scene }) => ({
      name,
      ...scene,
      light: lights[scene.light].name,
      bg: backgrounds[scene.bg].name,
    }));
    if (!remember(key, JSON.stringify(data))) {
      notify("Could not save scenes. Check browser storage.");
      return;
    }
    setEntries(next);
    closeEditor();
    setOpen(next.length > 0);
  }
  function overwrite(name: string) {
    const question = t("Replace “{name}” with the current scene?");
    if (window.confirm(question.replace("{name}", () => name)))
      store(
        entries.map((e) => (e.name === name ? { name, scene: capture() } : e)),
      );
  }
  function remove(name: string) {
    if (
      window.confirm(t("Delete scene “{name}”?").replace("{name}", () => name))
    )
      store(entries.filter((e) => e.name !== name));
  }
  const editor = draft && (
    <form
      className="savePreset"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name || duplicate) return;
        if (draft.original)
          store(
            entries.map((e) =>
              e.name === draft.original ? { ...e, name } : e,
            ),
          );
        else store([{ name, scene: capture() }, ...entries]);
      }}
    >
      <input
        autoFocus
        required
        maxLength={48}
        aria-label={t("Scene name")}
        placeholder={t("Scene name")}
        value={draft.name}
        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
      />
      <button disabled={!name || duplicate}>
        {t(draft.original ? "Rename" : "Save")}
      </button>
      <button type="button" aria-label={t("Cancel")} onClick={closeEditor}>
        <X />
      </button>
    </form>
  );
  return (
    <div
      className="saved-scenes"
      onKeyDown={(e) => {
        if (e.key === "Escape" && (actions || draft)) {
          e.stopPropagation();
          closeEditor();
        }
      }}
    >
      {entries.length > 0 && (
        <button
          className="scene-heading"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            closeEditor();
          }}
        >
          <Bookmark />
          {t("Saved scenes")} <span>{entries.length}</span>
          <ChevronDown />
        </button>
      )}
      {open &&
        entries.map(({ name, scene }) => {
          const bg = backgrounds[scene.bg];
          return (
            <div key={name}>
              <div className="scene-item">
                <button
                  title={name}
                  onClick={() => {
                    closeEditor();
                    apply(scene);
                  }}
                >
                  <i
                    style={{ backgroundColor: bg.color ?? scene.customColor }}
                  />
                  <span>
                    {name}
                    <small>
                      {t(lights[scene.light].name)} · {t(bg.name)} ·{" "}
                      {t(viewLabel(scene.cam.el))}
                    </small>
                  </span>
                </button>
                <button
                  aria-label={t("Scene options") + " " + name}
                  aria-expanded={actions === name}
                  onClick={() => {
                    setDraft(undefined);
                    setActions(actions === name ? undefined : name);
                  }}
                >
                  <Ellipsis />
                </button>
              </div>
              {draft?.original === name
                ? editor
                : actions === name && (
                    <div className="scene-actions">
                      <button
                        onClick={() => setDraft({ name, original: name })}
                      >
                        {t("Rename")}
                      </button>
                      <button onClick={() => overwrite(name)}>
                        {t("Update")}
                      </button>
                      <button onClick={() => remove(name)}>
                        {t("Delete")}
                      </button>
                    </div>
                  )}
            </div>
          );
        })}
      {(!entries.length || open) &&
        (draft && !draft.original ? (
          editor
        ) : (
          <button
            className="scene-add"
            onClick={() => {
              setActions(undefined);
              setDraft({ name: "" });
            }}
          >
            <Plus />
            {t("Save current scene")}
          </button>
        ))}
      {duplicate && (
        <span role="alert">{t("This scene name is already in use.")}</span>
      )}
    </div>
  );
}
