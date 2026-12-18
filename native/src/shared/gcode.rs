//! Streaming XY G-code reader. Keep coordinates in millimetres and feed in mm/min.
use anyhow::{Context, Result, ensure};
use glam::{DVec2, DVec3, DVec4};
use std::{
    f64::consts::PI,
    io::{BufRead, Read},
};

#[derive(Clone, Copy, Default, PartialEq)]
pub enum Role {
    #[default]
    Other,
    Brim,
    Tower,
    Support,
    Outer,
    Wall,
    Bridge,
    Solid,
    Skin,
    Custom,
}

#[derive(Clone, Copy, Default)]
pub struct Motion {
    pub start: DVec3,
    pub end: DVec3,
    pub width: f64,
    pub height: f64,
    pub extrusion: f64,
    pub speed: f32,
    pub layer: u32,
    pub tool: u8,
    pub role: Role,
    pub wipe: bool,
    pub break_before: bool,
}

fn feature(name: &str) -> Role {
    let has = |words: &[&str]| words.iter().any(|v| name.contains(v));
    match name {
        s if s.contains("CUSTOM") || s.contains("FLUSH") => Role::Custom,
        s if s.contains("SUPPORT") => Role::Support,
        s if s.contains("TOWER") => Role::Tower,
        s if s.contains("BRIM") || s.contains("SKIRT") => Role::Brim,
        "EXTERNAL PERIMETER" | "OVERHANG PERIMETER" | "OUTER WALL" | "OVERHANG WALL"
        | "WALL-OUTER" => Role::Outer,
        _ if has(&[
            "PERIMETER",
            "INNER WALL",
            "OUTER WALL",
            "OVERHANG WALL",
            "WALL-INNER",
            "WALL-OUTER",
        ]) =>
        {
            Role::Wall
        }
        "BRIDGE INFILL" | "BRIDGE" => Role::Bridge,
        "SOLID INFILL" | "INTERNAL SOLID INFILL" => Role::Solid,
        _ if has(&[
            "SOLID INFILL",
            "TOP SURFACE",
            "BOTTOM SURFACE",
            "TOP SKIN",
            "BOTTOM SKIN",
        ]) =>
        {
            Role::Skin
        }
        _ => Role::Other,
    }
}

fn select(cmd: &str) -> Option<i32> {
    let value = if let Some(v) = cmd.strip_prefix('T') {
        // Bambu X1 calibration switches coordinate spaces while the AMS tool stays loaded.
        if matches!(v.split_ascii_whitespace().next(), Some("1000" | "1100")) {
            return None;
        }
        v
    } else if let Some(v) = cmd
        .strip_prefix("M1020")
        .or_else(|| cmd.strip_prefix("M621"))
    {
        v.trim_start().strip_prefix('S')?
    } else if let Some(v) = cmd.strip_prefix("MMU_CHANGE_TOOL") {
        v.trim_start().strip_prefix("TOOL=")?
    } else {
        let v = cmd
            .strip_prefix("ACTIVATE_EXTRUDER")?
            .trim_start()
            .strip_prefix("EXTRUDER=EXTRUDER")?;
        if v.is_empty() {
            return Some(0);
        }
        v
    };
    value
        .split_ascii_whitespace()
        .next()?
        .trim_end_matches('A')
        .parse::<i32>()
        .ok()
}

pub fn decode(
    mut input: impl BufRead,
    mut comment: impl FnMut(&str),
    mut emit: impl FnMut(Motion) -> Result<()>,
) -> Result<()> {
    let mut selected = 0;
    let (mut pos, mut offset) = (DVec4::ZERO, DVec4::ZERO);
    let (mut relative, mut relative_e, mut flush) = (false, false, false);
    let (mut marked, mut next, mut level) = (false, true, 0.);
    let mut m = Motion {
        width: 0.45,
        height: 0.2,
        ..Default::default()
    };
    let mut line = Vec::new();
    loop {
        line.clear();
        if input.by_ref().take(1048577).read_until(b'\n', &mut line)? == 0 {
            break;
        }
        ensure!(line.len() <= 1048576, "G-code line too long.");
        if let Some(c) = line.trim_ascii_start().strip_prefix(b";") {
            comment(&String::from_utf8_lossy(c));
        }
        line.make_ascii_uppercase();
        let raw = String::from_utf8_lossy(&line);
        let raw = raw.trim();
        if let Some(c) = raw.strip_prefix(';') {
            let c = c.trim();
            let (key, value) = c.split_once(':').unwrap_or((c, ""));
            match key {
                "LAYER_CHANGE" | "LAYER" | "CHANGE_LAYER" => {
                    marked = true;
                    next = true;
                }
                "WIDTH" | "LINE_WIDTH" | "HEIGHT" | "LAYER_HEIGHT" => {
                    if let Some(n) = value
                        .split_whitespace()
                        .next()
                        .and_then(|s| s.parse::<f64>().ok())
                        .filter(|n| *n > 0. && *n <= 20.)
                    {
                        if key.ends_with("WIDTH") {
                            m.width = n
                        } else {
                            m.height = n
                        }
                    }
                }
                "TYPE" | "FEATURE" => {
                    m.role = feature(value.trim());
                    m.break_before = true;
                }
                "WIPE_START" | "VWIPE_START" => m.wipe = true,
                "WIPE_END" | "VWIPE_END" => {
                    m.wipe = false;
                    m.break_before = true;
                }
                "FLUSH_START" | "VFLUSH_START" | "FLUSH_END" | "VFLUSH_END" => {
                    // T255 hides purge moves. A completed flush can resume the
                    // last physical tool without another T command. T-1 stays parked.
                    if flush && key.ends_with("END") && selected == 255 {
                        selected = i32::from(m.tool);
                    }
                    flush = key.ends_with("START");
                    m.break_before = true;
                }
                _ => {}
            }
            continue;
        }
        let cmd = raw.split([';', '*']).next().unwrap().trim_end();
        let cmd = cmd.strip_prefix('N').map_or(cmd, |v| {
            v.trim_start_matches(|c: char| c.is_ascii_digit())
                .trim_start()
        });
        if !cmd.starts_with('G') {
            match cmd.split_ascii_whitespace().next() {
                Some("M82") => relative_e = false,
                Some("M83") => relative_e = true,
                _ => {
                    if let Some(t) = select(cmd) {
                        selected = t;
                        if (0..255).contains(&t) {
                            m.tool = t as u8;
                        }
                        m.break_before = true;
                    }
                }
            }
            continue;
        }
        let words = cmd[1..].trim_start_matches(|c: char| c.is_ascii_digit());
        let Ok(code) = cmd[1..cmd.len() - words.len()].parse::<u32>() else {
            continue;
        };
        match code {
            90 | 91 => {
                relative = code == 91;
                continue;
            }
            18..=20 => anyhow::bail!("Use G-code in millimetres on the XY plane."),
            0..=3 | 92 => {}
            _ => continue,
        }
        let old = pos;
        let mut center = DVec2::ZERO;
        let mut ij = false;
        let mut radius = None;
        // Compact X1.2Y-0.5E3 uses E as an axis, never an exponent.
        let mut w = words.as_bytes();
        while let Some((&axis, rest)) = w.split_first() {
            w = rest;
            let Some(i) = b"XYZEIJRF".iter().position(|&x| x == axis) else {
                continue;
            };
            w = w.trim_ascii_start();
            let mut n = usize::from(matches!(w.first(), Some(b'+' | b'-')));
            while w.get(n).is_some_and(u8::is_ascii_digit) {
                n += 1
            }
            if w.get(n) == Some(&b'.') {
                n += 1;
                while w.get(n).is_some_and(u8::is_ascii_digit) {
                    n += 1
                }
            }
            let x = std::str::from_utf8(&w[..n])?
                .parse::<f64>()
                .context("Invalid coordinate.")?;
            ensure!(x.abs() <= 1e9, "Invalid coordinate.");
            w = &w[n..];
            match i {
                0..=3 if code == 92 => offset[i] = old[i] - x,
                0..=3 => {
                    let incremental = if i == 3 { relative_e } else { relative };
                    pos[i] = x + if incremental { old[i] } else { offset[i] };
                }
                4 | 5 => {
                    center[i - 4] = x;
                    ij = true;
                }
                6 => radius = Some(x),
                _ => m.speed = x as f32,
            }
        }
        let is_arc = matches!(code, 2 | 3);
        if code == 92 {
            m.break_before = true;
            continue;
        }
        if !is_arc && pos == old {
            continue;
        }
        let (a, b) = (old.truncate(), pos.truncate());
        let delta = (b - a).truncate();
        let de = pos.w - old.w;
        let skip =
            selected != i32::from(m.tool) || flush || m.role == Role::Custom || (m.wipe && de > 0.);
        if !skip && de > 0. && (is_arc || delta != DVec2::ZERO) {
            // A sloped extrusion can leave and return to the same layer.
            // Only infer a new plane from a horizontal road.
            if next || (!marked && a.z == b.z && level != b.z) {
                level = b.z;
                m.layer += 1;
                m.break_before = true
            }
            next = false;
        }
        m.start = a;
        let mut push = |end: DVec3, extrusion: f64| -> Result<()> {
            emit(Motion {
                end,
                extrusion,
                role: if skip { Role::Custom } else { m.role },
                ..m
            })?;
            m.start = end;
            m.break_before = false;
            Ok(())
        };
        if !is_arc {
            push(b, de)?;
            continue;
        }
        arc(a, b, ij.then_some(center), radius, code == 2, de, push)?;
    }
    Ok(())
}

fn arc(
    a: DVec3,
    b: DVec3,
    offset: Option<DVec2>,
    radius: Option<f64>,
    clockwise: bool,
    de: f64,
    mut push: impl FnMut(DVec3, f64) -> Result<()>,
) -> Result<()> {
    let sign = if clockwise { -1. } else { 1. };
    let delta = (b - a).truncate();
    let center = if let Some(offset) = offset {
        ensure!(radius.is_none(), "Invalid arc.");
        offset
    } else {
        let r = radius.context("Invalid arc.")?;
        let len = delta.length();
        ensure!(
            r != 0. && len > 0. && len <= 2. * r.abs() + 0.001,
            "Invalid arc."
        );
        delta * 0.5
            + delta.perp() * (sign * r.signum() * (r * r - 0.25 * len * len).max(0.).sqrt() / len)
    };
    let radius = center.length();
    ensure!(radius > 0., "Invalid arc.");
    let start = (-center).to_angle();
    let mut sweep = ((delta - center).to_angle() - start) * sign % (2. * PI);
    if sweep <= 0. {
        sweep += 2. * PI
    }
    // Target 0.03 mm chord error with at least eight segments per circle.
    let step = (PI / 4.).min(2. * (1. - 0.03 / radius).max(-1.).acos());
    let steps = (sweep / step).ceil().clamp(1., 65536.) as usize;
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let xy = a.truncate() + center + radius * DVec2::from_angle(start + sign * sweep * t);
        push(
            if i == steps {
                b
            } else {
                xy.extend(a.z + (b.z - a.z) * t)
            },
            de / steps as f64,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn motions(input: &[u8]) -> Result<Vec<Motion>> {
        let mut moves = Vec::new();
        decode(
            input,
            |_| {},
            |m| {
                moves.push(m);
                Ok(())
            },
        )?;
        Ok(moves)
    }

    #[test]
    fn signed_radius_selects_minor_or_major_arc_in_both_directions() -> Result<()> {
        for (code, sign) in [(2, 1.), (3, -1.)] {
            for r in [5.0_f64, -5.] {
                let input = format!("G0{code}X8R{r}E2F1200");
                let path = motions(input.as_bytes())?;
                let center = DVec2::new(4., -sign * r.signum() * 3.);
                let mut length = 0.;
                for m in &path {
                    assert_eq!(m.speed, 1200.);
                    assert!(m.end.y * sign >= 0.);
                    let midpoint = (m.start + m.end).truncate() * 0.5;
                    assert!(midpoint.distance(center) >= 5. - 0.03);
                    assert!((m.end.truncate().distance(center) - 5.).abs() < 1e-10);
                    length += m.start.distance(m.end);
                }
                assert_eq!(length > 5. * PI, r < 0.);
                assert_eq!(path.last().unwrap().end, DVec3::new(8., 0., 0.));
                assert!((path.iter().map(|m| m.extrusion).sum::<f64>() - 2.).abs() < 1e-12);
            }
        }
        Ok(())
    }

    #[test]
    fn full_helix_preserves_exact_endpoint_and_extruder_state() -> Result<()> {
        let path = motions(b"G0 X10 Z0.2\nG92 X0 E1\nG3 I-2 J0 Z0.6 E4\nG1 X2 E5")?;
        let helix = &path[1..path.len() - 1];
        assert!(helix.len() >= 8);
        assert!(helix[0].end.y > 0.);
        assert!(helix.windows(2).all(|p| p[0].end == p[1].start));
        for (i, m) in helix.iter().enumerate() {
            assert_eq!(m.break_before, i == 0);
            assert!((m.end.z - (0.2 + 0.4 * (i + 1) as f64 / helix.len() as f64)).abs() < 1e-12);
        }
        let last = path.last().unwrap();
        assert_eq!(helix.last().unwrap().end, last.start);
        assert_eq!(last.start, DVec3::new(10., 0., 0.6));
        assert_eq!(last.end.x, 12.);
        assert_eq!(last.extrusion, 1.);
        Ok(())
    }
}
