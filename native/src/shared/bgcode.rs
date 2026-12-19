// BGCode v1 wire layout and codec behavior follow the web importer's
// @chestnutlabs/gcode-bgcode package. See native/THIRD_PARTY.txt.

use anyhow::{Context, Result, bail, ensure};
use std::io::{BufRead, Cursor, Read};

const LIMIT: usize = 1 << 30;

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

type Settings = std::collections::BTreeMap<String, String>;

/// Read the concatenated G-code stream to EOF before taking its metadata.
/// A command can span blocks, and metadata can follow the last command.
pub struct Decoder<R> {
    input: R,
    checksum: u16,
    meta_left: usize,
    total: usize,
    settings: Settings,
    output: Cursor<Vec<u8>>,
}
impl<R: BufRead> Read for Decoder<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.output.position() as usize == self.output.get_ref().len() {
            if self.input.fill_buf()?.is_empty() {
                return Ok(0);
            }
            self.output.set_position(0);
            self.output.get_mut().clear();
            self.block().map_err(std::io::Error::other)?;
        }
        self.output.read(buf)
    }
}

impl<R: BufRead> Decoder<R> {
    pub fn new(mut input: R) -> Result<Self> {
        let mut header = [0; 10];
        input.read_exact(&mut header)?;
        ensure!(&header[..4] == b"GCDE", "Invalid BGCode header.");
        let mut data = &header[4..];
        ensure!(size(&mut data)? == 1, "unknown BGCode version");
        let checksum = word(&mut data)?;
        ensure!(checksum <= 1, "unknown BGCode checksum");
        Ok(Self {
            input,
            checksum,
            meta_left: 32 << 20,
            total: 0,
            settings: Settings::new(),
            output: Cursor::new(Vec::new()),
        })
    }

    pub fn into_settings(self) -> Settings {
        self.settings
    }

    fn block(&mut self) -> Result<()> {
        let mut header = [0; 18];
        self.input.read_exact(&mut header[..8])?;
        let mut data = &header[..8];
        let kind = word(&mut data)?;
        ensure!(kind <= 5, "unknown BGCode block");
        let codec = word(&mut data)?;
        let length = size(&mut data)? as usize;
        let end = 10 + if codec == 0 { 0 } else { 4 } + if kind == 5 { 4 } else { 0 };
        self.input.read_exact(&mut header[8..end])?;
        let mut data = &header[8..end];
        let packed = if codec == 0 {
            length
        } else {
            size(&mut data)? as usize
        };
        let encoding = word(&mut data)?;
        ensure!(packed <= LIMIT, "oversized BGCode block");
        let mut payload = Vec::new();
        self.input
            .by_ref()
            .take(packed as u64)
            .read_to_end(&mut payload)?;
        ensure!(payload.len() == packed, "truncated BGCode block");
        if self.checksum == 1 {
            let mut crc = crc32fast::Hasher::new();
            crc.update(&header[..end]);
            crc.update(&payload);
            let mut expected = [0; 4];
            self.input.read_exact(&mut expected)?;
            ensure!(
                crc.finalize() == u32::from_le_bytes(expected),
                "BGCode checksum mismatch"
            );
        }
        if kind == 5 {
            return Ok(());
        }
        let payload = payload.as_slice();
        let output = self.output.get_mut();
        if kind == 1 {
            ensure!(
                length <= LIMIT - self.total,
                "Decoded G-code exceeds 1 GiB."
            );
        } else {
            ensure!(length <= self.meta_left, "oversized BGCode metadata");
            self.meta_left -= length;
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
                1 | 2 => meatpack(block, output, LIMIT - self.total)?,
                _ => bail!("unknown G-code encoding"),
            }
            self.total += output.len();
        } else {
            ensure!(encoding == 0, "unknown BGCode settings encoding");
            for line in String::from_utf8_lossy(block).lines() {
                if let Some((key, value)) = line.split_once('=')
                    && matches!(
                        key.trim(),
                        "filament_type"
                            | "filament_colour"
                            | "extruder_colour"
                            | "filament_color"
                            | "extruder_color"
                            | "filament_settings_id"
                            | "print_settings_id"
                            | "printer_settings_id"
                    )
                {
                    self.settings.insert(key.trim().into(), value.trim().into());
                }
            }
        }
        Ok(())
    }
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

fn meatpack(mut data: &[u8], out: &mut Vec<u8>, limit: usize) -> Result<()> {
    let mut enabled = false;
    let mut table = *b"0123456789. \nGX";
    while let Some((&b, rest)) = data.split_first() {
        data = rest;
        // A single 0xff packs two literal escapes. Only a doubled 0xff starts a command.
        if b == 255 && data.first() == Some(&255) {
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
        ensure!(out.len() <= limit, "Decoded G-code exceeds 1 GiB.");
    }
    Ok(())
}

#[cfg(any(test, feature = "test-fixtures"))]
pub fn sample() -> Vec<u8> {
    let mut input = b"GCDE\x01\0\0\0\x01\0".to_vec();
    for (kind, data) in [
        (1u16, &b";filament_colour=#ABCDEF\nG1 X"[..]),
        (1, b"3 E1\n"),
        (2, b"filament_type=PLA\nfilament_colour=#112233"),
    ] {
        let start = input.len();
        input.extend(kind.to_le_bytes());
        input.extend(0u16.to_le_bytes());
        input.extend((data.len() as u32).to_le_bytes());
        input.extend(0u16.to_le_bytes());
        input.extend(data);
        input.extend(crc32fast::hash(&input[start..]).to_le_bytes());
    }
    input
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn meatpack_decodes_two_literals_between_packed_digits() -> Result<()> {
        let mut out = Vec::new();
        meatpack(
            b"\xff\xff\xfb\x7fM\xf3 \x0fP\xff R\x01\x39\xcc",
            &mut out,
            LIMIT,
        )?;
        assert_eq!(out, b"M73 P0 R1093\n");
        Ok(())
    }

    #[test]
    fn meatpack_rejects_incomplete_literal_pairs_and_commands() {
        for tail in [&b"\xff"[..], b"\xff ", b"\xff\xff", b"\xff\xff\x00"] {
            let input = [&b"\xff\xff\xfb"[..], tail].concat();
            assert!(meatpack(&input, &mut Vec::new(), LIMIT).is_err());
        }
    }

    #[test]
    fn block_boundaries_preserve_lines_and_validate_checksums() -> Result<()> {
        let mut input = super::sample();
        let mut reader = Decoder::new(&input[..])?;
        let mut text = Vec::new();
        reader.read_to_end(&mut text)?;
        assert_eq!(text, b";filament_colour=#ABCDEF\nG1 X3 E1\n");
        assert_eq!(reader.into_settings()["filament_type"], "PLA");
        input[20] ^= 1;
        assert!(
            Decoder::new(&input[..])?
                .read_to_end(&mut Vec::new())
                .unwrap_err()
                .to_string()
                .contains("checksum")
        );
        Ok(())
    }
}
