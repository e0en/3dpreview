import code from "./density.wgsl?raw";

import type { renderCore } from "./bridge";
import { gridSize, stride } from "./pathLayout";
export { gridSize };

export async function densityGrid(
  device: GPUDevice,
  common: string,
  uniforms: GPUBuffer,
) {
  const module = device.createShaderModule({
    code: common + code.replace("PATH_STRIDE", String(stride) + "u"),
  });
  const errors = (await module.getCompilationInfo()).messages.filter(
    (m) => m.type === "error",
  );
  if (errors.length)
    throw Error(errors.map((m) => m.lineNum + " " + m.message).join("\n"));
  const pipeline = (entryPoint: string) =>
    device.createComputePipelineAsync({
      label: "Density " + entryPoint,
      layout: "auto",
      compute: { module, entryPoint },
    });
  const [deposit, fill, reduce, transmission] = await Promise.all(
    ["deposit", "fill", "reduce", "transmission"].map(pipeline),
  );
  const sampler = device.createSampler({
    minFilter: "linear",
    magFilter: "linear",
    mipmapFilter: "linear",
  });
  function mipChain(
    texture: GPUTexture,
    first: GPUComputePipeline,
    inputs: GPUBindGroupEntry[],
  ) {
    const levels = Array.from({ length: texture.mipLevelCount }, (_, i) =>
      texture.createView({ baseMipLevel: i, mipLevelCount: 1 }),
    );
    const groups = levels.map((view, i) => {
      const pipeline = i === 0 ? first : reduce;
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 3, resource: view },
          ...(i === 0
            ? inputs
            : [
                { binding: 4, resource: levels[i - 1] },
                { binding: 5, resource: sampler },
              ]),
        ],
      });
      return { pipeline, group };
    });
    return (cmd: GPUCommandEncoder) => {
      const pass = cmd.beginComputePass();
      groups.forEach(({ pipeline, group }, i) => {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        const groupsFor = (n: number) => Math.ceil(Math.max(1, n >> i) / 4);
        pass.dispatchWorkgroups(
          groupsFor(texture.width),
          groupsFor(texture.height),
          groupsFor(texture.depthOrArrayLayers),
        );
      });
      pass.end();
    };
  }

  return function allocate({
    cells,
    words,
    needsDye,
  }: ReturnType<ReturnType<typeof renderCore>["densityLayout"]>) {
    const mass = device.createBuffer({
      size: words * Uint32Array.BYTES_PER_ELEMENT,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const grid = (size: number[], mipLevelCount: number) =>
      device.createTexture({
        dimension: "3d",
        size: size as [number, number, number],
        format: "rgba8unorm",
        mipLevelCount,
        usage:
          GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
    const density = grid(cells, 5);
    // The shared lighting layout still requires a 3D texture binding.
    const dye = needsDye
      ? grid(Array(3).fill(gridSize / 2), 4)
      : grid([1, 1, 1], 1);
    const fillDensity = mipChain(density, fill, [
      { binding: 0, resource: { buffer: mass } },
    ]);
    const fillTransmission = needsDye
      ? mipChain(dye, transmission, [
          { binding: 2, resource: { buffer: uniforms } },
          { binding: 4, resource: density.createView({ mipLevelCount: 1 }) },
        ])
      : undefined;
    function rebuild(
      cmd: GPUCommandEncoder,
      buffers: GPUBuffer[],
      counts: number[],
    ) {
      cmd.clearBuffer(mass);
      const pass = cmd.beginComputePass();
      pass.setPipeline(deposit);
      buffers.forEach((buffer, i) => {
        const count = counts[i];
        if (!count) return;
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: deposit.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: mass } },
              { binding: 1, resource: { buffer, size: count * stride * 4 } },
              { binding: 2, resource: { buffer: uniforms } },
            ],
          }),
        );
        pass.dispatchWorkgroups(Math.ceil(count / 64));
      });
      pass.end();
      fillDensity(cmd);
    }
    return {
      cells,
      words,
      destroy() {
        mass.destroy();
        density.destroy();
        dye.destroy();
      },
      scratch: mass,
      view: density.createView(),
      transmission: dye.createView(),
      fillTransmission,
      sampler,
      rebuild,
    };
  };
}
