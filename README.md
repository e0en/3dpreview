# [3D Print Preview](https://3dpreview.2501.dev/)

Preview FDM prints in your browser. Files stay on your device.

![Eight-color 3DBenchy on a cutting mat with the Galaxy filament preset selected for the hull](docs/preview.png)

## Features

- Slice STL, STEP, and 3MF models with your choice of nozzle size and layer height.
- Inspect G-code and BGCode layer by layer, including MMU and toolchanger prints.
- Adjust filament colors, finishes, and lighting, then save a PNG.

## Limitations

- Requires WebGPU. Files are limited to 200 MiB and available memory.
- Colors and finishes are approximate. ColorMix is unsupported.
- Built-in slicing uses 15% infill and no supports. The app does not check printability or export G-code.

## Build

Requires Node.js 24, npm, GNU tar, and curl.

```sh
npm ci
npm run build
```

The build writes to `dist/`. Run `npm run preview` to open a local preview.

## Development note

AI coding tools were used extensively during development. The implementation was reviewed and tested by the author.

## License

[GNU AGPL v3 or later](LICENSE). Third-party libraries and assets retain their [own licenses](https://3dpreview.2501.dev/licenses.txt).
