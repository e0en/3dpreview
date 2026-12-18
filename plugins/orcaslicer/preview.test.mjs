import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { chromium } from "playwright-core";
import sharp from "sharp";

test(
  "offline page renders a slice, changes scene and saves straight alpha without WebGPU",
  { timeout: 60000 },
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
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      locale: "en",
      viewport: { width: 1050, height: 680 },
    });
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "gpu", { value: undefined }),
    );
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (req) => {
      if (/^https?:/.test(req.url())) errors.push(req.url());
    });
    const frames = [];
    page.on("websocket", (ws) =>
      ws.on("framesent", ({ payload }) => {
        if (payload.startsWith("{")) frames.push(JSON.parse(payload));
      }),
    );
    await page.goto(pathToFileURL(file).href);
    const finished = () => page.getByText("64 / 64", { exact: true }).waitFor();
    await finished();
    assert.equal(frames.at(-1).background, "studio");
    assert.equal(frames.at(-1).layers, 240);
    const corner = () =>
      page
        .locator("canvas")
        .evaluate((c) => c.getContext("2d").getImageData(0, 0, 1, 1).data[3]);
    assert.equal(await corner(), 255);
    await page.getByRole("button", { name: "Scene", exact: true }).click();
    await page.getByTitle("Oak desk").first().click();
    await page.getByTitle("Zoom in (+)").click();
    await page.waitForFunction(
      () => document.querySelector("canvas").dataset.zoom === "1.200",
    );
    await finished();
    assert.equal(frames.at(-1).background, "oak");
    assert.equal(frames.at(-1).zoom, 1.2);
    await page.getByTitle("Transparent background").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector("canvas")
          .getContext("2d")
          .getImageData(0, 0, 1, 1).data[3] === 0,
    );
    await finished();
    await page.getByRole("button", { name: "Save PNG" }).click();
    const path = (
      await page.locator(".viewport [role=status]").innerText()
    ).trim();
    const { data, info } = await sharp(path)
      .raw()
      .toBuffer({ resolveWithObject: true });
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
    assert.deepEqual(errors, []);
  },
);
