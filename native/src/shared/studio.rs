use anyhow::{Result, ensure};

// Undo the split-byte RGBA16F deltas produced by studio.mjs.
pub fn unpack_lighting(bytes: &[u8]) -> Result<Vec<u8>> {
    ensure!(bytes.len().is_multiple_of(8), "truncated studio lighting");
    let (low, high) = bytes.split_at(bytes.len() / 2);
    let mut channels = [0u16; 4];
    let mut data = Vec::with_capacity(bytes.len());
    for (i, (&lo, &hi)) in low.iter().zip(high).enumerate() {
        let channel = &mut channels[i % 4];
        *channel = channel.wrapping_add(u16::from_le_bytes([lo, hi]));
        data.extend_from_slice(&channel.to_le_bytes());
    }
    Ok(data)
}

#[test]
fn decode_channels_with_wrapping_deltas() {
    assert!(unpack_lighting(&[0; 7]).is_err());
    assert_eq!(
        unpack_lighting(&[255, 2, 3, 4, 1, 4, 5, 6, 255, 0, 0, 0, 0, 0, 0, 0]).unwrap(),
        [255, 255, 2, 0, 3, 0, 4, 0, 0, 0, 6, 0, 8, 0, 10, 0]
    );
}
