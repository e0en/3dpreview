# [3D Print Preview](https://3dpreview.2501.dev/)

Preview FDM prints layer by layer in a WebGPU browser. Your files stay on your device.

[Try a demo](https://3dpreview.2501.dev/) · [Get the OrcaSlicer plugin](https://cloud.orcaslicer.com/p/1f57dbefd002) · Created by e0en at [2501.dev](https://2501.dev/)

![Eight-color 3DBenchy with the Galaxy filament preset selected for the hull](docs/preview.png)

## Features

- Slice STL, OBJ, STEP, and 3MF models.
- Inspect G-code and BGCode layer by layer, including multicolor prints.
- Preview spiral vase mode and import OBJ colors from MTL files.
- Adjust filament colors and finishes. Tune color temperature and intensity for each of three lighting presets.
- Detect color mixing in BGCode by project or profile name and common CMYW, CMYK and CMYWK palettes. Keep the original tool colors in the editor. With color mixing enabled, recognized display swatches render with the calibrated filament colors and optical settings. Custom colors retain their own tint.
- Choose mixing swatches under **Color**. Toggle **Color mixing** below **Glitter** to blend alternating layers across all filament slots. For opaque ordinary filaments the blend uses 30% transmission without changing the surface settings.
- Slice constant-ratio Bambu Studio 3MF sublayers into physical filament paths. The viewer estimates absorption and scattering from filament colors, transmission and thickness. Editing a physical tool updates every mix that uses it. The browser generates its own paths at the selected layer height.
- Slice Prusa Full Spectrum 3MF projects using their virtual mixing ratios. Recognized physical swatches use the corresponding color mixing presets. Other tools retain their project colors. The layer sequence is approximate.
- Preview Prusa 3MF fuzzy skin on external or all walls using project and object settings for thickness and point distance. The texture is approximate and skips the first layer and spiral vase mode.
- Export watermarked PNGs up to 3840 × 2160 with the scene or a transparent background.
- Record watermarked turntable videos and timelapses.
- Switch between English and Korean.
- Install as a progressive web app (PWA).

Label shared images and videos as renders.

## OrcaSlicer plugin

In OrcaSlicer, click **Slice plate** and open the **3DPreview** tab to preview the latest slice without exporting G-code. Inspect the infill layer by layer, try different finishes for each filament and save a rendered PNG.

Install from the [Orca Cloud Plugin Hub](https://cloud.orcaslicer.com/p/1f57dbefd002) or [download a wheel](https://github.com/e0en/3dpreview/releases) for Linux x64, Windows x64 or macOS 12+. The [installation guide](plugins/orcaslicer/README.md) includes step-by-step examples for [single-color](plugins/orcaslicer/README.md#single-color-walkthrough) and [multicolor](plugins/orcaslicer/README.md#multicolor-walkthrough) prints.

## Limits

- Up to 1 GiB for G-code and BGCode (including decoded data), 200 MiB for other files.
- Up to 4 million triangles per model. For 3MF files, extracted models and settings together can total up to 400 MiB.
- No support generation, printability checks, or G-code export.
- Approximate colors and finishes. Mixed colors can vary with zoom. Views from above sample up to 12 extrusion layers vertically. The visible bead uses its local elliptical thickness, buried beads use their mean thickness, and the deepest material acts as a solid backing. No OBJ texture maps.
- Video export requires a compatible browser encoder.

## Build

Requires Node.js 24, npm, stable Rust with Cargo, GNU tar, and curl.

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run build
npm run preview
```

`npm run build` and `npm run dev` compile the Rust core for WebAssembly. After editing Rust during a dev session, run `npm run core` and reload. The browser and native app share streaming G-code, BGCode and plate decoding, STL, OBJ and 3MF import, path planning, paint and tool assignment, filament mixing and extrusion geometry. Browser workers share a compiled WASM module and keep separate working memory. They use occt-import-js for STEP, Manifold for cross sections and the shared Rust spatial index for nearest-face queries. The browser renders the paths with WebGPU.

For the standalone renderer, Rust library and C ABI, see [Native FDM preview](native/README.md).

## Still rendering

When a model opens, the automatic preview uses the existing depth pass to shade the first frame at full resolution. A 4× MSAA frame replaces it before averaging begins. Views that need a separate depth pass, including supersampled ColorMix walls, start with 4× MSAA.

The preview samples six bands of the floor shadow map in the first shadow pass. Each pass finishes part of the final map. Its completion time determines how many rows to render next. Use `?shadowRows=0` for a single submission or `?shadowRows=60` for fixed 60-row passes.

On slow frames, the preview splits shading into batches of adjacent paths. It uses the time each batch takes to size the next one, aiming for about 32 ms per submission. The first 4× MSAA sample starts with an estimate from the draft. Later samples use measured costs for the same paths. Use `?shadeBatches=0` to compare with frame-based batching. Camera input cancels unfinished work. Elapsed time does not limit preview quality.

At rest, the viewer compares the 2- and 4-sample images in 32 × 32 pixel tiles. It stops at 4 samples if the image is stable and repeats the check at 8, 16 and 32 before going to 64. A tile triggers more sampling if any RGB channel changes by at least 5 out of 255 at 224 pixels, or by at least 9 at 52 pixels. If the first 16 samples take less than 350 ms, the viewer waits out the remaining time to allow for further input.

**Save PNG → Quality** defaults to **Automatic**. At original size with the scene background, it reuses the current preview once at least 16 samples are ready. Otherwise it times the first two samples at the output size and chooses 4–64 samples, aiming for about one second of rendering. Choose 1×, 4×, 16× or 64× for a fixed count. Higher counts reduce moiré on fine layers.

Use `?strand_tilt=1` for the default variation in surface normals along each extrusion. Set it to `0` to disable the effect or `2` to double it. Values are clamped to 0–4. This changes shading only.

In Scene, turn on Depth of field and choose Pick focus on model, then click or tap the surface to keep sharp. The initial blur is 1.5% and focus starts on the closest visible part of the model. Increase Blur for a shallower depth of field. Saved scenes include both settings. You can also start with `?dof=1.2`. The preview, PNGs and videos use the depth buffer to blur each pixel. Focus stays at the same distance from the camera as the model turns. Videos use the scene setting. In a timelapse, focus follows the height of the current layer, even during rotation. You can turn off depth of field for one video in Export video. The optional `dof` parameter sets the approximate blur radius as a percentage of distance from focus (0–4, off by default).

For comparisons, use `?aa=0&aaexport=0` to disable both passes or `?aa=16&aaexport=32&aaw=0.5` to set the live count, PNG count and jitter radius in pixels (default 0.75).

Thanks to [@michaelhq](https://github.com/e0en/3dpreview/issues/2) for reporting layer moiré, contributing the original progressive supersampling patch and comparing the results with a physical print.

## Demo credits

- Twist Vase — generated in the app.
- 3DBenchy — Daniel Norée at CreativeTools (CC0).
- Benchy · INDX 8T — independently painted and sliced, inspired by Prusa Research’s INDX demo.
- Gridfinity Bin — modeled by e0en using Zack Freedman’s Gridfinity system.

## License

- [GNU AGPL v3 or later](LICENSE) · [Third-party licenses](https://3dpreview.2501.dev/licenses.txt)
- [Download deployed source code, build scripts, and Open CASCADE sources](https://3dpreview.2501.dev/source/)

Independent project with no affiliation with or endorsement from Prusa Research or Printables. The author used AI coding tools extensively and takes responsibility for implementation and maintenance.
