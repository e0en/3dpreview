export function memoryWarning(
  warn: () => void,
  deviceGiB = (navigator as Navigator & { deviceMemory?: number })
    .deviceMemory ?? 4,
) {
  let warned = false;
  return (workingBytes: number, segments = 0) => {
    if (warned) return;
    if (segments > 4_000_000 || workingBytes >= (deviceGiB * 1024 ** 3) / 4) {
      warned = true;
      warn();
    }
  };
}
