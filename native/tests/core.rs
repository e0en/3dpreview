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
        import {parse} from './tests/bridge.mjs';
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
            "Metadata/Slic3r_PE.config",
            "  ; filament_colour = ;#C0FFEE\nextruder_colour = #000000",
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
    assert_eq!(first.colors()[1].as_deref(), Some("#C0FFEE"));
    let second = Model::from_bytes(&bytes, Some("Metadata/plate_2.gcode"))?;
    assert_eq!(second.colors()[0].as_deref(), Some("#ABCDEF"));
    assert_eq!(second.layers().len(), 2);
    Ok(())
}

#[test]
fn sliced_3mf_only_prioritizes_project_colors_for_mixed_filaments() -> Result<()> {
    use std::io::{Cursor, Write};
    for (mixed, expected) in [("0", "#AbCdEf"), ("1", "#123456")] {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("Metadata/project_settings.config", options)?;
        write!(
            zip,
            r##"{{"filament_colour":["#123456"],"filament_is_mixed":["{mixed}"]}}"##
        )?;
        zip.start_file("Metadata/plate_1.gcode", options)?;
        zip.write_all(
            b"; filament_color: \"#AbCdEfFF\";#8899AA\n; extruder_colour = #111111\nG1 X5 E1",
        )?;
        let model = Model::from_bytes(&zip.finish()?.into_inner(), None)?;
        assert_eq!(
            model.colors(),
            [Some(expected.into()), Some("#8899AA".into())]
        );
    }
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

use fdm_preview::slice::{Pattern, SliceSettings, Triangle};
const CUBE: &[u8] = include_bytes!("../../test/cube.stl");

#[test]
fn slice_all_patterns_with_solid_skins() -> Result<()> {
    use Pattern::*;
    let cube = |pattern, density| {
        Model::slice_file(
            CUBE,
            "cube.STL",
            SliceSettings {
                infill_pattern: pattern,
                infill_density: density,
                ..Default::default()
            },
        )
    };
    let hollow = cube(Grid, 0)?;
    let middle = |m: &Model| m.layers()[5] - m.layers()[4];
    for pattern in [
        Rectilinear,
        Aligned,
        Grid,
        Triangles,
        Stars,
        Cubic,
        Concentric,
        Gyroid,
    ] {
        let m = cube(pattern, 15)?;
        assert_eq!(m.layers().len(), 100);
        assert_eq!(m.layers()[0], hollow.layers()[0]);
        assert!(middle(&m) > middle(&hollow), "{pattern:?}");
        assert!(m.segments().iter().flatten().all(|v| v.is_finite()));
        assert_eq!(m.segments()[m.layers()[99] - 3][6], 0.42);
    }
    Ok(())
}

#[test]
fn spiral_keeps_one_run_and_handles_partial_last_layer() -> Result<()> {
    let settings = SliceSettings {
        layer_height: 0.3,
        spiral_vase: true,
        ..Default::default()
    };
    let m = Model::slice_file(CUBE, "stl", settings)?;
    assert_eq!(m.layers().len(), 67);
    let path = &m.segments()[m.layers()[2]..];
    assert_eq!(path[0][2], 0.9);
    assert_eq!(path.last().unwrap()[5], 20.);
    assert_eq!(path.last().unwrap()[7], 0.2);
    for pair in path.windows(2) {
        assert_eq!(pair[0][3..6], pair[1][..3]);
        assert_eq!(pair[0][12], pair[1][12]);
        assert_eq!(pair[0][10], pair[1][9]);
        assert!(pair[0][2] < pair[0][5] && pair[1][11] > pair[0][11]);
    }
    Ok(())
}

fn sides(half: f64) -> Vec<Triangle> {
    let mut triangles = vec![];
    let square = [[-half, -half], [half, -half], [half, half], [-half, half]];
    for i in 0..4 {
        let [a, b] = square[i];
        let [x, y] = square[(i + 1) % 4];
        triangles.extend([
            [[a, b, 0.], [x, y, 0.], [x, y, 2.]],
            [[a, b, 0.], [x, y, 2.], [a, b, 2.]],
        ]);
    }
    triangles
}

#[test]
fn hole_stays_empty_even_on_solid_layers() -> Result<()> {
    let mut mesh = sides(10.);
    mesh.extend(sides(4.));
    let m = Model::slice_mesh(
        &mesh,
        SliceSettings {
            infill_density: 100,
            ..Default::default()
        },
    )?;
    assert_eq!(m.layers().len(), 10);
    for s in m.segments() {
        let x = (s[0] + s[3]) / 2.;
        let y = (s[1] + s[4]) / 2.;
        assert!(x.abs().max(y.abs()) > 3.9);
    }
    assert!(
        Model::slice_mesh(
            &mesh,
            SliceSettings {
                spiral_vase: true,
                ..Default::default()
            }
        )
        .is_err()
    );
    mesh.pop();
    assert!(Model::slice_mesh(&mesh, Default::default()).is_err());
    Ok(())
}

#[test]
fn obj_and_ascii_stl_handle_the_same_square() -> Result<()> {
    let obj=b"v -10 -10 0\nv 10 -10 0\nv 10 10 0\nv -10 10 0\nv -10 -10 2\nv 10 -10 2\nv 10 10 2\nv -10 10 2\nf 1 2 6 5\nf 2 3 7 6\nf 3 4 8 7\nf -5 -8 -4 -1\nf 1 4 3 2\nf 5 6 7 8";
    let mut stl = "solid square\n".to_string();
    for [x, y, z] in sides(10.).into_iter().flatten() {
        stl.push_str(&format!("vertex {x} {y} {z}\n"));
    }
    let colored = std::str::from_utf8(obj)?
        .replace("f 1 2", "usemtl red\nf 1 2")
        .replace("f 2 3", "usemtl green\nf 2 3");
    let painted = Model::slice_obj(
        colored.as_bytes(),
        b"newmtl red\nKd 1 0 0\nnewmtl green\nKd 0 1 0",
        Default::default(),
    )?;
    assert_eq!(painted.tools().len(), 2);
    assert_eq!(
        painted.colors(),
        [Some("#FF0000".into()), Some("#00FF00".into())]
    );
    let a = Model::slice_file(obj, "model.obj", Default::default())?;
    let b = Model::slice_file(stl.as_bytes(), "model.stl", Default::default())?;
    assert_eq!(a.layers(), b.layers());
    assert_eq!(a.segments(), b.segments());
    for data in [b"f 1 2 3".as_slice(), b"v NaN 1 0"] {
        assert!(Model::slice_file(data, "obj", Default::default()).is_err());
    }
    assert!(
        Model::slice_file(
            CUBE,
            "stl",
            SliceSettings {
                layer_height: 0.,
                ..Default::default()
            }
        )
        .is_err()
    );
    Ok(())
}

fn project(paint: &str, extra: &[(&str, &str)]) -> Result<Model> {
    use std::io::{Cursor, Write};
    let mut vertices = String::new();
    let mut triangles = String::new();
    for (i, t) in sides(5.).into_iter().enumerate() {
        for [x, y, z] in t {
            vertices.push_str(&format!(r#"<vertex x="{x}" y="{y}" z="{z}"/>"#));
        }
        triangles.push_str(&format!(
            r#"<triangle v1="{}" v2="{}" v3="{}" {}/>"#,
            3 * i,
            3 * i + 1,
            3 * i + 2,
            if i < 2 { paint } else { "" }
        ));
    }
    let model = format!(
        r#"<model><resources>
        <object id="1"><mesh><vertices>{vertices}</vertices><triangles>{triangles}</triangles></mesh></object>
        <object id="2"><components><component objectid="1"/></components></object>
        </resources><build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></build></model>"#
    );
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in [
        ("3D/3dmodel.model", model.as_str()),
        (
            "Metadata/Slic3r_PE_model.config",
            r#"<config><object id="2"><metadata key="extruder" value="4"/></object></config>"#,
        ),
        (
            "Metadata/Slic3r_PE.config",
            "; filament_colour = #112233;#888888;#000000;#CC2233",
        ),
    ] {
        zip.start_file(name, zip::write::SimpleFileOptions::default())?;
        zip.write_all(data.as_bytes())?;
    }
    for &(name, data) in extra {
        zip.start_file(name, zip::write::SimpleFileOptions::default())?;
        zip.write_all(data.as_bytes())?;
    }
    Model::from_bytes(&zip.finish()?.into_inner(), None)
}

#[test]
fn painted_instances_keep_their_base_tools() -> Result<()> {
    let model = project(r#"paint_color="8""#, &[])?;
    assert_eq!(model.layers().len(), 10);
    assert_eq!(model.tools().len(), 3);
    let slot = model.tools().iter().position(|&id| id == 1).unwrap();
    let painted: Vec<_> = model
        .segments()
        .iter()
        .filter(|s| s[8] as usize % 32 == slot)
        .collect();
    assert!(painted.iter().all(|s| s[1] < -3.));
    assert!(painted.iter().any(|s| s[0] < 6.));
    assert!(painted.iter().any(|s| s[0] > 14.));
    assert!(project(r#"paint_color="1""#, &[]).is_err());
    Ok(())
}

#[test]
fn slice_3mf_transformed_instances_with_tool_assignments() -> Result<()> {
    let model = project("", &[])?;
    assert_eq!(model.layers().len(), 10);
    assert_eq!(model.tools(), [0, 3]);
    assert_eq!(model.colors()[3].as_deref(), Some("#CC2233"));
    assert!(
        model
            .segments()
            .iter()
            .filter(|s| s[8] == 1.)
            .all(|s| s[0] > 14.)
    );
    Ok(())
}

const SPECTRUM: &str = r##"{"physical_extruders":[{"id":1,"color":"#336699"},{"id":2,"color":"#FFFF00"}],"virtual_extruders":[{"id":4,"components":[{"extruder":1,"ratio":0.3},{"extruder":2,"ratio":0.7}]}]}"##;
const STACK: &str = r##"{"enable_mixed_color_sublayer":"1","filament_colour":["#336699","#FFFF00","#FFFFFF","#222222"],"filament_is_mixed":["0","0","0","1"],"filament_mixed_components":["","","","2,1"],"filament_mixed_sublayer_ratios":["","","","0.7,0.3"]}"##;
const BAMBU: &str = "Metadata/project_settings.config";
const PRUSA: &str = "Metadata/Prusa_Slicer_full_spectrum.json";

#[test]
fn virtual_tools_follow_physical_layer_ratios() -> Result<()> {
    let spectrum = project("", &[(PRUSA, SPECTRUM)])?;
    assert_eq!(spectrum.colors()[0].as_deref(), Some("#336699"));
    let mut start = 0;
    let mut yellow = 0;
    for &end in spectrum.layers() {
        let mut tools = spectrum.segments()[start..end]
            .iter()
            .filter(|s| s[0] > 14.)
            .map(|s| spectrum.tools()[s[8] as usize % 32]);
        let first = tools.next().unwrap();
        assert!(tools.all(|id| id == first));
        yellow += usize::from(first == 1);
        start = end;
    }
    assert_eq!(yellow, 7);
    let stack = project("", &[(BAMBU, STACK)])?;
    assert_eq!(stack.layers().len(), 10);
    assert_eq!(stack.tools(), [0, 1, 2]);
    for id in [0, 1] {
        let s = stack
            .segments()
            .iter()
            .find(|s| s[8] == (4 * 512 + id) as f32 && s[2] == s[5] && s[7] == s[14])
            .unwrap();
        let (z, h) = if id == 1 { (0.14, 0.14) } else { (0.2, 0.06) };
        assert!((s[2] - z).abs() < 1e-5 && (s[7] - h).abs() < 1e-5, "{s:?}");
    }
    assert!(project("", &[(BAMBU, &STACK.replace("0.7", "0.8"))]).is_err());
    assert!(project("", &[(PRUSA, &SPECTRUM.replace("0.3", "0.8"))]).is_err());
    Ok(())
}

#[test]
#[ignore = "requires a wgpu adapter"]
fn virtual_filaments_render_distinct_colors() -> Result<()> {
    let renderer = pollster::block_on(Renderer::new())?;
    let view = View {
        width: 256,
        height: 128,
        ..Default::default()
    };
    let a = renderer.render(&project("", &[(BAMBU, STACK)])?, &view)?;
    let b = renderer.render(
        &project("", &[(BAMBU, &STACK.replace("0.7,0.3", "0.3,0.7"))])?,
        &view,
    )?;
    assert!(a.iter().zip(b).filter(|(x, y)| x.abs_diff(*y) > 5).count() > 100);
    Ok(())
}

#[test]
fn project_volumes_and_object_texture() -> Result<()> {
    let config = "Metadata/model_settings.config";
    let reference = project("", &[])?;
    let textured = project(
        "",
        &[(
            config,
            r#"<config><object id="2"><metadata type="object" key="fuzzy_skin" value="external"/></object></config>"#,
        )],
    )?;
    assert_eq!(reference.layers()[0], textured.layers()[0]);
    assert!(textured.segments().len() > reference.segments().len());
    let range = r#"<config><object id="1"><volume firstid="0" lastid="7"><metadata key="extruder" value="2"/></volume></object></config>"#;
    let combined = project("", &[(config, range)])?;
    assert_eq!(combined.tools(), [1]);
    assert_eq!(combined.layers().len(), 10);
    assert!(project("", &[(config, &range.replace('7', "8"))]).is_err());
    Ok(())
}
