# FDM Preview for OrcaSlicer

Open a native Rust and wgpu rendering of the last sliced plate inside OrcaSlicer. The page reads extrusion paths and filament colors from Orca's temporary G-code. Preview settings only affect the image. The plugin never sends commands to a printer.

## Install for the current Linux user

Use the single file `fdm-preview-linux-x86_64.pyz` on Linux x86-64 with Python 3.10 or newer. The archive contains the renderer, page, material presets, installer, source and license. Installation works offline with the `com.orcaslicer.OrcaSlicer` Flatpak already installed. Close OrcaSlicer first. From the download directory, run the following command.

```sh
python3 fdm-preview-linux-x86_64.pyz
```

Launch the usual OrcaSlicer icon. **FDM Preview** starts one renderer inside the Flatpak on first use. The installed copy works independently of the archive and source checkout. The installer grants the plugin permission for the specific renderer command, including its input directory and PNG destination. Closing OrcaSlicer releases the control pipe and stops the renderer.

The installer checks for the Python Pages class name in the standard Orca executable when present and runs the bundled binary inside the Flatpak before replacing the plugin. These checks do not guarantee that every host API or slice format is compatible. The renderer needs glibc 2.28 or newer in its execution environment and a wgpu-compatible graphics driver.

Run the same command to update the plugin. Pass `--output PATH` for a PNG directory writable inside the Flatpak or `--datadir PATH` for a different Orca profile. The default install directory is `~/.var/app/com.orcaslicer.OrcaSlicer/config/OrcaSlicer/orca_plugins/fdm-preview`. To remove the plugin, close OrcaSlicer and run the following command. Saved images are kept.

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
2. Open **FDM Preview** in the top bar. Widen the window if the tab is missing. Bambu profiles can have an extra Calibration tab.
3. Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. Move **Layer** to inspect infill. The renderer switches back to 4× MSAA when motion stops.
4. Choose a filament to adjust its color and finish. The number matches Orca's filament list and the T number identifies the G-code tool. The initial finish is PLA. **Hide support, tower and brim** filters those paths without changing the camera framing.
5. **Save PNG** creates a new transparent image under `~/Pictures/FDM Preview` by default. The page displays the saved path. Label shared images as renders.

## Integration limits

- The same renderer binary produced identical 240-layer Benchy previews in the Linux x86-64 Flatpaks of OrcaSlicer 2.5.1, 2.5.2, 2.5.3 and 2.5.4. The installed version reads the current Flatpak instance's private `/tmp/orcaslicer_<uid>/orcaslicer_model` directory. It leaves Orca's temporary directory and recovery settings unchanged.
- The renderer checks the latest hidden G-code in the session's project Metadata directories about every 1.5 seconds. Orca's file layout and filament usage footer are version dependent. Reslice after edits or a failed slice. Switching plates alone can leave the previous result on screen. A new slice resets the camera, layer and filament overrides.
- The page uses a session-specific loopback WebSocket. The renderer reads up to 256 MiB of G-code. The longest frame side is capped at 1000 pixels during motion and 2048 pixels at rest. The public website does not need this process.

## Build a release

Only maintainers need Rust, Node.js 24, npm, Git and Zig (tested with 0.14.1). Run from the web repository root on Linux x86-64. The last command links against Zig's glibc 2.28 target and writes the executable archive and its SHA-256 checksum under `build/`. It uses the tracked source file list from Git. No local OrcaSlicer is required for packaging.

```sh
npm ci
node studio.mjs
python3 plugins/orcaslicer/build.py
(cd build && sha256sum -c fdm-preview-linux-x86_64.pyz.sha256)
```

## Temporary development sessions

For a profile without the permanent plugin, build with `cargo build --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` and run `python3 plugins/orcaslicer/run.py --datadir PATH`. This starts a host renderer and registers a temporary page. It redirects Orca's temporary directory into a private cache for the session. After an abnormal exit, recovery files may remain under `~/.cache/fdm-orca` and require manual recovery.

## Verify

Run `python3 -m unittest discover -s plugins/orcaslicer` to test installation, updates, permissions and removal. Run `cargo test --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` to check file detection, reslicing, frame formats, saving and renderer shutdown.

For a manual check, launch the normal icon twice, closing the app between runs. Verify that the page is available both times and that `fdm-orca` runs only after opening the page and exits with OrcaSlicer. Slice a 48 mm tall Benchy at 0.20 mm with a 0.20 mm first layer. Compare the final layer number and color with Orca's Preview. The X1 Carbon, A1 mini and P1S profiles produced 240 layers in OrcaSlicer 2.5.4. With P1S, add a cube in a second filament, arrange both objects and keep the prime tower away from exclusion zones. Check the two colors, then hide the tower. For a Prusa CORE One, reslice a 25 mm cube after changing layer height from 0.20 to 0.15 mm and check that the preview updates. These checks require no printer connection.
