use super::{Feature, Model, Station};
use anyhow::{Context, Result, ensure};
use glam::{DVec2, DVec3};
use regex::Regex;
use std::{
    f64::consts::TAU,
    io::{BufRead, Read},
};

struct Path {
    model: Model,
    wall: Vec<Station>,
    tool: u8,
    feature: Feature,
    marker: Option<bool>,
    w: f64,
    h: f64,
}
impl Path {
    fn finish(&mut self) -> Result<()> {
        if !self.wall.is_empty() {
            self.model
                .append(&self.wall, self.tool, self.feature, self.marker)?;
            self.wall.clear();
            if self.marker.is_some() {
                self.marker = Some(false);
            }
        }
        Ok(())
    }
    fn line(&mut self, a: DVec3, b: DVec3) -> Result<()> {
        let (w, h) = (self.w, self.h);
        let station = |p| Station { p, w, h };
        if station(a).distance(b) < 0.0001 {
            return Ok(());
        }
        if self.wall.last().is_some_and(|s| s.p != a) {
            self.finish()?;
        }
        if self.wall.is_empty() {
            self.wall.push(station(a));
        }
        self.wall.push(station(b));
        Ok(())
    }
    fn arc(&mut self, a: DVec3, b: DVec3, mut offset: DVec2, r: f64, sign: f64) -> Result<()> {
        let d = (b - a).truncate();
        if r != 0. {
            ensure!(d.length_squared() > 0., "ambiguous arc");
            offset = d * 0.5
                + d.perp() * sign * r.signum() * (r * r / d.length_squared() - 0.25).max(0.).sqrt();
        }
        let radius = offset.length();
        ensure!(radius > 0. && radius.is_finite(), "invalid arc");
        let start = (-offset).to_angle();
        let mut sweep = (d - offset).to_angle() - start;
        if sweep * sign <= 0. {
            sweep += sign * TAU;
        }
        let steps = (sweep.abs() * (radius / 0.16).sqrt())
            .ceil()
            .clamp(1., 4096.) as usize;
        let mut p = a;
        for i in 1..=steps {
            let t = i as f64 / steps as f64;
            let xy = a.truncate() + offset + radius * DVec2::from_angle(start + sweep * t);
            let q = if i == steps {
                b
            } else {
                xy.extend(a.z + (b.z - a.z) * t)
            };
            self.line(p, q)?;
            p = q;
        }
        Ok(())
    }
}

// Scan compact words like X1.2Y-.5E3 without treating E as an exponent.
// Each accepted substring starts and ends at an ASCII byte boundary.
fn fields(cmd: &str) -> impl Iterator<Item = (u8, &str)> {
    let bytes = cmd.as_bytes();
    let mut i = 0;
    std::iter::from_fn(move || {
        while i < bytes.len() {
            let axis = bytes[i];
            i += 1;
            if !matches!(axis, b'X' | b'Y' | b'Z' | b'E' | b'I' | b'J' | b'R') {
                continue;
            }
            while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
                i += 1;
            }
            let start = i;
            if matches!(bytes.get(i), Some(b'+' | b'-')) {
                i += 1;
            }
            let digits = i;
            while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
            if bytes.get(i) == Some(&b'.') {
                i += 1;
                while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                    i += 1;
                }
                if i == digits + 1 {
                    continue;
                }
            }
            if i > digits {
                return Some((axis, &cmd[start..i]));
            }
        }
        None
    })
}

pub(super) fn parse(input: impl BufRead, palette: crate::Palette) -> Result<Model> {
    parse_stream(input, palette, |_| {})
}

pub(super) fn parse_stream(
    mut input: impl BufRead,
    palette: crate::Palette,
    mut drain: impl FnMut(&mut Model),
) -> Result<Model> {
    let change = Regex::new(
        r"^(?:T|M1020[[:space:]]+S|M621[[:space:]]+S|MMU_CHANGE_TOOL[[:space:]]+TOOL=|ACTIVATE_EXTRUDER[[:space:]]+EXTRUDER=EXTRUDER)(-?[0-9]+)A?(?:[[:space:]]|\*|$)",
    )?;
    let mut path = Path {
        model: Model {
            palette,
            ..Default::default()
        },
        wall: vec![],
        tool: 0,
        feature: Feature::Other,
        marker: None,
        w: 0.45,
        h: 0.2,
    };
    let (mut p, mut origin, mut e) = (DVec3::ZERO, DVec3::ZERO, 0.);
    let (mut relative, mut relative_e) = (false, false);
    let (mut flush, mut wipe, mut skip, mut stopped) = (false, false, false, false);
    let mut line = Vec::new();
    loop {
        if path.model.segments.len() >= 65536 {
            drain(&mut path.model);
        }
        line.clear();
        if input.by_ref().take(1048577).read_until(b'\n', &mut line)? == 0 {
            break;
        }
        ensure!(line.len() <= 1048576, "G-code line too long.");
        if let Some(comment) = String::from_utf8_lossy(&line)
            .trim_start()
            .strip_prefix(';')
        {
            path.model.palette.comment(comment);
        }
        line.make_ascii_uppercase();
        let raw = String::from_utf8_lossy(&line);
        let raw = raw.trim();
        if let Some(comment) = raw.strip_prefix(';') {
            let (key, value) = comment
                .trim()
                .split_once(':')
                .unwrap_or((comment.trim(), ""));
            match key {
                "LAYER_CHANGE" | "CHANGE_LAYER" | "LAYER" => {
                    path.finish()?;
                    path.marker = Some(true);
                }
                "WIDTH" | "LINE_WIDTH" | "HEIGHT" | "LAYER_HEIGHT" => {
                    if let Some(n) = value
                        .split_whitespace()
                        .next()
                        .and_then(|n| n.parse::<f64>().ok())
                        .filter(|n| *n > 0. && *n <= 20.)
                    {
                        if key.ends_with("WIDTH") {
                            path.w = n
                        } else {
                            path.h = n
                        }
                    }
                }
                "FEATURE" | "TYPE" => {
                    path.finish()?;
                    let has = |words: &[&str]| words.iter().any(|s| value.contains(s));
                    skip = has(&["CUSTOM", "FLUSH"]);
                    path.feature = if has(&["SUPPORT"]) {
                        Feature::Support
                    } else if has(&["TOWER"]) {
                        Feature::Tower
                    } else if has(&["BRIM", "SKIRT"]) {
                        Feature::Brim
                    } else if has(&[
                        "PERIMETER",
                        "INNER WALL",
                        "OUTER WALL",
                        "OVERHANG WALL",
                        "WALL-INNER",
                        "WALL-OUTER",
                    ]) {
                        Feature::Wall
                    } else if has(&[
                        "SOLID INFILL",
                        "TOP SURFACE",
                        "BOTTOM SURFACE",
                        "TOP SKIN",
                        "BOTTOM SKIN",
                    ]) {
                        Feature::Skin
                    } else {
                        Feature::Other
                    };
                }
                "FLUSH_START" | "VFLUSH_START" => flush = true,
                "FLUSH_END" | "VFLUSH_END" => flush = false,
                "WIPE_START" | "VWIPE_START" => wipe = true,
                "WIPE_END" | "VWIPE_END" => {
                    path.finish()?;
                    wipe = false;
                }
                _ => {}
            }
            continue;
        }
        let cmd = raw.split(';').next().unwrap().trim_end();
        let cmd = cmd.strip_prefix('N').map_or(cmd, |s| {
            s.trim_start_matches(|c: char| c.is_ascii_digit())
                .trim_start()
        });
        if !cmd.starts_with('G')
            && let Some(c) = change.captures(cmd)
        {
            path.finish()?;
            path.tool = c[1].parse().unwrap_or(255);
            continue;
        }
        if cmd == "ACTIVATE_EXTRUDER EXTRUDER=EXTRUDER" {
            path.finish()?;
            path.tool = 0;
            continue;
        }
        if !cmd.starts_with(['G', 'M']) {
            continue;
        }
        let op = &cmd[..1 + cmd[1..].bytes().take_while(u8::is_ascii_digit).count()];
        match op {
            "G90" | "G91" => {
                relative = op == "G91";
                continue;
            }
            "M82" | "M83" => {
                relative_e = op == "M83";
                continue;
            }
            "G0" | "G1" | "G2" | "G3" | "G92" => {}
            _ => continue,
        }
        let (mut q, mut next_e, mut ij, mut r) = (p, e, DVec2::ZERO, 0.);
        for (axis, number) in fields(&cmd[op.len()..]) {
            let n = number.parse::<f64>().context("Invalid coordinate.")?;
            ensure!(n.abs() <= 1e9, "Invalid coordinate.");
            match axis {
                b'E' => next_e = if relative_e && op != "G92" { e + n } else { n },
                b'I' => ij.x = n,
                b'J' => ij.y = n,
                b'R' => r = n,
                axis => {
                    let k = (axis - b'X') as usize;
                    if op == "G92" {
                        origin[k] = p[k] - n
                    } else {
                        q[k] = if relative { p[k] } else { origin[k] } + n;
                    }
                }
            }
        }
        if path.tool != 255 && next_e > e && op != "G92" && !flush && !wipe && !skip {
            if stopped {
                path.finish()?;
                stopped = false;
            }
            match op {
                "G2" => path.arc(p, q, ij, r, -1.)?,
                "G3" => path.arc(p, q, ij, r, 1.)?,
                _ => path.line(p, q)?,
            }
        } else if p != q || op == "G92" {
            path.finish()?;
        } else if next_e != e {
            stopped = true;
        }
        p = q;
        e = next_e;
    }
    path.finish()?;
    ensure!(
        !path.model.layers.is_empty(),
        "No extrusion paths found. Choose a sliced G-code file."
    );
    Ok(path.model)
}
