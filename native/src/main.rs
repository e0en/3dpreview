use anyhow::{Context, Result, ensure};
use fdm_preview::{Feature, Model, Renderer, View};
use std::{
    fs::File,
    io::{BufWriter, Read},
};

fn main() -> Result<()> {
    const USAGE: &str = "usage: fdm-preview [--model-only] [--mtl FILE] [--view VIEW.json] [--plate ENTRY | --slice SETTINGS.json] INPUT OUTPUT.png [WIDTH HEIGHT [LAYERS]]";
    let mut args = std::env::args_os().skip(1).peekable();
    if args.peek().is_some_and(|a| a == "--help" || a == "-h") {
        println!(
            "{USAGE}\n--model-only hides support, purge tower, skirt and brim paths.\nUse - for binary FDMSEC01 sections on stdin.\nSTL, OBJ, optional STEP and unsliced 3MF use preview slicing. --slice forces mesh slicing with JSON settings."
        );
        return Ok(());
    }
    let mut view = View::default();
    let mut plate = None;
    let mut mtl = None;
    let mut settings = None;
    let mut model_only = false;
    while let Some(flag) = args.next_if(|s| s.to_string_lossy().starts_with("--")) {
        match flag.to_str() {
            Some("--model-only") => model_only = true,
            Some("--mtl") => mtl = Some(args.next().context(USAGE)?),
            Some("--view") => {
                view = serde_json::from_reader(File::open(args.next().context(USAGE)?)?)?
            }
            Some("--slice") => {
                settings = Some(serde_json::from_reader(File::open(
                    args.next().context(USAGE)?,
                )?)?)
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
    let ext = std::path::Path::new(&args[0])
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    ensure!(mtl.is_none() || ext == "obj", "--mtl requires OBJ input.");
    let mesh = matches!(ext.as_str(), "stl" | "obj" | "step" | "stp");
    ensure!(
        settings.is_none() || mesh || ext == "3mf",
        "--slice requires STL, OBJ, STEP or 3MF."
    );
    ensure!(
        plate.is_none() || (settings.is_none() && ext == "3mf"),
        "--plate requires a sliced 3MF without --slice."
    );
    let model = if args[0] == "-" {
        Model::from_sections(std::io::BufReader::new(std::io::stdin().lock()))?
    } else {
        let file = File::open(&args[0])?;
        ensure!(file.metadata()?.len() <= 1 << 30, "input exceeds 1 GiB");
        if ext == "gcode" {
            Model::from_gcode(std::io::BufReader::new(file))?
        } else {
            let mut bytes = Vec::new();
            let limit = if mesh || ext == "3mf" {
                200 << 20
            } else {
                1 << 30
            };
            file.take(limit + 1).read_to_end(&mut bytes)?;
            ensure!(bytes.len() as u64 <= limit, "Input exceeds size limit.");
            if let Some(path) = mtl {
                let mut library = vec![];
                File::open(path)?
                    .take((4 << 20) + 1)
                    .read_to_end(&mut library)?;
                Model::slice_obj(&bytes, &library, settings.unwrap_or_default())?
            } else if mesh || settings.is_some() {
                Model::slice_file(&bytes, &ext, settings.unwrap_or_default())?
            } else {
                Model::from_bytes(&bytes, plate.as_deref())?
            }
        }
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
