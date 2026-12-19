# 3DPreview for OrcaSlicer

Preview the last sliced plate inside OrcaSlicer. WebGL 2 handles camera movement on supported systems. The native Rust and wgpu renderer produces the first frame, refined stills and export frames. The page reads extrusion paths and filament colors from Orca's temporary G-code. Preview settings only affect the image. The plugin never sends commands to a printer.

## Install for the current Linux user

The plugin requires OrcaSlicer 2.5 or later with Python Pages enabled. Use the single file `fdm-preview-linux-x86_64.pyz` on Linux x86-64 with Python 3.10 or newer. The archive contains the renderer, page, material presets, installer, source and license. Installation works offline with the `com.orcaslicer.OrcaSlicer` Flatpak already installed. Close OrcaSlicer first. From the download directory, run the following command.

```sh
python3 fdm-preview-linux-x86_64.pyz
```

Launch the usual OrcaSlicer icon. **3DPreview** starts one renderer inside the Flatpak on first use. The installed copy works independently of the archive and source checkout. The installer grants the plugin permission for the specific renderer command, including its input directory and export destination. Closing OrcaSlicer releases the control pipe and stops the renderer.

The installer rejects versions below 2.5 when Flatpak reports a version. It also checks for the Python Pages class name in the standard Orca executable when present and runs the bundled binary inside the Flatpak before replacing the plugin. These checks do not guarantee that every host API or slice format is compatible. The renderer needs glibc 2.28 or newer in its execution environment and a wgpu-compatible graphics driver.

Run the same command to update the plugin. Pass `--output PATH` for an export directory writable inside the Flatpak or `--datadir PATH` for a different Orca profile. The default install directory is `~/.var/app/com.orcaslicer.OrcaSlicer/config/OrcaSlicer/orca_plugins/fdm-preview`. To remove the plugin, close OrcaSlicer and run the following command. Saved images are kept.

```sh
python3 fdm-preview-linux-x86_64.pyz --uninstall
```

## Preview an export without a plugin

For slicers without Python Pages, other packaging formats or releases with a different temporary file layout, export G-code and open it with the same archive.

```sh
python3 fdm-preview-linux-x86_64.pyz --preview part.gcode
```

The host renderer follows the selected file and opens a local page in the default browser. No OrcaSlicer installation is required. Keep the command running while using the preview. Close the tab or press Ctrl+C to stop.

## Preview a plate

1. In **Prepare**, choose a printer and filament, load the model and click **Slice plate**.
2. Open **3DPreview** in the top bar. Widen the window if the tab is missing. Bambu profiles can have an extra Calibration tab.
3. Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. Move **Layer** to inspect infill. Use **Play turntable** for continuous rotation or **Fit view** to reset the camera.
4. In **Filament**, select the G-code tool and adjust its color and finish. The initial finish is PLA. In **Scene**, adjust the lighting, choose a background or surface, and toggle supports, the wipe tower and the skirt or brim individually.
5. Choose **Save PNG** to set the resolution, quality and transparent background. Choose **Export video** for a turntable, layer timelapse or both. Video encoding requires an available WebCodecs encoder. **Download** writes a watermarked file to `~/Pictures/FDM Preview` by default. Label shared images as renders.

The tab and 3dpreview.2501.dev share the React header, settings dialog, viewport, sidebar and preview state. Use the gear button for language and appearance. With **Automatic** selected, the tab follows OrcaSlicer’s UI language and falls back to English. The standalone browser preview uses the browser language. Choosing English or Korean overrides automatic selection until you switch back. Fit view uses the same Rust camera calculations in both hosts. Both renderers work offline without browser WebGPU. The tab follows Orca's slices and shares the website's export dialog, watermark and video encoder. The website's file importer and demo models are outside the plugin. Preferences and saved scenes use the host web view's local storage when available and do not sync with the website.

## Integration limits

- The 0.8.2 page was tested in the OrcaSlicer 2.5.4 Linux x86-64 Flatpak. The previous page also worked in 2.5.1 through 2.5.3. The installed version reads the current Flatpak instance's private `/tmp/orcaslicer_<uid>/orcaslicer_model` directory. It leaves Orca's temporary directory and recovery settings unchanged.
- The renderer checks the latest hidden G-code in the session's project Metadata directories about every 1.5 seconds. Orca's file layout and filament usage footer are version dependent. Reslice after edits or a failed slice. Switching plates alone can leave the previous result on screen. A new slice resets the camera, layer and filament overrides.
- The page uses a session-specific loopback WebSocket. The renderer reads up to 256 MiB of G-code.
- After the first native frame, the page requests the visible scene, shadow, density grid and lighting. It uploads paths in chunks of at most 15 MiB and keeps them until the slice changes. Each GPU copy of the paths costs 60 bytes per segment. Layer and visibility changes refresh the density grid. Camera movement reuses the uploaded scene.
- Both renderers specialize the shared filament shader for the active material effects. After 800 ms at rest with WebGL motion ready, the native renderer releases its duplicate geometry and temporary frame buffers. The next drag starts restoring geometry while WebGL draws. A converged HDR image stays available for PNG export until the view changes.
- On a WebGL 2 device with floating-point render targets, the page renders opaque camera motion locally with temporal antialiasing at up to 1.25 times the viewport dimensions. The material pass tests against a copy of the normal pass depth. The first native frame after motion replaces the WebGL canvas. At rest, wgpu tests visibility at each MSAA sample before shading. Opaque previews use the web renderer’s convergence shader to stop when local RGB changes settle. PNG export uses the selected sample count or the shared automatic quality policy. The web and native renderers use the same Rust scheduling code for shadow rows and shading costs. The plugin submits full MSAA stills and the web renderer can present a draft first. The renderer accumulates up to 64 HDR samples and sends lossless RGBA frames at up to 4096 pixels per side. The target is 3.5 megapixels for motion and standard displays. Stills on displays with a device pixel ratio of 1.5 or higher use up to 5 megapixels.
- During preparation, when editing scene settings, or when WebGL is unavailable or loses its context, movement uses the adaptive native renderer. Transparent exports, light transmission, ColorMix and **Banana for scale** use native rendering. The build embeds the same scale mesh that the website generates. Ordinary multicolor PLA prints support local WebGL motion.

## Build a release

Only maintainers need Rust, Node.js 24, npm, Git, naga-cli 31.0.1 and Zig (tested with 0.14.1). Run from the web repository root on Linux x86-64. The last command links against Zig's glibc 2.28 target and writes the executable archive and its SHA-256 checksum under `build/`. It uses the tracked source file list from Git. No local OrcaSlicer is required for packaging.

```sh
npm ci
rustup target add wasm32-unknown-unknown
cargo install naga-cli --version 31.0.1 --locked
node studio.mjs
python3 plugins/orcaslicer/build.py
(cd build && sha256sum -c fdm-preview-linux-x86_64.pyz.sha256)
```

The bundle compiles the website’s WGSL to GLSL ES 3.00 with Naga. The installer contains the compiled shaders and camera WebAssembly. Users do not need the build tools.

## Temporary development sessions

For a profile without the permanent plugin, bundle the page with `node plugins/orcaslicer/bundle.mjs`, build with `cargo build --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` and run `python3 plugins/orcaslicer/run.py --datadir PATH`. This starts a host renderer and registers a temporary page. It redirects Orca's temporary directory into a private cache for the session. After an abnormal exit, recovery files may remain under `~/.cache/fdm-orca` and require manual recovery.

## Verify

After building the release, run `npm run core` then `node --test plugins/orcaslicer/preview.test.mjs` to exercise native fallback with browser WebGPU and WebGL disabled. On a GPU-backed X11 display, run the same test with `ORCA_WEBGL=1` to verify WebGL motion, geometry reuse, the transition to native stills and PNG output. Run `python3 -m unittest discover -s plugins/orcaslicer` to test installation, updates, permissions and removal. Run `cargo test --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` to check file detection, reslicing, frame limits and saving.

For a manual check, launch the normal icon twice, closing the app between runs. Verify that the page is available both times and that `fdm-orca` runs only after opening the page and exits with OrcaSlicer. Slice a 48 mm tall Benchy at 0.20 mm with a 0.20 mm first layer. Compare the final layer number and color with Orca's Preview. The X1 Carbon, A1 mini and P1S profiles produced 240 layers in OrcaSlicer 2.5.4. With P1S, add a cube in a second filament, arrange both objects and keep the prime tower away from exclusion zones. Check the two colors, then hide the tower. For a Prusa CORE One, reslice a 25 mm cube after changing layer height from 0.20 to 0.15 mm and check that the preview updates. These checks require no printer connection.
