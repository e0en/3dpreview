import type { Lens } from "./material";

export function defocus(
  device: GPUDevice,
  module: GPUShaderModule,
  format: GPUTextureFormat,
  sampler: GPUSampler,
  uniforms: GPUBuffer,
) {
  function pipeline(
    entryPoint: string,
    target: GPUTextureFormat,
    constants?: Record<string, number>,
  ) {
    return device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "screen" },
      primitive: { topology: "triangle-strip" },
      fragment: {
        module,
        entryPoint,
        constants,
        targets: [{ format: target }],
      },
    });
  }
  const nearest = device.createComputePipeline({
    label: "nearestFocus",
    layout: "auto",
    compute: { module, entryPoint: "nearestFocus" },
  });
  const closest = device.createBuffer({
    size: 4,
    usage:
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.COPY_SRC |
      GPUBufferUsage.COPY_DST,
  });
  let locked = false;
  const radius = pipeline("focusRadius", "r16float");
  const combine = pipeline("combineFocus", format);
  const resolve = pipeline("resolveFocus", format);
  let cutout: GPURenderPipeline | undefined;
  const params = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM,
  });
  let radii: GPUTexture | undefined;
  let disks: GPUTexture | undefined;
  function releaseTargets() {
    radii?.destroy();
    disks?.destroy();
    radii = disks = undefined;
  }
  function render(
    cmd: GPUCommandEncoder,
    target: GPUTextureView,
    pipeline: GPURenderPipeline,
    entries: GPUBindGroupEntry[],
  ) {
    const pass = cmd.beginRenderPass({
      colorAttachments: [{ view: target, loadOp: "clear", storeOp: "store" }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries,
      }),
    );
    pass.draw(3);
    pass.end();
  }
  return {
    releaseTargets,
    resetFocus() {
      locked = false;
    },
    prepare(
      cmd: GPUCommandEncoder,
      depth: GPUTexture,
      width: number,
      height: number,
      lens: Lens,
      paperHistory: boolean,
      focusZ?: number,
    ) {
      if (!radii || radii.width !== width || radii.height !== height) {
        releaseTargets();
        disks = device.createTexture({
          size: [width, height],
          format,
          usage:
            GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
        });
        radii = device.createTexture({
          size: [width, height],
          format: "r16float",
          usage:
            GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
        });
      }
      const depthView = depth.createView({ aspect: "depth-only" });
      const auto = focusZ === undefined && lens.focus === "nearest";
      if (auto && !locked) {
        cmd.clearBuffer(closest);
        const pass = cmd.beginComputePass();
        pass.setPipeline(nearest);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: nearest.getBindGroupLayout(0),
            entries: [
              { binding: 3, resource: depthView },
              { binding: 8, resource: { buffer: closest } },
            ],
          }),
        );
        pass.dispatchWorkgroups(
          Math.ceil(depth.width / 64),
          Math.ceil(depth.height / 64),
        );
        pass.end();
        locked = true;
      }
      device.queue.writeBuffer(
        params,
        0,
        new Float32Array([
          lens.blur / 100,
          focusZ ?? (typeof lens.focus === "number" ? lens.focus / 100 : 0),
          Number(paperHistory),
          auto ? -1 : Number(focusZ !== undefined),
        ]),
      );
      if (auto) cmd.copyBufferToBuffer(closest, 0, params, 4, 4);
      render(cmd, radii.createView(), radius, [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 3, resource: depthView },
        { binding: 6, resource: { buffer: params } },
      ]);
    },
    resolve(
      cmd: GPUCommandEncoder,
      target: GPUTextureView,
      color: GPUTexture,
      transparent = false,
    ) {
      const output = transparent
        ? (cutout ??= pipeline("resolveFocus", format, { focusCutout: 1 }))
        : resolve;
      if (!radii || !disks) throw Error("Missing depth of field targets");
      const depth = { binding: 7, resource: radii.createView() };
      render(cmd, disks.createView(), output, [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 1, resource: color.createView() },
        { binding: 4, resource: sampler },
        { binding: 6, resource: { buffer: params } },
        depth,
      ]);
      render(cmd, target, combine, [
        { binding: 1, resource: disks.createView() },
        depth,
      ]);
    },
  };
}
