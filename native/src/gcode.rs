use fdm_core::gcode as parser;

use super::{Feature, Model, Palette, Station};
use anyhow::{Result, ensure};
use parser::{Motion, Role};
use std::io::BufRead;

#[derive(Default)]
struct Path {
    wall: Vec<Station>,
    tool: u8,
    feature: Feature,
    layer: u32,
    new_layer: bool,
}
impl Path {
    fn finish(&mut self, model: &mut Model) -> Result<()> {
        if !self.wall.is_empty() {
            model.append(&self.wall, self.tool, self.feature, self.new_layer)?;
            self.wall.clear();
        }
        Ok(())
    }

    fn push(&mut self, model: &mut Model, m: Motion) -> Result<()> {
        if m.extrusion <= 0. || m.role == Role::Custom {
            return self.finish(model);
        }
        if m.break_before {
            self.finish(model)?;
        }
        let station = |p| Station {
            p,
            w: m.width,
            h: m.height,
        };
        if station(m.start).distance(m.end) < 0.0001 {
            return Ok(());
        }
        if self.wall.last().is_some_and(|s| s.p != m.start) {
            self.finish(model)?;
        }
        if self.wall.is_empty() {
            self.new_layer = self.layer != m.layer;
            self.layer = m.layer;
            self.tool = m.tool;
            self.feature = match m.role {
                Role::Brim => Feature::Brim,
                Role::Tower => Feature::Tower,
                Role::Support => Feature::Support,
                Role::Outer => Feature::Outer,
                Role::Wall => Feature::Wall,
                Role::Solid | Role::Skin => Feature::Skin,
                _ => Feature::Other,
            };
            self.wall.push(station(m.start));
        }
        self.wall.push(station(m.end));
        Ok(())
    }
}

pub(super) fn parse(input: impl BufRead) -> Result<Model> {
    parse_stream(input, |_| {})
}

pub(super) fn parse_stream(
    input: impl BufRead,
    mut drain: impl FnMut(&mut Model),
) -> Result<Model> {
    let mut model = Model::default();
    let mut palette = Palette::default();
    let mut path = Path::default();
    parser::decode(
        input,
        |c| palette.comment(c),
        |m| {
            path.push(&mut model, m)?;
            if model.segments.len() >= 65536 {
                drain(&mut model);
            }
            Ok(())
        },
    )?;
    path.finish(&mut model)?;
    ensure!(
        !model.layers.is_empty(),
        "No extrusion paths found. Choose a sliced G-code file."
    );
    model.palette = palette;
    Ok(model)
}
