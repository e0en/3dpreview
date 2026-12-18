// End-to-end timings include synchronized GPU readback but exclude PNG compression.
use anyhow::{Context, Result};
use fdm_preview::{Model, Renderer, View};
use std::time::Instant;

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let bytes = std::fs::read(args.next().context("expected G-code or BGCode path")?)?;
    let mut view: View = serde_json::from_str(&args.next().unwrap_or_else(|| "{}".into()))?;
    let start = Instant::now();
    let renderer = pollster::block_on(Renderer::new())?;
    let init = start.elapsed();
    let mut loads = vec![];
    for _ in 0..5 {
        let start = Instant::now();
        let model = Model::from_bytes(&bytes, None)?;
        loads.push(start.elapsed());
        std::hint::black_box(&model);
    }
    let model = Model::from_bytes(&bytes, None)?;
    let mut rgba = vec![];
    let start = Instant::now();
    renderer.render_into(&model, &view, &mut rgba)?;
    let first = start.elapsed();
    let mut frames = vec![];
    for _ in 0..35 {
        let start = Instant::now();
        renderer.render_into(&model, &view, &mut rgba)?;
        frames.push(start.elapsed());
        view.azimuth += 1.;
    }
    frames.sort_unstable();
    loads.sort_unstable();
    println!(
        "init {init:?} first {first:?} load {:?} frame {:?} p95 {:?}",
        loads[2], frames[17], frames[33]
    );
    Ok(())
}
