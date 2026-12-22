// Warm the HTTP cache shared with module workers. The worker owns retries and errors.
(() => {
  const params = new URLSearchParams(location.search);
  if (params.has("share") || navigator.serviceWorker?.controller) return;
  const demo = params.get("demo");
  if (demo && demo !== "benchy") return;
  if (!demo) {
    try {
      const saved = localStorage.getItem("demo");
      if (
        localStorage.getItem("lastView") === "file" ||
        (saved && saved !== "benchy")
      )
        return;
    } catch {
      // The viewer also defaults to Benchy when storage is unavailable.
    }
  }
  for (const url of document.currentScript.dataset.assets.split(" "))
    fetch(url)
      .then((response) => response.arrayBuffer())
      .catch(() => {});
})();
