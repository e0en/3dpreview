// Save the displayed image at 2, 4, 8 and 16 samples. Only a single flag comes
// back to the CPU when comparing the next doubling against that image.
export function checkpoints(
  device: GPUDevice,
  pipeline: GPUComputePipeline,
  first: GPUTexture,
) {
  const { width, height, format } = first;
  const size = [width, height];
  const earlier = device.createTexture({
    size,
    format,
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  const cmd = device.createCommandEncoder();
  cmd.copyTextureToTexture({ texture: first }, { texture: earlier }, size);
  device.queue.submit([cmd.finish()]);
  return {
    destroy: () => earlier.destroy(),
    async needsMore(current: GPUTexture, save: boolean) {
      const flag = device.createBuffer({
        size: 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      const read = device.createBuffer({
        size: 4,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      try {
        const cmd = device.createCommandEncoder();
        const pass = cmd.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              earlier.createView(),
              current.createView(),
              { buffer: flag },
            ].map((resource, binding) => ({ resource, binding })),
          }),
        );
        pass.dispatchWorkgroups(Math.ceil(width / 32), Math.ceil(height / 32));
        pass.end();
        if (save)
          cmd.copyTextureToTexture(
            { texture: current },
            { texture: earlier },
            size,
          );
        cmd.copyBufferToBuffer(flag, 0, read, 0, 4);
        device.queue.submit([cmd.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        return new Uint32Array(read.getMappedRange())[0] !== 0;
      } finally {
        flag.destroy();
        read.destroy();
      }
    },
  };
}
