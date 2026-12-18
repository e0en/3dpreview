use crate::{Model, Palette};
use anyhow::{Result, bail, ensure};
use std::io::{BufRead, BufReader, Cursor, Read, Seek};

const LIMIT: usize = 1 << 30;

impl Model {
    /// Load text G-code, BGCode, or a sliced 3MF. For multi-plate files
    /// pass the exact entry name, for example Metadata/plate_1.gcode.
    pub fn from_bytes(bytes: &[u8], plate: Option<&str>) -> Result<Self> {
        if bytes.starts_with(b"PK\x03\x04") {
            ensure!(bytes.len() <= 200 << 20, "3MF exceeds 200 MiB");
            let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
            let names = plates(&zip)?;

            let name = match (plate, names.as_slice()) {
                (None, []) => return Self::slice_file(bytes, "3mf", Default::default()),
                (Some(_), []) => bail!("3MF contains no sliced plates"),
                (None, [name]) => name,
                (Some(name), _) if names.iter().any(|s| s == name) => name,
                _ => bail!("select a plate with --plate from {:?}", names),
            };
            return Ok(plate_model(&mut zip, name, |_| {})?.0);
        }
        ensure!(plate.is_none(), "plate selection requires a 3MF");
        ensure!(bytes.len() <= LIMIT, "file exceeds 1 GiB");
        if bytes.starts_with(b"GCDE") {
            return Ok(crate::bgcode::parse(bytes, |_| {})?.0);
        }
        crate::gcode::parse(bytes)
    }
}

pub(crate) fn plates<R: Read + Seek>(zip: &zip::ZipArchive<R>) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for name in zip.file_names() {
        let name = name?;
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".gcode") || lower.ends_with(".bgcode") {
            names.push(name.into_owned());
        }
    }
    Ok(names)
}

pub(crate) fn plate_model<R: Read + Seek>(
    zip: &mut zip::ZipArchive<R>,
    name: &str,
    drain: impl FnMut(&mut Model),
) -> Result<(Model, std::collections::HashMap<String, String>)> {
    let mut palette = Palette::default();
    let mut mixed = false;
    for settings in [
        "Metadata/project_settings.config",
        "Metadata/Slic3r_PE.config",
        "Metadata/slice_info.config",
    ] {
        if zip.index_for_name(settings).is_none() {
            continue;
        }
        let mut data = String::new();
        zip.by_name(settings)?
            .take((4 << 20) + 1)
            .read_to_string(&mut data)?;
        ensure!(data.len() <= 4 << 20, "3MF settings exceed 4 MiB");
        if settings.ends_with("project_settings.config") {
            let json: serde_json::Value = serde_json::from_str(&data)?;
            mixed = json["filament_is_mixed"]
                .as_array()
                .is_some_and(|flags| flags.iter().any(|flag| flag == 1 || flag == "1"));
            if let Some(colors) = json["filament_colour"].as_array() {
                for (i, c) in colors.iter().take(255).enumerate() {
                    Palette::set(&mut palette.filament, i, c.as_str().unwrap_or(""));
                }
            }
        } else if settings.ends_with("slice_info.config") {
            let Some((_, tail)) = name.rsplit_once("plate_") else {
                continue;
            };
            let id = tail.split('.').next().unwrap();
            let doc = roxmltree::Document::parse(&data)?;
            for plate in doc.descendants().filter(|n| n.has_tag_name("plate")) {
                if !plate.descendants().any(|n| {
                    n.has_tag_name("metadata")
                        && n.attribute("key") == Some("index")
                        && n.attribute("value") == Some(id)
                }) {
                    continue;
                }
                for node in plate.descendants().filter(|n| n.has_tag_name("filament")) {
                    if let (Some(tool), Some(color)) = (
                        node.attribute("id")
                            .and_then(|v| v.parse::<u8>().ok())
                            .filter(|n| *n > 0),
                        node.attribute("color"),
                    ) {
                        Palette::set(&mut palette.filament, tool as usize - 1, color);
                    }
                }
            }
        } else {
            for line in data.lines() {
                palette.comment(line.trim_start().trim_start_matches(';'));
            }
        }
    }

    let entry = zip.by_name(name)?;
    ensure!(entry.size() <= LIMIT as u64, "Plate is too large.");
    let mut data = BufReader::new(entry.take(LIMIT as u64 + 1));
    let (mut model, settings) = if data.fill_buf()?.starts_with(b"GCDE") {
        crate::bgcode::parse(&mut data, drain)?
    } else {
        (
            crate::gcode::parse_stream(&mut data, drain)?,
            Default::default(),
        )
    };
    ensure!(data.get_ref().limit() > 0, "Plate is too large.");
    model.palette.merge_project(palette, mixed);
    Ok((model, settings))
}
