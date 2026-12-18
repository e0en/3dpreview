//! Lossless export of top-down, tightly packed RGBA8 with straight alpha.
use anyhow::{Result, ensure};
use png::{BitDepth, ColorType, Compression, Encoder, PixelDimensions, Unit};
use std::io::Write;

pub fn encode(
    output: impl Write,
    width: u32,
    height: u32,
    rgba: &[u8],
    pixels_per_meter: Option<(u32, u32)>,
) -> Result<()> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4));
    ensure!(
        width > 0 && height > 0 && expected == Some(rgba.len()),
        "Invalid RGBA8 buffer for {width}×{height} PNG"
    );
    let mut writer = writer(output, width, height, pixels_per_meter)?;
    let mut stream = writer.stream_writer_with_size(CHUNK_SIZE)?;
    stream.write_all(rgba)?;
    stream.finish()?;
    writer.finish()?;
    Ok(())
}

const CHUNK_SIZE: usize = 64 * 1024;

fn writer<W: Write>(
    output: W,
    width: u32,
    height: u32,
    pixels_per_meter: Option<(u32, u32)>,
) -> Result<png::Writer<W>> {
    let mut encoder = Encoder::new(output, width, height);
    encoder.set_color(ColorType::Rgba);
    encoder.set_depth(BitDepth::Eight);
    // Keep browser export latency close to canvas.toBlob without a native deflater.
    encoder.set_compression(if cfg!(target_arch = "wasm32") {
        Compression::Fastest
    } else {
        Compression::Balanced
    });
    encoder.set_pixel_dims(pixels_per_meter.map(|(xppu, yppu)| PixelDimensions {
        xppu,
        yppu,
        unit: Unit::Meter,
    }));
    Ok(encoder.write_header()?)
}

pub type Stream<W> = png::StreamWriter<'static, W>;

/// Feed top-down RGBA rows in order, then call finish to check completeness.
pub fn stream<W: Write>(output: W, width: u32, height: u32) -> Result<Stream<W>> {
    Ok(writer(output, width, height, None)?.into_stream_writer_with_size(CHUNK_SIZE)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Cursor};

    #[test]
    fn stream_rejects_missing_rows() -> Result<()> {
        let mut partial = stream(io::sink(), 1, 3)?;
        partial.write_all(&[0; 8])?;
        assert!(partial.finish().is_err());
        Ok(())
    }

    #[test]
    fn preserves_rows_channels_hidden_color_and_density() -> Result<()> {
        let pixels = [
            255, 0, 4, 0, 14, 93, 231, 126, 128, 128, 0, 255, 12, 120, 32, 1, 57, 2, 10, 254, 17,
            14, 101, 255,
        ];
        for density in [None, Some((3780, 3779))] {
            let mut data = Vec::new();
            encode(&mut data, 3, 2, &pixels, density)?;
            let mut reader = png::Decoder::new(Cursor::new(data)).read_info()?;
            assert_eq!(
                reader.info().pixel_dims.map(|p| (p.xppu, p.yppu, p.unit)),
                density.map(|(x, y)| (x, y, Unit::Meter))
            );
            let mut result = [0; 24];
            let info = reader.next_frame(&mut result)?;
            assert_eq!((info.width, info.height), (3, 2));
            assert_eq!(result, pixels);
        }
        Ok(())
    }

    #[test]
    fn bad_dimensions_do_not_start_an_output() {
        for (w, h) in [(0, 1), (1, 0), (2, 1), (u32::MAX, u32::MAX)] {
            let mut bytes = Vec::new();
            assert!(encode(&mut bytes, w, h, &[0; 4], None).is_err());
            assert!(bytes.is_empty());
        }
    }

    #[test]
    fn reports_final_flush_errors() {
        struct FailFlush;
        impl Write for FailFlush {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Err(io::Error::other("flush failed"))
            }
        }
        assert!(encode(FailFlush, 1, 1, &[0; 4], None).is_err());
    }
}
