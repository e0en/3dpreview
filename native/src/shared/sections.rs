//! Streaming FDMSEC02 records in bed millimetres.
use anyhow::{Result, ensure};
use std::io::{Read, Write};

pub type Ring = [[f32; 6]; 8];
pub const MAGIC: &[u8; 8] = b"FDMSEC02";
pub const END: [u8; 4] = [0, 64, 0, 0];
pub const RUN: u8 = 16;
pub const LAYER: u8 = 32;
const COMMENT: u8 = 128;

pub fn write_comment(out: &mut impl Write, comment: &str) -> Result<()> {
    let len = u16::try_from(comment.len())?;
    out.write_all(&[0, COMMENT])?;
    out.write_all(&len.to_le_bytes())?;
    out.write_all(comment.as_bytes())?;
    Ok(())
}

pub fn write_ring(out: &mut impl Write, tool: u8, flags: u8, ring: &Ring) -> Result<()> {
    let mut record = [0; 196];
    record[..2].copy_from_slice(&[tool, flags]);
    for (dst, value) in record[4..].chunks_exact_mut(4).zip(ring.as_flattened()) {
        dst.copy_from_slice(&value.to_le_bytes());
    }
    out.write_all(&record)?;
    Ok(())
}

pub fn read_header(input: &mut impl Read) -> Result<()> {
    let mut magic = [0; 8];
    input.read_exact(&mut magic)?;
    ensure!(&magic == MAGIC, "invalid section header");
    Ok(())
}

pub fn read_ring(
    input: &mut impl Read,
    first: bool,
    mut comment: impl FnMut(&str),
) -> Result<Option<(u8, u8, Ring)>> {
    loop {
        let mut header = [0; 4];
        input.read_exact(&mut header)?;
        if header == END {
            return Ok(None);
        }
        let [tool, flags, lo, hi] = header;
        if flags == COMMENT && first {
            let mut bytes = vec![0; u16::from_le_bytes([lo, hi]) as usize];
            input.read_exact(&mut bytes)?;
            comment(std::str::from_utf8(&bytes)?);
            continue;
        }
        ensure!(
            flags < 64
                && lo == 0
                && hi == 0
                && (flags & LAYER == 0 || flags & RUN != 0)
                && (!first || flags & LAYER != 0),
            "invalid section flags"
        );
        let mut bytes = [0; 192];
        input.read_exact(&mut bytes)?;
        let mut ring = [[0.; 6]; 8];
        for (value, word) in ring
            .as_flattened_mut()
            .iter_mut()
            .zip(bytes.as_chunks::<4>().0)
        {
            *value = f32::from_le_bytes(*word);
            ensure!(
                value.is_finite() && value.abs() <= 1e9,
                "invalid section vertex"
            );
        }
        return Ok(Some((tool, flags, ring)));
    }
}

#[test]
fn section_round_trip() -> Result<()> {
    let mut bytes = MAGIC.to_vec();
    write_comment(&mut bytes, "color")?;
    let ring = [[1., 2., 3., 0., 0., -1.]; 8];
    write_ring(&mut bytes, 2, RUN | LAYER, &ring)?;
    bytes.extend(END);
    let mut input = &bytes[..];
    read_header(&mut input)?;
    let mut text = String::new();
    assert_eq!(
        read_ring(&mut input, true, |c| text.push_str(c))?,
        Some((2, RUN | LAYER, ring))
    );
    assert_eq!(text, "color");
    assert!(read_ring(&mut input, false, |_| unreachable!())?.is_none());
    assert!(read_ring(&mut &[0, LAYER, 0, 0][..], true, |_| {}).is_err());
    Ok(())
}
