// Compare physical tools in first-deposition order and printed layer counts.
// Mesh tessellation and travel storage differ between the two consumers.
use anyhow::Result;

pub fn check(parse: impl Fn(&[u8]) -> Result<(Vec<u8>, usize)>) -> Result<()> {
    for (input, tools, layers) in [
        ("M83\nG0 Z0.2\nG1 X8 E1\nG1 X16 E1", &[0][..], 1),
        ("M83\nG0 Z0.2\nG2 X8 R5 E1\nG3 X16 I4 J0 E1", &[0], 1),
        (
            "M82\nT3\nG0 Z0.2\nG1 X1 E1\nG92 X0 E0\nG91\nT7\nG1 X1 E1",
            &[3, 7],
            1,
        ),
        (
            "M83\n;LAYER_CHANGE\nN1 G0Z0.2*19\nM621 S3A\nG1X1E.5\n;VFLUSH_START\nT4\nG1X2E1\n;VFLUSH_END\n;LAYER_CHANGE\nG0 Z0.4\nT2\nG1X3E1",
            &[3, 2],
            2,
        ),
    ] {
        let actual = parse(input.as_bytes())?;
        assert_eq!(actual.0, tools, "{input}");
        assert_eq!(actual.1, layers, "{input}");
    }
    for input in ["G0 X2", "G2 X2 E1", "G1 X1000000001 E1"] {
        assert!(parse(input.as_bytes()).is_err(), "{input}");
    }
    Ok(())
}

// Known differences to resolve when the command parsers are unified.
pub const PADDED: &[u8] = b"M83\nG0 Z0.2\nG01 X8 E1\nG01 X16 E1";
pub const UNSUPPORTED: [&[u8]; 4] = [
    b"G20\nG1 X1 E1",
    b"G18\nG1 X1 E1",
    b"G19\nG1 X1 E1",
    b"G2 X8 R1 E1",
];

// Same physical path with an origin reset, relative motion and mixed E modes.
pub const ABSOLUTE: &[u8] = b"M82\nG0 Z0.2\nG1 X10 E1\nG92 E1\nG1 X15 E2\nG1 X20 E3";
pub const MIXED: &[u8] = b"M82\nG0 Z0.2\nG1 X10 E1\nG92 X0 E0\nG91\nG1 X5 E1\nG90\nM83\nG1 X10 E1";
