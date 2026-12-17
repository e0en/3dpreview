import { saved } from "./preferences";

const language = saved("language");
if (
  language === "ko" ||
  (language !== "en" && /^ko(-|$)/i.test(navigator.language))
) {
  document.documentElement.lang = "ko";
  for (const el of document.querySelectorAll<HTMLElement>("[data-ko]")) {
    if (el instanceof HTMLImageElement) el.alt = el.dataset.ko!;
    else el.textContent = el.dataset.ko!;
  }
}
