# 3DPreview for OrcaSlicer

![Eight-color 3DBenchy rendered in 3DPreview with a navy hull, teal cabin and red roof](../../docs/orcaslicer/hero.webp)

*An eight-color 3DBenchy rendered from sliced G-code and saved with 3DPreview.*

Preview a print in OrcaSlicer as soon as you slice the plate. You can inspect the layers, try different filament finishes and save a render without exporting G-code. Preview settings only affect the image. The plugin never sends commands to a printer.

[Install from Plugin Hub](#install-from-orca-cloud-plugin-hub) · [Single-color walkthrough](#single-color-walkthrough) · [Multicolor walkthrough](#multicolor-walkthrough) · [Manual installation](#optional-manual-installation)

## Install from Orca Cloud Plugin Hub

Use OrcaSlicer 2.5.4 or later with cloud plugin support on Linux x64, Windows x64 or macOS 12+ (Apple Silicon or Intel). The macOS renderer requires Metal.

1. Sign in to Orca Cloud in OrcaSlicer and open **File → Plugins → Browse plugins**.
2. Search for [3DPreview](https://cloud.orcaslicer.com/p/1f57dbefd002) and select **Subscribe**.
3. Return to **Plugins**, click **Refresh** and check **Activate** next to **3DPreview**.

When you first open the preview, OrcaSlicer may ask for permission to run the bundled renderer, `fdm-orca` (`fdm-orca.exe` on Windows). It reads the sliced G-code locally. Review the command and approve it if you trust the plugin. No separate Python installation is needed.

On a Mac, see [macOS security warnings](#macos-security-warnings) if the renderer is blocked. If the tab still shows a startup error after you approve the command, save your project, restart OrcaSlicer and slice again.

## Single-color walkthrough

### 1. Load your model

Drag an STL file into **Prepare**. Choose your printer, filament color and process preset. This 3DBenchy uses orange PLA and a 0.20 mm layer height.

![OrcaSlicer Prepare tab with an orange 3DBenchy on the build plate](../../docs/orcaslicer/single-prepare.webp)

### 2. Slice the plate

Click **Slice plate** at the top right. When slicing finishes, check the toolpaths in **Preview**. This model has 240 layers.

![OrcaSlicer Preview tab showing the sliced toolpaths for all 240 layers of 3DBenchy](../../docs/orcaslicer/single-slice.webp)

### 3. Open 3DPreview

Click **3DPreview** in the top bar. Widen the window if the tab is missing. **Latest slice** shows the same model with its filament color and layer lines. If you change the model or print settings, slice again to update the render.

![3DPreview tab rendering the same orange 3DBenchy from the latest slice](../../docs/orcaslicer/single-preview.webp)

## Multicolor walkthrough

### 1. Check the filament assignments

Open a painted 3MF in **Prepare** with a compatible printer profile. This example uses eight filaments on a Prusa CORE One INDX. Look for the navy hull, teal cabin and red roof.

![Multicolor 3DBenchy in Prepare with eight filament slots on a Prusa CORE One INDX](../../docs/orcaslicer/multi-prepare.webp)

### 2. Check the slice by filament

Click **Slice plate**. In **Preview**, select **Filament** from the color scheme menu. The legend shows how much of each filament the print uses.

![OrcaSlicer Filament view showing all eight colors and their individual material usage](../../docs/orcaslicer/multi-slice.webp)

### 3. Try a different finish

Open **3DPreview → Filament**. In this slice, OrcaSlicer lists filaments 1–8 and 3DPreview labels the tools T0–T7. Select **T5** for the red roof, then try **Matte** or **Glossy**. The other colors stay the same.

![3DPreview showing tools T0 through T7 with the red roof filament T5 selected](../../docs/orcaslicer/multi-preview.webp)

Choose **Save PNG → Download** to save a render like the one at the top. To change the actual print colors, edit the filament assignments in **Prepare** and slice again.

## Preview a plate

- Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. Move **Layer** to inspect infill. Use **Play turntable** for continuous rotation or **Fit view** to reset the camera.
- In **Filament**, select the G-code tool and adjust its color and finish. The initial finish is PLA. In **Scene**, adjust the lighting, choose a background or surface, and toggle supports, the wipe tower and the skirt or brim individually.
- Choose **Save PNG** to set the resolution, quality and transparent background. Choose **Export video** for a turntable, layer timelapse or both. Video encoding requires an available WebCodecs encoder. **Download** writes a watermarked file to `~/Pictures/FDM Preview` by default. Label shared images as renders.

**Latest slice** follows successful G-code generation while the plugin is active. Reslice if you activated the plugin after slicing. The page checks the renderer for new events every 1.5 seconds. The wheel does not scan project directories. Closing a project clears the preview.

To inspect post-processing, enable Advanced mode and choose **Process → Others → Slicing Pipeline Plugin → Add plugin → 3DPreview Post-processing**. This optional setting changes the process preset. On export, **Post-processed** shows a copy at this step in the pipeline. Later plugins can still modify the output. The observer copies up to 256 MiB during export and never edits the input. The copy in the extracted plugin directory is removed on replacement, the next successful slice, project close or plugin unload. A crash can leave a copy behind.

The tab and 3dpreview.2501.dev share the React header, settings dialog, viewport, sidebar and preview state. Use the gear button for language and appearance. With **Automatic** selected, the tab follows OrcaSlicer’s UI language and falls back to English. The standalone browser preview uses the browser language. Choosing English or Korean overrides automatic selection until you switch back. Fit view uses the same Rust camera calculations in both hosts. Both renderers work offline without browser WebGPU. The tab follows Orca's slices and shares the website's export dialog, watermark and video encoder. The website's file importer and demo models are outside the plugin. Preferences and saved scenes use the host web view's local storage when available and do not sync with the website.

## Optional manual installation

If you prefer a local installation, download one wheel from [GitHub Releases](https://github.com/e0en/3dpreview/releases) for OrcaSlicer with embedded CPython 3.12.

| System | Filename ending |
| --- | --- |
| Linux x64 | `manylinux_2_28_x86_64.whl` |
| Windows x64 | `win_amd64.whl` |
| macOS 12+ on Apple Silicon or Intel | `macosx_12_0_universal2.whl` |

In **Plugins**, open the arrow beside **Browse plugins** or **Install plugin**. Choose **Install local plugin**, select the intact wheel and activate **fdm-preview**.

### macOS security warnings

The bundled `fdm-orca` renderer has an ad hoc signature. It has no Apple Developer ID signature or Apple notarization. macOS may block it even after you grant permission in OrcaSlicer.

If macOS cannot verify the developer, check that you installed 3DPreview from the Plugin Hub listing above or this project's GitHub release. For a manual download, verify the wheel using the matching `.whl.sha256` file in the same directory.

```sh
shasum -a 256 -c fdm_preview-0.9.5-cp312-cp312-macosx_12_0_universal2.whl.sha256
```

Stop if the checksum fails or macOS reports malware or damage. If you trust the release and the only warning concerns the unidentified developer, follow [Apple's instructions](https://support.apple.com/102445). After the blocked launch, look for **System Settings → Privacy & Security → Open Anyway** for `fdm-orca`, confirm **Open** and reopen **3DPreview**. Managed Macs may restrict this option. Keep Gatekeeper enabled.

## Integration limits

WebGL 2 handles camera movement on supported systems. The native Rust and wgpu renderer produces the first frame, refined stills and export frames.

- In-app testing covers the OrcaSlicer 2.5.4 Linux x64 Flatpak. Windows and macOS packages passed native CI checks. Their embedded web views, permission prompts and hardware rendering still need testing in OrcaSlicer.
- The page uses a session-specific loopback WebSocket. The renderer reads up to 256 MiB of G-code.
- After the first native frame, the page requests the visible scene, shadow, density grid and lighting. It uploads paths in chunks of at most 15 MiB and keeps them until the slice changes. Each GPU copy of the paths costs 60 bytes per segment. Layer and visibility changes refresh the density grid. Camera movement reuses the uploaded scene.
- Both renderers specialize the shared filament shader for the active material effects. After 800 ms at rest with WebGL motion ready, the native renderer releases its duplicate geometry and temporary frame buffers. The next drag starts restoring geometry while WebGL draws. A converged HDR image stays available for PNG export until the view changes.
- On a WebGL 2 device with floating-point render targets, the page renders opaque camera motion locally with temporal antialiasing at up to 1.25 times the viewport dimensions. The material pass tests against a copy of the normal pass depth. The first native frame after motion replaces the WebGL canvas. At rest, wgpu tests visibility at each MSAA sample before shading. Opaque previews use the web renderer’s convergence shader to stop when local RGB changes settle. PNG export uses the selected sample count or the shared automatic quality policy. The web and native renderers use the same Rust scheduling code for shadow rows and shading costs. The plugin submits full MSAA stills and the web renderer can present a draft first. The renderer accumulates up to 64 HDR samples and sends lossless RGBA frames at up to 4096 pixels per side. The target is 3.5 megapixels for motion and standard displays. Stills on displays with a device pixel ratio of 1.5 or higher use up to 5 megapixels.
- During preparation, when editing scene settings, or when WebGL is unavailable or loses its context, movement uses the adaptive native renderer. Transparent exports, light transmission, ColorMix and **Banana for scale** use native rendering. The build embeds the same scale mesh that the website generates. Ordinary multicolor PLA prints support local WebGL motion.

## Build a release

Only maintainers need Rust, Node.js 24, npm, Git, naga-cli 31.0.1 and Zig (tested with 0.14.1). Run from the web repository root on Linux x86-64. The last command links against Zig's glibc 2.28 target and writes the wheel and its SHA-256 checksum under `build/`. It uses the tracked source file list from Git. No local OrcaSlicer is required for packaging.

```sh
npm ci
rustup target add wasm32-unknown-unknown
cargo install naga-cli --version 31.0.1 --locked
node studio.mjs
python3 plugins/orcaslicer/build.py
(cd build && sha256sum -c fdm_preview-0.9.5-cp312-cp312-manylinux_2_28_x86_64.whl.sha256)
```

The bundle compiles the website’s WGSL to GLSL ES 3.00 with Naga. The installer contains the compiled shaders and camera WebAssembly. Users do not need the build tools.

### Build a macOS Universal 2 wheel

Use a Mac with Xcode command line tools, Rust, Node.js 24, npm, Git, Python 3 and the web build prerequisites above. From the web repository root, run these commands after generating the studio assets.

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
python3 plugins/orcaslicer/build.py --macos
(cd build && shasum -a 256 -c fdm_preview-0.9.5-cp312-cp312-macosx_12_0_universal2.whl.sha256)
```

The Mac build runs `codesign --verify --strict` and starts the combined renderer with `--check`. On x86-64 Linux, the same command needs Clang, LLD, llvm-lipo and `SDKROOT` pointing to macOS SDK linker definitions. Cross-compilation checks that both architectures are present. To verify on each Mac, test a project path containing spaces and Korean text, reslice after changing layer height, inspect a post-processed export and open a saved transparent PNG. Confirm that closing the slicer stops the renderer.

### Cross-compile for Windows x64

Use the same Linux build environment and web assets with MinGW-w64 GCC, MinGW-w64 binutils (including dlltool), and LLVM LLD on PATH. Zig is only used for the Linux build. From the web repository root, run the following commands after the web build prerequisites above.

```sh
rustup target add x86_64-pc-windows-gnu
python3 plugins/orcaslicer/build.py --windows
(cd build && sha256sum -c fdm_preview-0.9.5-cp312-cp312-win_amd64.whl.sha256)
```

For a Windows smoke test, install the wheel in a separate profile. Use paths containing spaces and non-ASCII characters. Slice a cube, change layer height, reslice, enable the pipeline observer and export G-code. Verify the layer count changes, the page shows **Post-processed**, a PNG opens from the export directory and `fdm-orca.exe` exits on shutdown.

## Temporary development sessions

For a profile without the permanent plugin, bundle the page with `node plugins/orcaslicer/bundle.mjs`, build with `cargo build --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` and run `python3 plugins/orcaslicer/run.py --datadir PATH`. This starts a host renderer and registers a temporary page. It redirects Orca's temporary directory into a private cache for the session. After an abnormal exit, recovery files may remain under `~/.cache/fdm-orca` and require manual recovery.

## Verify

After building the release, run `npm run core` then `node --test plugins/orcaslicer/preview.test.mjs` to exercise native fallback with browser WebGPU and WebGL disabled. On a GPU-backed X11 display, run the same test with `ORCA_WEBGL=1` to verify WebGL motion, geometry reuse, the transition to native stills and PNG output. Run `python3 -m unittest discover -s plugins/orcaslicer` to test installation, updates, permissions and removal. Run `cargo test --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` to check file detection, reslicing, frame limits and saving.

For a manual check, launch the normal icon twice, closing the app between runs. Verify that the page is available both times and that `fdm-orca` runs only after opening the page and exits with OrcaSlicer. Slice a 48 mm tall Benchy at 0.20 mm with a 0.20 mm first layer. Compare the final layer number and color with Orca's Preview. The X1 Carbon, A1 mini and P1S profiles produced 240 layers in OrcaSlicer 2.5.4. With P1S, add a cube in a second filament, arrange both objects and keep the prime tower away from exclusion zones. Check the two colors, then hide the tower. For a Prusa CORE One, reslice a 25 mm cube after changing layer height from 0.20 to 0.15 mm and check that the preview updates. These checks require no printer connection.

## GitHub Releases

Run **Actions → OrcaSlicer wheels → Run workflow** to build and test without publishing. Download the combined artifact named `orcaslicer-<version>` from the run. It contains three wheels and their individual SHA-256 files.

To publish, set `VERSION` in `plugins/orcaslicer/build.py` to a three-part release number, update the example filenames in this guide and include the changes in the release commit. Push that commit to `main`. From a checkout at the tip of `main`, run the following command with the new version and a maintainer's authenticated GitHub CLI session.

```sh
plugins/orcaslicer/release.sh orcaslicer-vX.Y.Z
```

The script pushes the tag, waits for the wheel tests, publishes the verified GitHub draft and watches the Orca Cloud workflow. Keep the command running until both workflows finish. If interrupted after the tag push, check the wheels run before publishing its draft with `gh release edit orcaslicer-vX.Y.Z --draft=false`. An already published release only needs the Cloud run checked.

The workflow prepares the web assets once, builds on Linux x64, Windows x64 and macOS, and starts each packaged renderer with a simulated Orca host. The macOS job checks both architectures and the ad hoc signature. Linux also runs the installer, software Vulkan and browser tests. The workflow checks the six release files before creating the release. Only the GitHub publication job has repository write access. It checks that the tag still points at the tested commit. An existing release is never overwritten.

These tests do not launch OrcaSlicer. Follow the manual checks above for the embedded web view, permission dialogs, graphics hardware and printer profiles.

### Plugin Hub publishing

The [3DPreview listing](https://cloud.orcaslicer.com/p/1f57dbefd002) is connected to `e0en/3dpreview`. The GitHub Actions repository variable `ORCACLOUD_PLUGIN_ID` identifies the listing. The Cloud job reports a configuration error if the variable is missing.

The [Orca Cloud workflow](../../.github/workflows/orcacloud.yml) runs on publication of a stable GitHub release with the plugin tag prefix. It downloads and checks the three published wheels, renames them for Plugin Hub and requests a short-lived GitHub OIDC token in the release event. The [Orca Cloud guide](https://cloud.orcaslicer.com/wiki/#publish-from-github) shows this event. A tag push or a manual build does not provide the same identity.

For unattended publishing from a tag push alone, set the Actions secret `ORCA_RELEASE_TOKEN` to a fine-grained token restricted to this repository with Contents read and write. Without this secret, the tag workflow leaves a draft for the local release script because [GitHub suppresses follow-up workflows](https://docs.github.com/en/actions/concepts/security/github_token) when the built-in token publishes a release. No Orca Cloud credentials are needed.

If the upload fails, check the listing version before rerunning the failed **Orca Cloud** release job. Only higher versions are accepted. Leave published tags and wheels unchanged.
