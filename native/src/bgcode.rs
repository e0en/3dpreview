use crate::{Model, Palette};
use anyhow::Result;
use std::io::{BufRead, BufReader};

#[path = "shared/bgcode.rs"]
mod codec;

type Settings = std::collections::HashMap<String, String>;

// Decode a block at a time. G-code lines may cross block boundaries, so
// keep a single buffered parser for the entire stream.
pub(crate) fn parse(
    input: impl BufRead,
    drain: impl FnMut(&mut Model),
) -> Result<(Model, Settings)> {
    let mut blocks = codec::Decoder::new(input)?;
    let reader = BufReader::new(&mut blocks);
    let mut model = crate::gcode::parse_stream(reader, drain)?;
    let mut palette = Palette::default();
    let mut settings = blocks.into_settings();
    for (key, value) in &settings {
        palette.comment(&format!("{key}={value}"));
    }
    settings.remove("filament_type");
    palette.overlay(model.palette);
    model.palette = palette;
    Ok((model, settings.into_iter().collect()))
}

#[test]
fn inline_palette_overrides_block_color_without_changing_import_settings() -> Result<()> {
    let (model, settings) = parse(codec::sample().as_slice(), |_| {})?;
    assert_eq!(model.palette.types[0].as_deref(), Some("PLA"));
    assert_eq!(model.colors()[0].as_deref(), Some("#ABCDEF"));
    assert_eq!(
        settings,
        Settings::from([("filament_colour".into(), "#112233".into())])
    );
    Ok(())
}
