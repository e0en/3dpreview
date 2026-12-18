// BGCode v1 wire layout and codec behavior follow the web importer's
// @chestnutlabs/gcode-bgcode package. See THIRD_PARTY.txt.
use crate::{Model, Palette};
use anyhow::{Context, Result, bail, ensure};
use std::io::{Cursor, Read};

const LIMIT: usize = 1 << 30;

impl Model {
    /// Load text G-code, BGCode, or a sliced 3MF. For multi-plate files
    /// pass the exact entry name, for example Metadata/plate_1.gcode.
    pub fn from_bytes(bytes: &[u8], plate: Option<&str>) -> Result<Self> {
        if bytes.starts_with(b"PK\x03\x04") {
            ensure!(bytes.len() <= 200 << 20, "3MF exceeds 200 MiB");
            let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
            let names: Vec<_> = zip
                .file_names()
                .filter(|name| {
                    let s = name.to_ascii_lowercase();
                    s.ends_with(".gcode") || s.ends_with(".bgcode")
                })
                .map(str::to_owned)
                .collect();
            let name = match (plate, names.as_slice()) {
                (None, []) => return Self::slice_file(bytes, "3mf", Default::default()),
                (Some(_), []) => bail!("3MF contains no sliced plates"),
                (None, [name]) => name,
                (Some(name), _) if names.iter().any(|s| s == name) => name,
                _ => bail!("select a plate with --plate from {:?}", names),
            };
            let mut palette = Palette::default();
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
                        palette.comment(line.trim_start_matches(';'));
                    }
                }
            }
            let mut data = Vec::new();
            zip.by_name(name)?
                .take(LIMIT as u64 + 1)
                .read_to_end(&mut data)?;
            return load(&data, palette);
        }
        ensure!(plate.is_none(), "plate selection requires a 3MF");
        load(bytes, Palette::default())
    }
}

fn load(bytes: &[u8], mut palette: Palette) -> Result<Model> {
    ensure!(bytes.len() <= LIMIT, "file exceeds 1 GiB");
    let decoded;
    let text = if bytes.starts_with(b"GCDE") {
        decoded = bgcode(bytes, &mut palette)?;
        &decoded[..]
    } else {
        bytes
    };
    crate::gcode::parse(text, palette)
}

fn word(data: &mut &[u8]) -> Result<u16> {
    Ok(u16::from_le_bytes(
        data.split_off(..2)
            .context("truncated BGCode")?
            .try_into()?,
    ))
}
fn size(data: &mut &[u8]) -> Result<u32> {
    Ok(u32::from_le_bytes(
        data.split_off(..4)
            .context("truncated BGCode")?
            .try_into()?,
    ))
}

fn bgcode(bytes: &[u8], palette: &mut Palette) -> Result<Vec<u8>> {
    let mut data = &bytes[4..];
    ensure!(size(&mut data)? == 1, "unknown BGCode version");
    let checksum = word(&mut data)?;
    ensure!(checksum <= 1, "unknown BGCode checksum");
    let mut output = Vec::new();
    let mut meta_left = 32 << 20;
    while !data.is_empty() {
        let start = data;
        let kind = word(&mut data)?;
        ensure!(kind <= 5, "unknown BGCode block");
        let codec = word(&mut data)?;
        let length = size(&mut data)? as usize;
        let packed = if codec == 0 {
            length
        } else {
            size(&mut data)? as usize
        };
        let encoding = word(&mut data)?;
        if kind == 5 {
            size(&mut data)?;
        }
        let payload = data.split_off(..packed).context("truncated BGCode block")?;
        if checksum == 1 {
            let crc = crc32fast::hash(&start[..start.len() - data.len()]);
            ensure!(crc == size(&mut data)?, "BGCode checksum mismatch");
        }
        if kind == 5 {
            continue;
        }
        if kind == 1 {
            ensure!(
                length <= LIMIT - output.len(),
                "decoded G-code exceeds 1 GiB"
            );
        } else {
            ensure!(length <= meta_left, "oversized BGCode metadata");
            meta_left -= length;
        }
        let mut decoded = Vec::new();
        let block = match codec {
            0 => payload,
            1 => {
                flate2::read::ZlibDecoder::new(payload)
                    .take(length as u64 + 1)
                    .read_to_end(&mut decoded)?;
                &decoded
            }
            2 | 3 => {
                heatshrink(payload, 9 + codec as usize, length, &mut decoded)?;
                &decoded
            }
            _ => bail!("unknown BGCode compression"),
        };
        ensure!(block.len() == length, "invalid BGCode block size");
        if kind == 1 {
            match encoding {
                0 => output.extend_from_slice(block),
                1 | 2 => meatpack(block, &mut output)?,
                _ => bail!("unknown G-code encoding"),
            }
        } else {
            ensure!(encoding == 0, "unknown BGCode settings encoding");
            for line in String::from_utf8_lossy(block).lines() {
                palette.comment(line);
            }
        }
    }
    Ok(output)
}

fn heatshrink(data: &[u8], window: usize, len: usize, out: &mut Vec<u8>) -> Result<()> {
    let mut cursor = 0;
    let mut bits = |n: usize| -> Result<usize> {
        let mut v = 0;
        for _ in 0..n {
            let byte = data.get(cursor / 8).context("truncated heatshrink token")?;
            v = v * 2 + ((byte >> (7 - cursor % 8)) & 1) as usize;
            cursor += 1;
        }
        Ok(v)
    };
    while out.len() < len {
        if bits(1)? == 1 {
            out.push(bits(8)? as u8);
        } else {
            let back = bits(window)? + 1;
            let count = bits(4)? + 1;
            for _ in 0..count {
                let c = if back > out.len() {
                    0
                } else {
                    out[out.len() - back]
                };
                out.push(c);
            }
        }
    }
    ensure!(data.len() * 8 - cursor < 8, "excess heatshrink data");
    Ok(())
}

fn meatpack(mut data: &[u8], out: &mut Vec<u8>) -> Result<()> {
    let mut enabled = false;
    let mut table = *b"0123456789. \nGX";
    while let Some((&b, rest)) = data.split_first() {
        data = rest;
        if b == 255 {
            ensure!(data.first() == Some(&255), "bad MeatPack escape");
            match data.get(1) {
                Some(251 | 248) => enabled = true,
                Some(250) => enabled = false,
                Some(249) => {
                    enabled = false;
                    table[11] = b' ';
                }
                Some(n @ (246 | 247)) => {
                    enabled = true;
                    table[11] = if *n == 247 { b'E' } else { b' ' };
                }
                _ => bail!("bad MeatPack command"),
            }
            data = &data[2..];
        } else if enabled {
            for code in [b & 15, b >> 4] {
                if code == 15 {
                    let (literal, rest) = data.split_first().context("missing MeatPack literal")?;
                    out.push(*literal);
                    data = rest;
                } else {
                    out.push(table[code as usize]);
                }
                if b == 0xcc {
                    break;
                }
            }
        } else {
            out.push(b);
        }
        ensure!(out.len() <= LIMIT, "decoded G-code exceeds 1 GiB");
    }
    Ok(())
}
