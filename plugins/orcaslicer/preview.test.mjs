import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { chromium } from "playwright-core";
import sharp from "sharp";
import { binary } from "../../native/tests/bridge.mjs";
import { parseStream, renderCore, slicer } from "../../src/bridge.ts";
import { initialCamera, dimensions } from "../../src/framing.ts";

// Software Vulkan on hosted runners refines each sample on the CPU.
const softwareVulkan = process.env.ORCA_SOFTWARE_VULKAN === "1";

test(
  "offline page renders a slice, changes scene and saves straight alpha without WebGPU",
  { timeout: softwareVulkan ? 1_800_000 : 60_000 },
  async (t) => {
    const dir = await mkdtemp(resolve("build/orca-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const renderer = spawn(
      "native/target/release/fdm-orca",
      ["public/benchy.bgcode", dir, "--file"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    t.after(() => renderer.kill());
    const [line] = await once(renderer.stdout, "data");
    const file = join(dir, "index.html");
    await writeFile(
      file,
      (await readFile("build/preview.html", "utf8"))
        .replace("__ENDPOINT__", line.toString().trim())
        .replace("__EXPORTED__", "yes"),
    );
    const hardware = process.env.ORCA_WEBGL === "1";
    const browser = await chromium.launch({
      headless: !hardware,
      args: hardware
        ? ["--use-angle=gl", "--ozone-platform=x11", "--ignore-gpu-blocklist"]
        : ["--disable-webgl"],
      executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      locale: "en",
      viewport: { width: 1050, height: 680 },
    });
    if (softwareVulkan) page.setDefaultTimeout(360_000);
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "gpu", { value: undefined }),
    );
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (req) => {
      if (/^https?:/.test(req.url())) errors.push(req.url());
    });
    const buffers = [];
    const { promise: released, resolve: release } = Promise.withResolvers();
    const frames = [],
      motion = [];
    page.on("console", (msg) => {
      if (hardware && msg.text().includes("Using native motion"))
        errors.push(msg.text());
    });
    page.on("websocket", (ws) =>
      ws.on("framesent", ({ payload }) => {
        if (payload === "release") release();
        if (payload === "release" || payload === "prepare")
          buffers.push(payload);
        if (payload.startsWith("motion:")) motion.push(payload);
        if (payload.startsWith("{")) frames.push(JSON.parse(payload));
      }),
    );
    await page.goto(pathToFileURL(file).href);
    const finished = async () => {
      try {
        await page.getByText(/^(4|8|16|32|64) \/ \1$/).waitFor();
      } catch (error) {
        t.diagnostic(await page.locator("body").innerText());
        t.diagnostic(JSON.stringify({ errors, lastFrame: frames.at(-1) }));
        throw error;
      }
    };
    await finished();
    assert.equal(frames.at(-1).background, "studio");
    assert.equal(frames.at(-1).layers, 240);
    const { model } = parseStream(
      binary,
      await readFile("public/benchy.bgcode"),
      "benchy.bgcode",
    );
    model.framing = slicer(binary).rotationBounds(model);
    const size = await page.locator("canvas[aria-label]").evaluate((c) => ({
      clientWidth: c.clientWidth,
      clientHeight: c.clientHeight,
    }));
    assert.deepEqual(frames.at(-1).viewport, [
      size.clientWidth,
      size.clientHeight,
    ]);
    assert.equal(frames.at(-1).width, Math.round(size.clientWidth * 1.5));
    assert.equal(frames.at(-1).height, Math.round(size.clientHeight * 1.5));
    assert.equal(frames.at(-1).display_scale, 1.5);
    const home = initialCamera(renderCore(binary).fitZoom, model, size);
    assert.equal(frames.at(-1).azimuth, home.az);
    assert.equal(frames.at(-1).elevation, home.el);
    assert.ok(Math.abs(frames.at(-1).zoom - home.zoom) < 1e-6);
    assert.equal(
      (await page.locator(".caption p").textContent()).trim(),
      dimensions(model),
    );
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog");
    await settings.getByLabel("Language").waitFor();
    await settings.getByLabel("Appearance").waitFor();
    await settings.getByRole("button", { name: "Close" }).click();
    const corner = () =>
      page
        .locator("canvas[aria-label]")
        .evaluate((c) => c.getContext("2d").getImageData(0, 0, 1, 1).data[3]);
    assert.equal(await corner(), 255);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      motion,
      hardware ? ["motion:[true,true]", "motion:paths:0"] : [],
    );
    const overlay = page.locator('canvas[aria-hidden="true"]');
    if (hardware) await released;
    const before = frames.length;
    await page.mouse.move(310, 300);
    await page.mouse.down();
    await page.mouse.move(390, 320, { steps: 4 });
    if (hardware) {
      await overlay.waitFor({ state: "visible" });
      assert.equal(frames.length, before);
      const pixels = await overlay.evaluate((c) => {
        const gl = c.getContext("webgl2");
        const data = new Uint8Array(c.width * c.height * 4);
        gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, data);
        let orange = 0,
          paper = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] > data[i + 2] + 50) orange++;
          if (data[i] > 200 && data[i + 2] > 200) paper++;
        }
        return { orange, paper, error: gl.getError() };
      });
      assert.ok(
        pixels.orange > 2000 && pixels.paper > 2000 && !pixels.error,
        JSON.stringify(pixels),
      );
    } else {
      await page.waitForFunction(() =>
        document.querySelector(".caption small")?.textContent.includes("…"),
      );
      assert.equal(await overlay.count(), 0);
    }
    if (hardware) {
      // Hold the next still in flight until a second drag has drawn locally.
      await page.evaluate(() => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (!data.startsWith("{")) return send.call(this, data);
          WebSocket.prototype.send = send;
          window.releaseStill = () => send.call(this, data);
        };
      });
      await page.mouse.up();
      await page.waitForFunction(() => !!window.releaseStill);
      await page.evaluate(() => {
        const blit = WebGL2RenderingContext.prototype.blitFramebuffer;
        window.blits = 0;
        WebGL2RenderingContext.prototype.blitFramebuffer = function (...args) {
          window.blits++;
          return blit.apply(this, args);
        };
      });
      await page.mouse.down();
      await page.mouse.move(420, 340);
      await page.waitForFunction(() => window.blits > 0);
      await page.evaluate(() => window.releaseStill());
    }
    await page.mouse.up();
    await finished();
    await overlay.waitFor({ state: "hidden" });
    assert.notEqual(frames.at(-1).azimuth, home.az);
    assert.deepEqual(
      buffers.slice(0, 2),
      hardware ? ["release", "prepare"] : [],
    );
    assert.equal(motion.length, hardware ? 2 : 0);
    await page.getByRole("button", { name: "Scene", exact: true }).click();
    await page.getByTitle("Oak desk").first().click();
    await page.getByTitle("Zoom in (+)").click();
    await page.waitForFunction(
      (zoom) => document.querySelector("canvas").dataset.zoom === zoom,
      (home.zoom * 1.2).toFixed(3),
    );
    await finished();
    assert.equal(frames.at(-1).background, "oak");
    if (hardware) {
      assert.equal(motion.at(-1), "motion:[false,true]");
      assert.equal(
        motion.filter((m) => m.startsWith("motion:paths:")).length,
        1,
      );
    }
    assert.ok(Math.abs(frames.at(-1).zoom - home.zoom * 1.2) < 1e-6);
    await page.getByTitle("Fit view (0)").click();
    await page.waitForFunction(
      (zoom) => document.querySelector("canvas").dataset.zoom === zoom,
      home.zoom.toFixed(3),
    );
    await finished();
    assert.ok(Math.abs(frames.at(-1).zoom - home.zoom) < 1e-6);
    await page.getByRole("button", { name: "Save PNG" }).click();
    const dialog = page.getByRole("dialog", { name: "Save PNG" });
    await dialog.getByLabel("Resolution").selectOption("1280x720");
    await dialog.getByLabel("Quality").selectOption("4");
    await dialog.getByRole("button", { name: "Download" }).click();
    await dialog.waitFor({ state: "hidden" });

    await page.keyboard.down("Shift");
    for (let i = 0; i < 2; i++) {
      await page.mouse.move(220, 320);
      await page.mouse.down();
      await page.mouse.move(940, 320);
      await page.mouse.up();
    }
    await page.keyboard.up("Shift");
    await page.getByRole("button", { name: "Save PNG" }).click();
    await dialog.getByLabel("Quality").selectOption("1");
    for (const transparent of [false, true]) {
      if (transparent)
        await dialog
          .getByRole("switch", { name: "Transparent background" })
          .click();
      await dialog.getByRole("button", { name: "Download" }).click();
      await dialog.getByText(/The PNG is empty/).waitFor();
    }
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.getByTitle("Fit view (0)").click();
    await page.getByRole("button", { name: "Save PNG" }).click();
    const transparent = dialog.getByRole("switch", {
      name: "Transparent background",
    });
    if ((await transparent.getAttribute("aria-checked")) !== "true")
      await transparent.click();
    await dialog.getByLabel("Resolution").selectOption("1280x720");
    await dialog.getByLabel("Quality").selectOption("4");
    await dialog.getByRole("button", { name: "Download" }).click();
    await dialog.waitFor({ state: "hidden" });
    const path = (
      await page.locator(".viewport [role=status]").innerText()
    ).trim();
    const { data, info } = await sharp(path)
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.equal(info.width, 1280);
    assert.equal(info.height, 720);
    assert.equal(data[3], 0);
    assert.equal(
      data[
        4 *
          (Math.floor(info.height / 2) * info.width +
            Math.floor(info.width / 2)) +
          3
      ],
      255,
    );
    const reference = page.getByRole("switch", { name: "Banana for scale" });
    await reference.click();
    await finished();
    assert.equal(frames.at(-1).banana, true);
    const shown = await page
      .locator("canvas")
      .first()
      .evaluate((c) => c.toDataURL());
    await reference.click();
    await finished();
    assert.equal(frames.at(-1).banana, false);
    assert.notEqual(
      await page
        .locator("canvas")
        .first()
        .evaluate((c) => c.toDataURL()),
      shown,
    );
    assert.deepEqual(errors, []);
  },
);

async function offlinePreview(t, respond = (ws) => ws.send('{"empty":true}')) {
  const dir = await mkdtemp(resolve("build/orca-page-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "ko-KR" });
  await page.routeWebSocket("ws://127.0.0.1:1234/test", (ws) =>
    ws.onMessage((data) => respond(ws, data)),
  );
  const file = join(dir, "index.html");
  const html = (await readFile("build/preview.html", "utf8"))
    .replace("__ENDPOINT__", "ws://127.0.0.1:1234/test")
    .replace("__EXPORTED__", "no");
  return {
    page,
    async load(locale, defaults = "") {
      await writeFile(
        file,
        html
          .replace("__LOCALE__", locale)
          .replace("<title>", defaults + "<title>"),
      );
      await page.goto(pathToFileURL(file).href);
      await page.locator("header").waitFor();
    },
  };
}

test(
  "resuming checks the plate before rendering and polls survive a busy renderer",
  {
    timeout: 15000,
  },
  async (t) => {
    const socket = new EventEmitter();
    const messages = on(socket, "request");
    const { page, load } = await offlinePreview(t, (ws, data) =>
      socket.emit("request", ws, data),
    );
    const plate = (layers) =>
      JSON.stringify({
        low: [0, 0, 0],
        high: [60, 30, 48],
        framing: { el: 22, width: 63, height: 64 },
        layers,
        tools: [{ id: 0, color: "#112233" }],
      });
    async function sync(response) {
      const {
        value: [ws, request],
      } = await messages.next();
      assert.equal(request, "sync");
      ws.send(response);
    }
    async function firstFrame(layers) {
      const {
        value: [ws, request],
      } = await messages.next();
      const view = JSON.parse(request);
      assert.equal(view.layers, layers);
      assert.equal(view.samples, 1);
      return () => ws.send(Buffer.alloc(view.width * view.height * 4, 255));
    }
    await page.clock.install();
    await load("en");
    await sync(plate(240));
    const oldFrame = await firstFrame(240);
    const resume = () =>
      page.evaluate(() => {
        for (const hidden of [true, false]) {
          Object.defineProperty(document, "hidden", {
            configurable: true,
            value: hidden,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        }
      });
    await resume();
    oldFrame();
    await sync(plate(120));
    const newFrame = await firstFrame(120);
    await page.clock.fastForward(3100);
    newFrame();
    await sync(plate(80));
    const lastFrame = await firstFrame(80);
    await resume();
    lastFrame();
    await sync('{"unchanged":true}');
    await firstFrame(80);
    assert.equal(await page.locator("canvas[aria-label]").isVisible(), true);
  },
);

test("dense Orca stills use physical pixels within the refinement budget", async (t) => {
  const first = Promise.withResolvers();
  const { page, load } = await offlinePreview(t, (ws, request) => {
    if (request === "sync")
      ws.send(
        JSON.stringify({
          low: [0, 0, 0],
          high: [62, 71, 120],
          framing: { el: 22, width: 90, height: 130 },
          layers: 1199,
          tools: [{ id: 0, color: "#69A980" }],
        }),
      );
    else first.resolve(JSON.parse(request));
  });
  await page.setViewportSize({ width: 1264, height: 1328 });
  await page.addInitScript(() =>
    Object.defineProperty(window, "devicePixelRatio", { value: 2 }),
  );
  await load("en");
  const { width, height, viewport } = await first.promise;
  assert.deepEqual(
    [width, height],
    viewport.map((side) => side * 2),
  );
  assert.ok(width * height > 4 * 1024 * 1024);
});

test("Automatic follows the slicer, falls back to English and respects a saved choice", async (t) => {
  const { page, load } = await offlinePreview(t);
  async function open(locale, expected) {
    await load(locale);
    assert.equal(await page.locator("html").getAttribute("lang"), expected);
  }
  await open("ja_JP", "en");
  await open("en_US", "en");
  await open("ko_KR", "ko");
  await page.locator(".settings-button").click();
  const picker = page.locator("dialog select").first();
  assert.equal(await picker.inputValue(), "auto");
  await picker.selectOption("en");
  await open("ko_KR", "en");
  await page.locator(".settings-button").click();
  await picker.selectOption("auto");
  assert.equal(await page.locator("html").getAttribute("lang"), "ko");
});

test("Orca form defaults leave the shared swatches and slider tracks unchanged", async (t) => {
  const { page, load } = await offlinePreview(t);
  async function controls(defaults) {
    await load("en", defaults);
    const swatch = await page
      .locator(".colors > button")
      .first()
      .evaluate((el) => getComputedStyle(el).borderRadius);
    const track = (el) => {
      const s = getComputedStyle(el);
      return {
        padding: s.padding,
        border: s.borderLeftWidth,
        height:
          el.clientHeight -
          parseFloat(s.paddingTop) -
          parseFloat(s.paddingBottom),
        background: s.backgroundImage,
        fill: s.backgroundSize,
      };
    };
    const zero = await page
      .getByLabel("Transparency", { exact: true })
      .evaluate(track);
    await page.getByRole("button", { name: "Scene", exact: true }).click();
    const temperature = await page
      .getByLabel("Color temperature")
      .evaluate(track);
    return { swatch, zero, temperature };
  }
  const reference = await controls("");
  assert.equal(reference.swatch, "0px");
  assert.equal(reference.zero.fill, "0% 100%");
  assert.equal(reference.temperature.height, 5);
  assert.match(reference.temperature.background, /linear-gradient/);
  const embedded = await controls(`<style id="orca-plugin-defaults">
    button,input{border-radius:4px}
    input{padding:4px 8px;border:1px solid gray}
  </style>`);
  assert.deepEqual(embedded, reference);
});
