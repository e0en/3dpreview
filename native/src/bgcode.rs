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
    mut palette: Palette,
    drain: impl FnMut(&mut Model),
) -> Result<(Model, Settings)> {
    let mut blocks = codec::Decoder::new(input)?;
    let reader = BufReader::new(&mut blocks);
    let mut model = crate::gcode::parse_stream(reader, Palette::default(), drain)?;
    let mut settings: Settings = blocks.into_settings().into_iter().collect();
    settings.remove("filament_type");
    for (key, value) in &settings {
        palette.comment(&format!("{key}={value}"));
    }
    for (dest, source) in [
        (&mut palette.filament, model.palette.filament),
        (&mut palette.extruder, model.palette.extruder),
    ] {
        dest.resize(dest.len().max(source.len()), None);
        for (i, color) in source.into_iter().enumerate() {
            if color.is_some() {
                dest[i] = color;
            }
        }
    }
    model.palette = palette;
    Ok((model, settings))
}

#[test]
fn inline_palette_overrides_block_color_without_changing_import_settings() -> Result<()> {
    let (model, settings) = parse(codec::sample().as_slice(), Palette::default(), |_| {})?;
    assert_eq!(model.colors()[0].as_deref(), Some("#ABCDEF"));
    assert_eq!(
        settings,
        Settings::from([("filament_colour".into(), "#112233".into())])
    );
    Ok(())
}
