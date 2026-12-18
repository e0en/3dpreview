# Native FDM preview

Slice STL, OBJ, STEP and 3MF models or render existing G-code and BGCode to a PNG with a transparent or shaded background. Slicers can also submit extrusion paths through Rust or the C ABI. The native and browser renderers share WGSL shaders, material profiles, G-code processing and optical coefficients.

The desktop viewer supplies the `fdm-core` crate, ColorMix calibration and compatibility tests in `src/shared/`. Update the directory as a unit. The shared code handles G-code and BGCode, filament metadata, color and optics, bead sampling, corner rounding and the orthographic orbit camera.

Inline G-code colors override BGCode block defaults. For sliced 3MF files, mixed filaments use the project or plate colors for physical spools. Other filaments use project colors as defaults.

G-code uses millimetres and the XY plane. Specify arcs with either I/J offsets or a signed R. Negative R selects the longer arc. Use I/J for full circles. The parser targets 0.03 mm chord error and caps each arc at 65,536 segments.

The native CLI also accepts `-` as input for a desktop `FDMSEC01` stream on stdin. Rust callers can use `Model::from_sections`. Each ring carries eight positions in bed millimetres and eight surface normals. The renderer shares adjacent rings and uploads them only for detailed models. Density and roof blending still use the derived centreline and dimensions. Open paths need end rings from the producer.

## Build and run

Use stable Rust with Cargo, Node.js 24 and npm. From the web repository root, install the web dependencies once and generate the lighting assets. Rerun `node studio.mjs` after changing the studio lights or oak texture. Both the browser and the native renderer need the generated assets.

```sh
npm ci
node studio.mjs
cd native
cargo build --locked --release
./target/release/fdm-preview --model-only part.gcode preview.png 1280 960
```

The executable embeds the shaders and studio lighting. It needs a graphics driver with a compatible wgpu adapter. It runs without Node.js, a browser or a web server.

```text
fdm-preview [--model-only] [--mtl FILE] [--view VIEW.json] [--plate ENTRY | --slice SETTINGS.json] INPUT OUTPUT.png [WIDTH HEIGHT [LAYERS]]
```

The default is 1024 × 768 with all layers visible. A positive layer count shows the first N layers. The output path must be new. The input stays unchanged. Use the process exit status to detect errors. The default view uses 4× MSAA and the Studio lighting preset. It writes straight-alpha RGBA without the web watermark. Label shared images as renders.

`--model-only` hides support, purge tower, skirt and brim paths identified by slicer feature comments. The camera still frames the whole print.

## Still images

For a 4K still with studio lighting, run these commands from `native/` after the release build.

```sh
echo '{"background":"studio","samples":16,"temperature":6500,"intensity":100}' > target/still.json
./target/release/fdm-preview --view target/still.json ../public/benchy.bgcode benchy.png 3840 2160
```

Check the floor reflection and the hull across the center of the image. The command replaces the settings file and requires a new output path. Native PNGs have no watermark.

- `background` accepts `studio`, `ivory`, `sage`, `slate`, `charcoal`, `mat`, `glass`, `stone`, `oak` or `{"custom":[100,115,245]}`. Set `"transparent":true` to keep the selected floor's effect on the model and omit the floor from the image. Omitting the background retains the original transparent render.
- `temperature` ranges from 2500 to 10500 K and `intensity` from 0 to 200 percent.
- `vfa_um` sets the CoreXY belt error amplitude from 0 to 60 µm. `belt_pitch` is 1.5 or 2 mm (default). The rotation affects both exterior bead and shell normals before material shading. The silhouette stays fixed.
- `normal_debug` accepts `off`, `bead`, `shell`, `confidence` or `shading`. Diagnostic PNGs use a transparent background and encode normals as (N + 1) / 2 without tone mapping. Confidence is grayscale. The browser accepts the same query parameters, for example `?vfa_um=25&belt_pitch=1.5&normal_debug=shell`.
- `samples` ranges from 1 to 256 and defaults to 1. Each still sample uses 4× MSAA. Native and browser exports use the same centered Halton sequence and average linear HDR before display conversion. Motion uses one sample without accumulation.
- `tile_size` defaults to 4096 pixels per side before border padding. Use 2048 to match the browser’s 4K tile layout. It accepts 256 through the device texture limit. Smaller tiles reduce GPU memory use and repeat geometry processing. The complete RGBA output must fit in host memory. Each axis is limited to 32768 pixels and the total to 268435456 pixels.

## Preview slicing

For STEP and STP, install Open CASCADE 7.9 development headers and shared libraries, then build with `cargo build --locked --release --features step`. Set `OCCT_INCLUDE` if the headers are outside `/usr/include/opencascade`. The C++ adapter triangulates in millimetres with 0.03 mm linear and 0.3 rad angular deflection. Rust slices the resulting triangles. The default build has no OCCT dependency.

STL and OBJ inputs use the built-in slicer. A 3MF opens its embedded printer paths when available and otherwise uses the build geometry. Pass `--slice settings.json` to select slicing settings or to reslice a 3MF with embedded paths. Use this example from `native/` after the release build.

```sh
echo '{"infillPattern":"Gyroid","infillDensity":22}' > target/gyroid.json
./target/release/fdm-preview --slice target/gyroid.json ../test/cube.stl cube.png 800 600 61
```

Check that the image shows the exposed gyroid and two walls at layer 61. The 20 mm cube has 100 layers at the default height. The command replaces the sample settings file and creates a new PNG. It leaves the mesh untouched.

| JSON key | Default | Values |
| --- | --- | --- |
| nozzle | 0.4 | 0.25, 0.4, 0.6 or 0.8 mm |
| layerHeight | 0.2 | 0.05 mm to 75% of the nozzle diameter in 0.01 mm steps |
| infillDensity | 15 | Integer percentage from 0 to 100 |
| infillPattern | Cubic | Rectilinear, Grid, Aligned, Triangles, Stars, Cubic, Concentric or Gyroid |
| spiralVase | false | One continuous loop above three solid base layers |
| fuzzy | omitted | Object with spacing and thickness in mm, and optional all flag for inner walls |

The slicer creates preview paths only. It does not generate printer G-code or supports. Use meshes with closed cross sections. The native importer reads ASCII and binary STL, OBJ geometry and 3MF instances with transforms and object or part extruder assignments. It unions cross sections with matching tool and fuzzy skin settings. Prusa volume ranges select tools by triangle index. Explicit fuzzy skin settings override object and project defaults. Contour tracing tolerates reversed winding and flat open rims. It can close one missing triangle with edges up to 0.2 mm and discard collapsed STL bases within 0.05 mm of the bottom.

Prusa and Bambu face paint and 3MF material groups apply to walls and dense surfaces at 0.2 mm sampling intervals. For OBJ colors pass `--mtl colors.mtl` or supply the MTL bytes to `Model::slice_obj` or `fdm_slice_obj`. The importer reads up to 4 MiB of diffuse colors and never opens paths embedded in the model.

Prusa Full Spectrum virtual tools alternate physical filaments by ratio on layers where each tool prints. Bambu mixed filaments split each extrusion by sublayer thickness and preserve one layer index. Gradient mixes are unsupported. Virtual projects enable optical mixing and use calibrated profiles for recognized swatches. Explicit view materials take precedence.

## Rust integration

Add a path dependency on this crate and use the host's executor to await `Renderer::new()`. Keep the renderer and model alive across frames. The renderer caches GPU buffers for the most recently rendered model and uploads more chunks as you reveal layers. Changing the visible path count or hidden features rebuilds the density grid. Camera, light and material edits reuse it.

```rust
use fdm_preview::{Feature, Model, Renderer, View};

fn preview(renderer: &Renderer) -> anyhow::Result<Vec<u8>> {
    let mut model = Model::default();
    let points = [[0., 0., 0.2], [20., 0., 0.2], [20., 10., 0.2]];
    model.push_path(&points, 0.45, 0.2, 0, Feature::Wall, 0)?;
    let view = View {
        colors: vec![[45, 120, 192]],
        ..View::default()
    };
    renderer.render(&model, &view)
}
```

Call `Model::slice_file(bytes, name, settings)` for a model file, or `Model::slice_mesh(&triangles, settings)` for triangle triples in millimetres. Both return a model without initializing a GPU. Settings use `fdm_preview::slice::SliceSettings`. XY is preserved and the build starts at Z = 0. The limits are four million triangles and 2 m per axis.

For existing paths, pass one continuous path per call with bead-top XYZ, width and height in millimetres, tool number, feature and consecutive zero-based layer index. Repeat the first point to close a loop. For sliced text, pass a buffered reader to `Model::from_gcode`. The library returns tightly packed RGBA8 rows from the top of the image.

Use `Model::from_bytes(bytes, plate)` for BGCode v1 or ZIP-based 3MF with embedded G-code or BGCode. For a multi-plate file, supply an exact entry name such as `--plate Metadata/plate_2.gcode`. Omitting the plate lists the choices in the error. Limits are 200 MiB for 3MF, 1 GiB for decoded G-code and 32 active tools.

## Interactive preview

Call `render_into` on a worker thread. It waits for GPU readback and reuses the output vector. One renderer processes one frame at a time. While a frame is in flight, keep only the latest requested view.

```rust
fn orbit(renderer: &fdm_preview::Renderer, model: &fdm_preview::Model) -> anyhow::Result<Vec<u8>> {
    let mut pixels = Vec::new();
    let mut view = fdm_preview::View {
        moving: true, zoom: 1.2, pan: [0.1, 0.0], light: 1,
        ..Default::default()
    };
    for angle in [-60., -55., -50.] {
        view.azimuth = angle;
        renderer.render_into(model, &view, &mut pixels)?;
        // Send or display this frame before reusing pixels.
    }
    view.moving = false;
    renderer.render_into(model, &view, &mut pixels)?;
    Ok(pixels)
}
```

The CLI and C API accept the same options in the view JSON. For example, `{"moving":true,"zoom":1.2,"pan":[0.1,0],"light":1}` selects a single sample for motion. Set `moving` to false when input stops to restore 4× MSAA. Zoom must be positive and defaults to 1. Pan defaults to zero. Each unit moves the image by half the viewport width or height, positive right and up. Light indices are 0 for Studio (default), 1 for Softbox and 2 for Side light.

Set `temporal` to true alongside `moving` to smooth highlights during rotation. Reuse the same renderer and model or C handle across frames. The renderer reprojects the previous view while keeping the current silhouette and transparent background. Two HDR textures cost 16 bytes per pixel in total. The default is off. A still frame drops the history.

Replacing the model or appending a path invalidates cached geometry on the next render. Call `renderer.clear_cache()` to free cached buffers when closing a preview. The device, pipelines and lights remain available. In C, `fdm_clear` also discards the model. After updating the crate, Rust callers that enumerate every `View` field can add `..View::default()` to use the new defaults.

## Materials

The CLI accepts a JSON file via `--view`. Pass the same JSON as a string to `fdm_render`. All fields are optional. The first material applies to the first tool that extrudes, even if its physical tool number is 6. An explicit material color overrides the slicer color. Set `file_colors` to false to use the cyclic `colors` palette instead of imported colors.

```json
{
  "azimuth": -60,
  "elevation": 22,
  "blend": true,
  "materials": [
    {"preset": "mix", "color": [0, 187, 214]},
    {"preset": "mix", "color": [220, 0, 174]},
    {"preset": "clear", "transmission": 0.65, "roughness": 0.18}
  ]
}
```

Available presets are `pla`, `matte`, `glossy`, `silk`, `galaxy`, `marble`, `clear`, `carbon` and `mix`. Each accepts sRGB bytes, roughness and transmission from 0 to 1, and boolean silk, particles and glitter overrides. Enable `blend` for optical mixing across layers. Select `mix` for calibrated swatches and aliases in `native/src/shared/colormix.json`. For ordinary models, native mixing is opt-in. The web UI additionally detects profiles by project name.

## C and C++ integration

Link against `libfdm_preview.so` on Linux and include [fdm_preview.h](include/fdm_preview.h). The [test client](tests/plugin.c) demonstrates file, mesh and path input. Compile and run it from `native/` after building the release library.

```sh
cc -std=c11 -Iinclude tests/plugin.c -Ltarget/release -lfdm_preview -o target/plugin
LD_LIBRARY_PATH=target/release ./target/plugin
```

Use `fdm_slice_file` for model bytes and `fdm_slice_mesh` for nine doubles per triangle. Both take the same optional settings JSON as `--slice` and replace the current model on success.

Keep one handle per serial caller. Create it with `fdm_create`, load a file with `fdm_load` or submit each path with `fdm_push_path`, then call `fdm_render` with a caller-owned output buffer. Inspect `fdm_error()` on failure. Call `fdm_clear` before constructing a replacement model from paths. Release the handle with `fdm_destroy`. GPU initialization happens on the first render. Rendering waits for GPU readback, so run it outside the UI thread.

## Verify

From `native/`, run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test`. Build the WASM module with `npm run core` from the web root first, then run `cargo test -- --include-ignored` from `native/` with Node.js, the web dependencies and a GPU for browser parity, padded readback, layer visibility and mixed-color rendering. From the web root, install the Rust target using `rustup target add wasm32-unknown-unknown` and run `npm test` for the browser build, WASM parity tests and offline Chromium tests.

For repeatable timing, run `cargo run --release --locked --example measure -- ../public/benchy.bgcode '{"width":800,"height":600}'` from `native/`. Add `"moving":true` to measure interaction. The command reports renderer initialization, first frame, median parse time from five runs and median and p95 frame times over 35 camera poses. It includes GPU readback, skips PNG compression and writes no images.
