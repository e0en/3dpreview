# FDM Preview for OrcaSlicer

Open a native Rust and wgpu rendering of the last sliced plate inside OrcaSlicer. The page reads extrusion paths and filament colors from Orca's temporary G-code. Preview settings only affect the image. The plugin never sends commands to a printer.

## Run on Linux

Use the `com.orcaslicer.OrcaSlicer` Flatpak, Python 3.10 or newer, and a graphics driver supported by wgpu. For the initial build, install stable Rust, Node.js 24 and npm. From the web repository root, run the following commands. Skip the first two if you already generated the [native lighting assets](../../native/README.md#build-and-run).

```sh
npm ci
node studio.mjs
cargo build --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target
python3 plugins/orcaslicer/run.py
```

Close any OrcaSlicer instance using the same profile first. Start each preview session with the Python command. You can pass a model path after the command. Use `--datadir PATH` for a separate Orca profile, `--x11` for an X11 display or `--output PATH` to change the PNG directory.

1. In **Prepare**, choose a printer and filament, load the model and click **Slice plate**.
2. Open **FDM Preview** in the top bar. Widen the window if the tab is missing. Bambu profiles can have an extra Calibration tab.
3. Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. Move **Layer** to inspect infill. The renderer switches back to 4× MSAA when motion stops.
4. Choose a filament to adjust its color and finish. The number matches Orca's filament list and the T number identifies the G-code tool. The initial finish is PLA. **Hide support, tower and brim** filters those paths without changing the camera framing.
5. **Save PNG** creates a new transparent image under `~/Pictures/FDM Preview` by default. The page displays the saved path. Label shared images as renders.

## Integration limits

- Tested with the Linux Flatpak of OrcaSlicer 2.5.4. The launcher creates an enabled Python Pages plugin in a temporary directory under the selected profile's `orca_plugins`. It removes the plugin on exit. Starting Orca normally does not start the renderer.
- Each launch sets a private temporary directory under `$XDG_CACHE_HOME/fdm-orca` (normally `~/.cache/fdm-orca`). The launcher preserves this directory after abnormal exit or if a project lock remains. Orca may not discover those recovery files on the next launch.
- The renderer checks the latest hidden G-code in the session's project Metadata directories about every 1.5 seconds. Orca's file layout and filament usage footer are version dependent. Reslice after edits or a failed slice. Switching plates alone can leave the previous result on screen. A new slice resets the camera, layer and filament overrides.
- The page uses a session-specific loopback WebSocket. The host process reads up to 256 MiB of G-code. The longest frame side is capped at 1000 pixels during motion and 2048 pixels at rest. The public website does not need this process.

## Verify

Run `cargo test --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` to check file detection, reslicing, frame formats and saving.

For a manual check, slice a 48 mm tall Benchy at 0.20 mm with a 0.20 mm first layer. Compare the final layer number and color with Orca's Preview. The X1 Carbon, A1 mini and P1S profiles produced 240 layers in OrcaSlicer 2.5.4. With P1S, add a cube in a second filament, arrange both objects and keep the prime tower away from exclusion zones. Check the two colors, then hide the tower. For a Prusa CORE One, reslice a 25 mm cube after changing layer height from 0.20 to 0.15 mm and check that the preview updates. These checks require no printer connection.
