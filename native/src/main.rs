use anyhow::{Context, Result, ensure};
use fdm_preview::{Feature, Model, Renderer, View};
use std::{
    fs::File,
    io::{BufWriter, Read},
};

fn main() -> Result<()> {
    const USAGE: &str = "usage: fdm-preview [--model-only] [--view VIEW.json] [--plate ENTRY] INPUT OUTPUT.png [WIDTH HEIGHT [LAYERS]]";
    let mut args = std::env::args_os().skip(1).peekable();
    if args.peek().is_some_and(|a| a == "--help" || a == "-h") {
        println!("{USAGE}\n--model-only hides support, purge tower, skirt and brim paths.");
        return Ok(());
    }
    let mut view = View::default();
    let mut plate = None;

    let mut model_only = false;
    while let Some(flag) = args.next_if(|s| s.to_string_lossy().starts_with("--")) {
        match flag.to_str() {
            Some("--model-only") => model_only = true,
            Some("--view") => {
                view = serde_json::from_reader(File::open(args.next().context(USAGE)?)?)?
            }
            Some("--plate") => {
                plate = Some(
                    args.next()
                        .context(USAGE)?
                        .into_string()
                        .map_err(|_| anyhow::anyhow!("invalid plate name"))?,
                )
            }
            _ => anyhow::bail!(USAGE),
        }
    }
    if model_only {
        view.hidden = vec![Feature::Support, Feature::Tower, Feature::Brim];
    }
    let args: Vec<_> = args.collect();
    ensure!(matches!(args.len(), 2 | 4 | 5), USAGE);
    if args.len() >= 4 {
        view.width = args[2].to_string_lossy().parse()?;
        view.height = args[3].to_string_lossy().parse()?;
    }
    if args.len() == 5 {
        view.layers = Some(args[4].to_string_lossy().parse()?);
    }
    let file = File::open(&args[0])?;
    ensure!(file.metadata()?.len() <= 1 << 30, "input exceeds 1 GiB");
    let ext = std::path::Path::new(&args[0])
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let model = if ext == "gcode" && plate.is_none() {
        Model::from_gcode(std::io::BufReader::new(file))?
    } else {
        let mut bytes = Vec::new();
        let limit = if ext == "3mf" { 200 << 20 } else { 1 << 30 };
        file.take(limit + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 <= limit, "Input exceeds size limit.");
        Model::from_bytes(&bytes, plate.as_deref())?
    };
    let renderer = pollster::block_on(Renderer::new())?;
    let pixels = renderer.render(&model, &view)?;
    let file = File::options()
        .write(true)
        .create_new(true)
        .open(&args[1])?;
    let mut encoder = png::Encoder::new(BufWriter::new(file), view.width, view.height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&pixels)?;
    writer.finish()?;
    Ok(())
}
