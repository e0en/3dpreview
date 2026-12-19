# [3DPreview](https://3dpreview.2501.dev/)

Preview FDM prints layer by layer in a WebGPU browser. Your files stay on your device.

[Try a demo](https://3dpreview.2501.dev/) · [Get the OrcaSlicer plugin](https://cloud.orcaslicer.com/p/1f57dbefd002) · Created by e0en at [2501.dev](https://2501.dev/)

![Eight-color 3DBenchy with the Galaxy filament preset selected for the hull](docs/preview.png)

## Features

- Slice STL, OBJ, STEP and 3MF models.
- Import OBJ colors from MTL files.
- Inspect G-code and BGCode layer by layer, including multicolor prints.
- Preview spiral vase mode and simulate fuzzy skin in Prusa 3MF files.
- Preview color mixing in BGCode, Bambu Studio 3MF and Prusa Full Spectrum 3MF.
- Adjust filament colors, finishes, lighting and depth of field.
- Save PNGs up to 3840 × 2160 with an optional transparent background.
- Record turntable videos and layer timelapses.
- Switch between English and Korean.
- Install 3DPreview as a progressive web app (PWA).

Exports include a watermark. Label shared images and videos as renders.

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

## Acknowledgments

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
