# FDM Preview for OrcaSlicer

Open a native Rust and wgpu rendering of the last sliced plate inside OrcaSlicer. The page reads extrusion paths and filament colors from Orca's temporary G-code. Preview settings only affect the image. The plugin never sends commands to a printer.

## Install for the current Linux user

Use the `com.orcaslicer.OrcaSlicer` Flatpak, Python 3.10 or newer, and a graphics driver supported by wgpu. For the initial build, install stable Rust, Node.js 24 and npm. From the web repository root, run the following commands. Skip the first two if you already generated the [native lighting assets](../../native/README.md#build-and-run).

```sh
npm ci
node studio.mjs
python3 plugins/orcaslicer/install.py
```

Close OrcaSlicer before installing or updating. The installer builds the renderer against the installed Flatpak runtime's math library. It copies the executable, embedded page and enabled plugin state into `~/.var/app/com.orcaslicer.OrcaSlicer/config/OrcaSlicer/orca_plugins/fdm-preview`. The installed copy works independently of this checkout.

Start OrcaSlicer from its usual icon. Opening **FDM Preview** starts one renderer inside the Flatpak. The plugin grants permission for that exact command, including the slice directory and PNG destination. It needs no full-access permission, host service or Flatpak override. Closing OrcaSlicer closes the renderer's control pipe and stops the process.

Run the installer again to update the installed copy, including after a runtime change if the renderer stops loading. Pass `--output PATH` to set a PNG directory writable inside the Flatpak. Use `--datadir PATH` to select another profile for installation or removal. To remove the plugin, close OrcaSlicer and run the following command. Saved images are kept.

```sh
python3 plugins/orcaslicer/install.py --uninstall
```

## Preview a plate

1. In **Prepare**, choose a printer and filament, load the model and click **Slice plate**.
2. Open **FDM Preview** in the top bar. Widen the window if the tab is missing. Bambu profiles can have an extra Calibration tab.
3. Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. Move **Layer** to inspect infill. The renderer switches back to 4× MSAA when motion stops.
4. Choose a filament to adjust its color and finish. The number matches Orca's filament list and the T number identifies the G-code tool. The initial finish is PLA. **Hide support, tower and brim** filters those paths without changing the camera framing.
5. **Save PNG** creates a new transparent image under `~/Pictures/FDM Preview` by default. The page displays the saved path. Label shared images as renders.

## Integration limits

- Tested on the Linux x86-64 Flatpak of OrcaSlicer 2.5.4. The installed version reads the current Flatpak instance's private `/tmp/orcaslicer_<uid>/orcaslicer_model` directory. It leaves Orca's temporary directory and recovery settings unchanged.
- The renderer checks the latest hidden G-code in the session's project Metadata directories about every 1.5 seconds. Orca's file layout and filament usage footer are version dependent. Reslice after edits or a failed slice. Switching plates alone can leave the previous result on screen. A new slice resets the camera, layer and filament overrides.
- The page uses a session-specific loopback WebSocket. The renderer reads up to 256 MiB of G-code. The longest frame side is capped at 1000 pixels during motion and 2048 pixels at rest. The public website does not need this process.

## Temporary development sessions

For a profile without the permanent plugin, build with `cargo build --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` and run `python3 plugins/orcaslicer/run.py --datadir PATH`. This starts a host renderer and registers a temporary page. It redirects Orca's temporary directory into a private cache for the session. After an abnormal exit, recovery files may remain under `~/.cache/fdm-orca` and require manual recovery.

## Verify

Run `python3 -m unittest discover -s plugins/orcaslicer` to test installation, updates, permissions and removal. Run `cargo test --locked --release --manifest-path plugins/orcaslicer/Cargo.toml --target-dir native/target` to check file detection, reslicing, frame formats, saving and renderer shutdown.

For a manual check, launch the normal icon twice, closing the app between runs. Verify that the page is available both times and that `fdm-orca` runs only after opening the page and exits with OrcaSlicer. Slice a 48 mm tall Benchy at 0.20 mm with a 0.20 mm first layer. Compare the final layer number and color with Orca's Preview. The X1 Carbon, A1 mini and P1S profiles produced 240 layers in OrcaSlicer 2.5.4. With P1S, add a cube in a second filament, arrange both objects and keep the prime tower away from exclusion zones. Check the two colors, then hide the tower. For a Prusa CORE One, reslice a 25 mm cube after changing layer height from 0.20 to 0.15 mm and check that the preview updates. These checks require no printer connection.
