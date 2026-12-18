# Native FDM preview

Render existing G-code and BGCode to a transparent PNG. Slicers can also submit extrusion paths through Rust or the C ABI. The native and browser renderers share WGSL shaders, material profiles, G-code processing and optical coefficients.

## Build and run

Use stable Rust with Cargo, Node.js 24 and npm. From the web repository root, install the web dependencies once and generate the lighting assets. Rerun `node studio.mjs` after changing the studio lights.

```sh
npm ci
node studio.mjs
cd native
cargo build --locked --release
./target/release/fdm-preview --model-only part.gcode preview.png 1280 960
```

The executable embeds the shaders and studio lighting. It needs a graphics driver with a compatible wgpu adapter. It runs without Node.js, a browser or a web server.

```text
fdm-preview [--model-only] [--view VIEW.json] [--plate ENTRY] INPUT OUTPUT.png [WIDTH HEIGHT [LAYERS]]
```

The default is 1024 × 768 with all layers visible. A positive layer count shows the first N layers. The output path must be new. The input stays unchanged. Use the process exit status to detect errors. The renderer uses 4× MSAA and one studio exposure. It writes straight-alpha RGBA without the web watermark. Label shared images as renders.

`--model-only` hides support, purge tower, skirt and brim paths identified by slicer feature comments. The camera still frames the whole print.

## Rust integration

Add a path dependency on this crate and use the host's executor to await `Renderer::new()`. Reuse the renderer to keep the GPU device, pipelines and studio textures alive. Each render uploads the selected segments and rebuilds the density grid.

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

For existing paths, pass one continuous path per call with bead-top XYZ, width and height in millimetres, tool number, feature and consecutive zero-based layer index. Repeat the first point to close a loop. For sliced text, pass a buffered reader to `Model::from_gcode`. The library returns tightly packed RGBA8 rows from the top of the image.

Use `Model::from_bytes(bytes, plate)` for BGCode v1 or ZIP-based 3MF with embedded G-code or BGCode. For a multi-plate file, supply an exact entry name such as `--plate Metadata/plate_2.gcode`. Omitting the plate lists the choices in the error. Limits are 200 MiB for 3MF, 1 GiB for decoded G-code and 32 active tools.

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

Available presets are `pla`, `matte`, `glossy`, `silk`, `galaxy`, `marble`, `clear`, `carbon` and `mix`. Each accepts sRGB bytes, roughness and transmission from 0 to 1, and boolean silk, particles and glitter overrides. Enable `blend` for optical mixing across layers. Select `mix` for calibrated swatches and aliases in `src/colormix.json`. Native mixing is opt-in. The web UI additionally detects profiles by project name.

## C and C++ integration

Link against `libfdm_preview.so` on Linux and include [fdm_preview.h](include/fdm_preview.h). The [test client](tests/plugin.c) demonstrates file and path input. Compile and run it from `native/` after building the release library.

```sh
cc -std=c11 -Iinclude tests/plugin.c -Ltarget/release -lfdm_preview -o target/plugin
LD_LIBRARY_PATH=target/release ./target/plugin
```

Keep one handle per serial caller. Create it with `fdm_create`, load a file with `fdm_load` or submit each path with `fdm_push_path`, then call `fdm_render` with a caller-owned output buffer. Inspect `fdm_error()` on failure. Call `fdm_clear` before constructing a replacement model from paths. Release the handle with `fdm_destroy`. GPU initialization happens on the first render. Rendering waits for GPU readback, so run it outside the UI thread.

## Verify

From `native/`, run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test`. Run `cargo test -- --include-ignored` with Node.js, the web dependencies and a GPU for browser parity, padded readback, layer visibility and mixed-color rendering. From the web root, install the Rust target using `rustup target add wasm32-unknown-unknown` and run `npm test` for the browser build, WASM parity tests and offline Chromium tests.
