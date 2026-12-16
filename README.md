# [3D Print Preview](https://3dpreview.2501.dev/)

Preview FDM prints in your browser. Files stay on your device.

Created by e0en · [2501.dev](https://2501.dev/)

![Eight-color 3DBenchy on a cutting mat with the Galaxy filament preset selected for the hull](docs/preview.png)

## Features

- Choose English, Korean, or automatic browser language detection in Settings.
- Slice STL, OBJ, STEP, and 3MF models with your choice of nozzle size, layer height, infill pattern and density.
- OBJ coordinates are interpreted as millimeters. Select or drop an OBJ and its MTL together to import diffuse colors as filament slots. Texture maps are ignored.
- Preview an unpainted solid or open-ended STL or OBJ shell with one contour per layer in spiral vase mode with three bottom layers and a continuous open-top wall.
- Inspect G-code and BGCode layer by layer, including MMU and toolchanger prints.
- Adjust filament colors, finishes, and lighting, then save a watermarked PNG at the original size or a standard resolution.
- Export a watermarked 30 fps video with a 360° turntable, a timelapse up to the selected layer, or both. Keep the current aspect ratio or choose a standard landscape, portrait, or square size. Turntable-only videos loop seamlessly.

Label shared images as renders. Do not present them as photos of physical prints.

## Sharing

The link beside a demo copies its model selection without local files or custom settings. Choose Save PNG to download, copy or share an image directly. For video, choose Export video → Start encoding, then Download or Share. Sharing and clipboard options depend on browser support.

## Install

- Android Chrome: Choose Install app in Settings when available, or use the browser menu. Share one supported file from a file manager to 3D Print Preview. If the app isn't listed, use Open file.
- iPhone: In Safari, choose Share → Add to Home Screen. Enable Open as Web App if shown. Open the installed app and choose Open file to browse Files. iOS does not support receiving shares in web apps.

Let the first online load finish before using the app offline.

The viewer reopens your last successful preview on this browser. It saves the filename, selected plate, processed paths and slicing settings in IndexedDB so you can resume without slicing again. The original file stays outside the cache. Returning to a demo keeps the saved file preview. Choose Return to file to resume the same layer and camera view in the current tab. The viewer opens the last demo on your next visit. From there, choose Reopen last file or Delete saved preview. Demo links and shared files take priority. Storage limits or clearing site data can prevent recovery.

## Limitations

- Requires WebGPU. G-code and BGCode support up to 1 GiB, including decoded G-code. Other input files are limited to 200 MiB.
- The loading message notes high memory use when an import is estimated to need at least a quarter of device memory. This notice is skipped for cached previews. The estimate uses 4 GiB when the browser does not report memory. Large prints may exceed available RAM or GPU memory.
- Video export requires a compatible browser encoder. The app uses MP4 (H.264) when available and falls back to WebM (VP9 or VP8).
- Colors and finishes are approximate. ColorMix is unsupported.
- The built-in slicer does not generate supports. The app does not check printability or export G-code.

## Build

Requires Node.js 24, npm, GNU tar, and curl.

```sh
npm ci
npm run build
```

The build writes to `dist/`. Run `npm run preview` to open a local preview.

## Development note

AI coding tools were used extensively during development. The author is responsible for the implementation and maintenance of this project.

This independent project is not affiliated with or endorsed by Prusa Research or Printables.

## Demo credits

- Twist Vase is generated in the app.
- 3DBenchy was designed by Daniel Norée at CreativeTools (CC0). The single-color demo was sliced locally with PrusaSlicer.
- Benchy · INDX 8T was painted and sliced independently. Its colors were inspired by Prusa Research’s INDX demo.
- Gridfinity Bin was modeled by the project author using Zack Freedman’s Gridfinity system.

## License

[GNU AGPL v3 or later](LICENSE). Third-party libraries and assets retain their [own licenses](https://3dpreview.2501.dev/licenses.txt).
