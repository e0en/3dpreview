import code from "./density.wgsl?raw";
import { stride } from "./path";
export const gridSize = 160;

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
  const [deposit, fill, reduce] = await Promise.all(
    ["deposit", "fill", "reduce"].map(pipeline),
  );
  const mass = device.createBuffer({
    size: gridSize ** 3 * 2 * Uint32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const density = device.createTexture({
    dimension: "3d",
    size: [gridSize, gridSize, gridSize],
    format: "rgba8unorm",
    mipLevelCount: 5,
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  const sampler = device.createSampler({
    minFilter: "linear",
    magFilter: "linear",
    mipmapFilter: "linear",
  });
  const levels = Array.from({ length: 5 }, (_, i) =>
    density.createView({ baseMipLevel: i, mipLevelCount: 1 }),
  );
  const mipGroups = levels.map((view, i) =>
    device.createBindGroup({
      layout: (i === 0 ? fill : reduce).getBindGroupLayout(0),
      entries: [
        { binding: 3, resource: view },
        ...(i === 0
          ? [{ binding: 0, resource: { buffer: mass } }]
          : [
              { binding: 4, resource: levels[i - 1] },
              { binding: 5, resource: sampler },
            ]),
      ],
    }),
  );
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
    mipGroups.forEach((group, i) => {
      pass.setPipeline(i === 0 ? fill : reduce);
      pass.setBindGroup(0, group);
      const n = Math.ceil((gridSize >> i) / 4);
      pass.dispatchWorkgroups(n, n, n);
    });
    pass.end();
  }
  return {
    view: density.createView(),
    sampler,
    rebuild,
  };
}
