export const ios =
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export const sharedLaunch = new URLSearchParams(location.search).has("share");

export function claimShare(): Promise<File | null> {
  const id = new URLSearchParams(location.search).get("share");
  history.replaceState(null, "", "/");
  const worker = navigator.serviceWorker?.controller;
  if (!worker || !id) return Promise.resolve(null);
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    function finish(file: File | null) {
      clearTimeout(timeout);
      port1.close();
      resolve(file);
    }
    const timeout = window.setTimeout(() => finish(null), 10000);
    port1.onmessage = ({ data }) => finish(data);
    worker.postMessage({ type: "claim-share", id }, [port2]);
  });
}

export type InstallPrompt = Event & {
  prompt(): Promise<{ outcome: "accepted" | "dismissed" }>;
};
