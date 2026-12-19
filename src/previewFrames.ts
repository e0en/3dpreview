type Preview = {
  pending?: Promise<void>;
  stopRefinement(): void;
};

export function previewFrames(
  current: () => Preview | null,
  draw: (moving: boolean) => void,
) {
  const pointers = new Set<number>();
  let frame = 0,
    motion = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function cancelRender() {
    clearTimeout(timeout);
    cancelAnimationFrame(frame);
    frame = 0;
  }

  function settle() {
    clearTimeout(timeout);
    if (!pointers.size) timeout = setTimeout(() => render(false), 160);
  }

  function interrupt() {
    clearTimeout(timeout);
    if (!motion) cancelRender();
    current()?.stopRefinement();
  }

  function render(moving: boolean) {
    moving ||= pointers.size > 0;
    if (moving) {
      interrupt();
      // Coalesce motion only. A queued still frame must never absorb input.
      if (frame) return;
      // The first drag pose is ready. Coalesce subsequent moves as usual.
      if (!motion && pointers.size && !current()?.pending) {
        motion = true;
        draw(true);
        return;
      }
    } else cancelRender();
    motion = moving;
    const id = requestAnimationFrame(async () => {
      const pending = current()?.pending;
      if (pending) await pending;
      if (frame !== id) return;
      frame = 0;
      draw(moving);
      if (moving) settle();
    });
    frame = id;
  }

  return {
    cancelRender,
    render,
    down(id: number) {
      pointers.add(id);
      interrupt();
    },
    end(id: number) {
      if (pointers.delete(id) && !frame) settle();
    },
    resize() {
      cancelRender();
      if (pointers.size) render(true);
      else draw(false);
    },
  };
}
