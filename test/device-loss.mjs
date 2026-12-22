// After npm run build, run node test/device-loss.mjs from web.
// --render runs the full scene on Vulkan. --control leaves the GPU process running.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { preview } from "vite";

const render = process.argv.includes("--render");
const control = process.argv.includes("--control");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
  args: render
    ? [
        "--enable-unsafe-webgpu",
        "--enable-gpu",
        "--use-angle=gl",
        "--ignore-gpu-blocklist",
        "--enable-features=Vulkan",
        "--use-vulkan=native",
        "--disable-vulkan-surface",
        "--disable-gpu-compositing",
      ]
    : ["--enable-unsafe-webgpu", "--use-angle=swiftshader"],
});
try {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  try {
    const page = await browser.newPage({
      serviceWorkers: "block",
      locale: "en-US",
      viewport: { width: 1536, height: 864 },
      deviceScaleFactor: 1.25,
    });
    console.log(
      browser.version(),
      render ? "Full scene" : "Scene submissions skipped",
    );
    const session = await browser.newBrowserCDPSession();
    await page.exposeFunction("disconnectGPU", () =>
      session.send("Browser.crashGpuProcess"),
    );
    await page.addInitScript(
      ({ render, control }) => {
        if (!render) {
          GPUQueue.prototype.submit = () => {};
          GPUQueue.prototype.onSubmittedWorkDone = async () => {};
        }
        const createBuffer = GPUDevice.prototype.createBuffer;
        GPUDevice.prototype.createBuffer = function (descriptor) {
          const buffer = createBuffer.call(this, descriptor);
          if (
            descriptor.size === 4 &&
            descriptor.usage & GPUBufferUsage.MAP_READ
          ) {
            const map = buffer.mapAsync.bind(buffer);
            const device = this;
            buffer.mapAsync = async (...args) => {
              if (control) {
                await map(...args);
                window.readback = { mapped: buffer.mapState };
                return;
              }
              await window.disconnectGPU();
              const { reason, message } = await device.lost;
              try {
                await map(...args);
              } catch (error) {
                window.readback = { reason, message, error: String(error) };
                throw error;
              }
            };
          }
          return buffer;
        };
      },
      { render, control },
    );
    await page.goto(server.resolvedUrls.local[0] + "?demo=benchy-indx-8t");
    await page.waitForFunction(() => window.readback, null, {
      timeout: render ? 30000 : 15000,
    });
    const result = await page.evaluate(() => window.readback);
    console.log(result);
    if (control) {
      assert.equal(result.mapped, "mapped");
    } else {
      assert.equal(result.reason, "unknown");
      assert.match(result.error, /^AbortError: .*mapAsync/);
      const alert = page.locator(".failure");
      await alert.waitFor();
      const message = await alert.innerText();
      console.log(message);
      assert.match(message, /The graphics device disconnected/);
    }
  } finally {
    await server.close();
  }
} finally {
  await browser.close();
}
