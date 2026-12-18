use anyhow::Result;
use fdm_preview::{Feature, Model, Renderer, View};

const SAMPLE: &str = "M83
;LAYER_CHANGE
;TYPE:External perimeter
G0 Z0.2
G1 X10 E1
G1 Y10 E1
G1 X0 E1
G1 Y0 E1
;LAYER_CHANGE
T3
;TYPE:Top solid infill
G0 Z0.4
G1 X10 E1
G3 Y10 I0 J5 E1
G1 X0 E1
";

#[test]
fn direct_and_gcode_paths_agree() -> Result<()> {
    let parsed =
        Model::from_gcode(b"M83\nG0 Z0.2\nG1 X10 E1\nG92 X0 E0\nG91\nG1 X5 E1".as_slice())?;
    let mut direct = Model::default();
    for (a, b) in [(0., 10.), (10., 15.)] {
        direct.push_path(
            &[[a, 0., 0.2], [b, 0., 0.2]],
            0.45,
            0.2,
            0,
            Feature::Other,
            0,
        )?;
    }
    assert_eq!(direct.layers(), [14]);
    assert_eq!(direct.segments(), parsed.segments());
    Ok(())
}

#[test]
fn skip_wipes_and_nonprinting_tools() -> Result<()> {
    let data=b"G90\nM82\nG0 Z0.2\nT-1\nG1 X2 E1\nT5\n;WIPE_START\nG1 X3 E2\n;WIPE_END\n;TYPE:Support\nG1 X4 E3\nG1 X5 E2\nM621 S2A\nG0 Z0.4\nG1 X6 E3";
    let m = Model::from_gcode(&data[..])?;
    assert_eq!(m.tools(), [5, 2]);
    assert_eq!(m.layers(), [7, 14]);
    assert_eq!(m.segments()[0][8], 32.);
    assert_eq!(m.segments()[7][8], 33.);
    Ok(())
}

#[test]
fn reject_empty_invalid_and_oversized_input() {
    for input in ["G0 X2", "G2 X2 E1", "G1 X1000000001 E1"] {
        assert!(Model::from_gcode(input.as_bytes()).is_err());
    }
    assert!(Model::from_gcode(&vec![b' '; 1048577][..]).is_err());
    let mut model = Model::default();
    let points = [[0., 0., 0.2], [1., 0., 0.2]];
    assert!(
        model
            .push_path(&points, 0.4, 0.2, 1, Feature::Wall, 1)
            .is_err()
    );
    assert!(
        model
            .push_path(&points, f64::NAN, 0.2, 1, Feature::Wall, 0)
            .is_err()
    );
    assert!(model.segments().is_empty());
}

#[test]
fn seam_and_arc_preserve_layer_and_tool_boundaries() -> Result<()> {
    let m = Model::from_gcode(SAMPLE.as_bytes())?;
    assert_eq!(m.layers().len(), 2);
    assert_eq!(m.tools(), [0, 3]);
    let (wall, skin) = m.segments().split_at(m.layers()[0]);
    assert_eq!(wall[0][9], wall.last().unwrap()[10]);
    assert!(wall[0][2] > 0.2);
    assert!(skin.iter().all(|s| s[8] == 1.));
    assert!(skin.iter().any(|s| s[0] > 14.8));
    Ok(())
}

#[test]
#[ignore = "requires Node.js 24 and npm ci in the web checkout"]
fn web_segment_parity() -> Result<()> {
    let model = Model::from_gcode(SAMPLE.as_bytes())?;
    let output=std::process::Command::new("node")
        .args(["--input-type=module","-e",r#"
        import {parse} from '../src/path.ts';
        const m=parse(new TextEncoder().encode(process.argv[1]));
        for(const c of m.chunks) process.stdout.write(Buffer.from(c.buffer,c.byteOffset,c.byteLength));
        "#,SAMPLE]).output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let native: &[f32] = bytemuck::cast_slice(model.segments());
    assert_eq!(output.stdout.len(), native.len() * 4);
    for (i, (a, b)) in native
        .iter()
        .zip(output.stdout.as_chunks::<4>().0.iter())
        .enumerate()
    {
        let b = f32::from_ne_bytes(*b);
        assert!((a - b).abs() < 1e-5, "field {i}: {a} vs {b}");
    }
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn render_two_layer_ranges_with_padded_rows() -> Result<()> {
    let model = Model::from_gcode(SAMPLE.as_bytes())?;
    let gpu = pollster::block_on(Renderer::new())?;
    let mut view = View {
        width: 257,
        height: 192,
        layers: Some(1),
        ..View::default()
    };
    let first = gpu.render(&model, &view)?;
    assert_eq!(first.len(), 257 * 192 * 4);
    assert_eq!(&first[..4], &[0, 0, 0, 0]);
    assert!(
        first
            .as_chunks::<4>()
            .0
            .iter()
            .any(|c| c[3] == 255 && c[0] > c[2])
    );
    view.layers = None;
    let second = gpu.render(&model, &view)?;
    assert!(
        second
            .as_chunks::<4>()
            .0
            .iter()
            .any(|c| c[3] == 255 && c[2] > c[0])
    );
    let support = Model::from_gcode(b";TYPE:Support\nG1 X10 E1".as_slice())?;
    view.hidden = vec![Feature::Support];
    assert!(gpu.render(&support, &view)?.iter().all(|&n| n == 0));
    view.layers = Some(3);
    assert!(gpu.render(&model, &view).is_err());
    Ok(())
}

#[test]
fn binary_import_maps_physical_colors_and_checks_crc() -> Result<()> {
    let mut bytes = std::fs::read("../public/benchy-indx-8t.bgcode")?;
    let m = Model::from_bytes(&bytes, None)?;
    assert_eq!(m.layers().len(), 240);
    assert_eq!(m.segments().len(), 190257);
    assert_eq!(m.tools(), [0, 6, 2, 1, 4, 7, 3, 5]);
    assert_eq!(m.colors()[6].as_deref(), Some("#0086DB"));
    *bytes.last_mut().unwrap() ^= 1;
    assert!(Model::from_bytes(&bytes, None).is_err());
    assert!(Model::from_bytes(&bytes[..16], None).is_err());
    Ok(())
}

#[test]
fn sliced_3mf_uses_selected_plate_and_color() -> Result<()> {
    use std::io::{Cursor, Write};
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in [
        (
            "Metadata/project_settings.config",
            r##"{"filament_colour":["#123456"]}"##,
        ),
        (
            "Metadata/slice_info.config",
            r##"<config><plate><metadata key="index" value="2"/><filament id="1" color="#ABCDEF"/></plate></config>"##,
        ),
        ("Metadata/plate_1.gcode", "G1 X5 E1"),
        ("Metadata/plate_2.gcode", SAMPLE),
    ] {
        zip.start_file(name, zip::write::SimpleFileOptions::default())?;
        zip.write_all(data.as_bytes())?;
    }
    let bytes = zip.finish()?.into_inner();
    assert!(Model::from_bytes(&bytes, None).is_err());
    assert!(Model::from_bytes(&bytes, Some("Metadata/plate_3.gcode")).is_err());
    let first = Model::from_bytes(&bytes, Some("Metadata/plate_1.gcode"))?;
    assert_eq!(first.colors()[0].as_deref(), Some("#123456"));
    let second = Model::from_bytes(&bytes, Some("Metadata/plate_2.gcode"))?;
    assert_eq!(second.colors()[0].as_deref(), Some("#ABCDEF"));
    assert_eq!(second.layers().len(), 2);
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn alternating_layers_change_transmitted_color() -> Result<()> {
    let mut m = Model::default();
    for i in 0..4 {
        let z = (i + 1) as f64 * 0.2;
        m.push_path(
            &[[0., 0., z], [4., 0., z]],
            0.8,
            0.2,
            (i % 2) as u8,
            Feature::Other,
            i,
        )?;
    }
    let gpu = pollster::block_on(Renderer::new())?;
    let mut v: View = serde_json::from_str(
        r#"{"width":131,"height":111,"elevation":90,"blend":true,"materials":[{"preset":"mix","color":[0,255,255]},{"preset":"mix","color":[255,0,255]}]}"#,
    )?;
    let top = 4 * (55 * 131 + 65);
    let mixed = gpu.render(&m, &v)?;
    assert_eq!(mixed[top + 3], 255);
    v.materials[0].color = Some([255, 255, 0]);
    let yellow = gpu.render(&m, &v)?;
    assert_ne!(mixed[top..top + 3], yellow[top..top + 3]);
    v.materials[1].transmission = Some(1.1);
    assert!(gpu.render(&m, &v).is_err());
    Ok(())
}
