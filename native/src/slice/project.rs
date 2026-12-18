use super::{SliceSettings, Triangle, mesh::MAX_FACES};
use crate::{Model, Palette};
use anyhow::{Context, Result, bail, ensure};
use glam::{DAffine3, DVec3};
use roxmltree::{Document, Node};
use std::{
    collections::HashMap,
    io::{Cursor, Read},
};

use super::{
    mesh::Volume,
    paint::{self, Encoding, Face, Paint},
};
enum Color {
    Code(String),
    Tool(u8),
}
type Materials = HashMap<(u32, u32), u8>;
type Options = HashMap<String, String>;
fn fuzzy(defaults: &Options, object: Option<&Options>) -> Option<super::FuzzySkin> {
    let get = |key: &str| {
        object
            .and_then(|o| o.get(key))
            .or_else(|| defaults.get(key))
            .map(String::as_str)
    };
    let all = match get("fuzzy_skin")? {
        "all" => true,
        "external" => false,
        _ => return None,
    };
    let spacing = get("fuzzy_skin_point_dist").unwrap_or("0.8").parse().ok()?;
    let thickness = get("fuzzy_skin_thickness").unwrap_or("0.3").parse().ok()?;
    ((0.01..=10.).contains(&spacing) && (0.01..=10.).contains(&thickness)).then_some(
        super::FuzzySkin {
            all,
            spacing,
            thickness,
        },
    )
}

#[derive(Default)]
pub(crate) struct Group {
    pub tool: u8,
    pub fuzzy: Option<super::FuzzySkin>,
    pub meshes: Vec<Vec<Triangle>>,
    pub paint: Vec<Face>,
}

type Key = (String, String);
struct Instance {
    key: Key,
    transform: DAffine3,
}
struct Object {
    paint: HashMap<usize, Color>,
    tool: Option<u8>,
    prusa2: bool,
    faces: Vec<Triangle>,
    children: Vec<Instance>,
}

fn instance(node: Node, file: &str) -> Result<Instance> {
    let id = node
        .attribute("objectid")
        .context("Missing 3MF object id.")?
        .to_owned();
    let path = node
        .attributes()
        .find(|a| a.name() == "path")
        .map_or(file, |a| a.value())
        .trim_start_matches('/')
        .to_ascii_lowercase();
    let transform = if let Some(s) = node.attribute("transform") {
        let v = s
            .split_whitespace()
            .map(str::parse)
            .collect::<Result<Vec<f64>, _>>()?;
        ensure!(
            v.len() == 12 && v.iter().all(|n| n.is_finite()),
            "Invalid 3MF transform."
        );
        DAffine3::from_cols_array(v.as_slice().try_into()?)
    } else {
        DAffine3::IDENTITY
    };
    Ok(Instance {
        key: (path, id),
        transform,
    })
}

fn object(node: Node, file: &str, materials: &Materials, prusa2: bool) -> Result<Object> {
    let material = |n: Node, key: &str| -> Option<u8> {
        let group = n
            .attribute("pid")
            .or_else(|| node.attribute("pid"))?
            .parse()
            .ok()?;
        materials
            .get(&(group, n.attribute(key)?.parse().ok()?))
            .copied()
    };
    let tool = material(node, "pindex");
    let mut paint = HashMap::new();
    let mut faces = vec![];
    let mut children = vec![];
    let mut vertices = Vec::<DVec3>::new();
    for n in node.descendants() {
        let attr = |key: &str| n.attribute(key).context("Incomplete 3MF mesh.");
        match n.tag_name().name() {
            "component" => children.push(instance(n, file)?),
            "vertex" => {
                ensure!(vertices.len() < 3 * MAX_FACES, "Too many vertices.");
                vertices.push(DVec3::new(
                    attr("x")?.parse()?,
                    attr("y")?.parse()?,
                    attr("z")?.parse()?,
                ));
            }
            "triangle" => {
                ensure!(faces.len() < MAX_FACES, "Too many triangles.");
                let point = |key: &str| -> Result<_> {
                    Ok(vertices
                        .get(attr(key)?.parse::<usize>()?)
                        .context("Invalid 3MF index.")?
                        .to_array())
                };
                if let Some(attr) = n
                    .attributes()
                    .find(|a| matches!(a.name(), "mmu_segmentation" | "paint_color"))
                {
                    paint.insert(faces.len(), Color::Code(attr.value().to_owned()));
                } else if let Some(id) = material(n, "p1") {
                    paint.insert(faces.len(), Color::Tool(id));
                }
                faces.push([point("v1")?, point("v2")?, point("v3")?]);
            }
            _ => {}
        }
    }
    Ok(Object {
        faces,
        children,
        paint,
        tool,
        prusa2,
    })
}

pub(super) fn slice(bytes: &[u8], settings: SliceSettings) -> Result<Model> {
    let (model, mut groups) = read(bytes)?;
    let refs: Vec<_> = groups
        .iter_mut()
        .map(|g| Volume {
            meshes: g.meshes.iter().map(Vec::as_slice).collect(),
            tool: g.tool,
            fuzzy: g.fuzzy,
            paint: (!g.paint.is_empty()).then(|| Paint::new(std::mem::take(&mut g.paint))),
        })
        .collect();
    model.slice_volumes(&refs, settings)
}

pub(crate) fn read(bytes: &[u8]) -> Result<(Model, Vec<Group>)> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
    let mut budget = 400u64 << 20;
    let mut objects = HashMap::new();
    let mut build = vec![];

    let mut palette = Palette::default();
    let mut colors = vec![];
    let mut bambu = false;
    let mut spectrum = None;
    let mut mixing = crate::mixing::Mixing::default();
    let mut defaults = Options::new();
    let mut overrides = HashMap::<String, Options>::new();
    let mut ranges = HashMap::<String, Vec<(usize, usize, u8)>>::new();
    let mut tools = HashMap::<(Option<String>, String), u8>::new();
    let mut faces = 0;
    let mut entries = vec![];
    for i in 0..zip.len() {
        let entry = zip.by_index_raw(i)?;
        let file = entry.name()?.to_ascii_lowercase();
        if !file.ends_with(".model")
            && !matches!(
                file.as_str(),
                "metadata/slic3r_pe.config"
                    | "metadata/project_settings.config"
                    | "metadata/prusa_slicer_full_spectrum.json"
                    | "metadata/model_settings.config"
                    | "metadata/slic3r_pe_model.config"
            )
        {
            continue;
        }
        budget = budget
            .checked_sub(entry.size())
            .context("Unpacked 3MF exceeds 400 MiB.")?;
        entries.push((i, file));
    }
    budget = 400u64 << 20;
    for (i, file) in entries {
        let mut entry = zip.by_index(i)?;
        let mut text = String::new();
        let limit = if file.ends_with(".model") {
            budget
        } else {
            budget.min(4 << 20)
        };
        ensure!(entry.size() <= limit, "Unpacked 3MF exceeds size limit.");
        entry.by_ref().take(limit + 1).read_to_string(&mut text)?;
        ensure!(
            text.len() as u64 <= limit,
            "Unpacked 3MF exceeds size limit."
        );
        budget -= text.len() as u64;
        match file.as_str() {
            "metadata/slic3r_pe.config" => {
                for line in text.lines() {
                    let line = line.trim_start_matches(';').trim();
                    palette.comment(line);
                    if let Some((k, v)) = line.split_once('=')
                        && k.starts_with("fuzzy_skin")
                    {
                        defaults.insert(k.trim().into(), v.trim().into());
                    }
                }
            }
            "metadata/prusa_slicer_full_spectrum.json" => spectrum = Some(text),
            "metadata/project_settings.config" => {
                bambu = true;
                let json: serde_json::Value = serde_json::from_str(&text)?;
                if let Some(colors) = json["filament_colour"].as_array() {
                    for (i, c) in colors.iter().take(255).enumerate() {
                        Palette::set(&mut palette.filament, i, c.as_str().unwrap_or(""));
                    }
                }
                mixing.bambu(&json, &palette)?;
            }

            "metadata/model_settings.config" | "metadata/slic3r_pe_model.config" => {
                let doc = Document::parse(&text)?;
                for n in doc.descendants().filter(|n| n.has_tag_name("metadata")) {
                    let id = |tag: &str| {
                        n.ancestors()
                            .find(|a| a.has_tag_name(tag))?
                            .attribute("id")
                            .map(str::to_owned)
                    };
                    if let Some(obj) = id("object") {
                        let key = n.attribute("key").unwrap_or("");
                        let value = n.attribute("value").unwrap_or("");
                        if key.starts_with("fuzzy_skin") && n.attribute("type") == Some("object") {
                            overrides
                                .entry(obj.clone())
                                .or_default()
                                .insert(key.into(), value.into());
                        }
                        if key != "extruder" {
                            continue;
                        }
                        let Some(tool) = value.parse::<u8>().ok().and_then(|t| t.checked_sub(1))
                        else {
                            continue;
                        };
                        if let Some(volume) = n.ancestors().find(|a| a.has_tag_name("volume")) {
                            let first = volume
                                .attribute("firstid")
                                .context("Missing volume start.")?
                                .parse()?;
                            let end = volume
                                .attribute("lastid")
                                .context("Missing volume end.")?
                                .parse::<usize>()?
                                .checked_add(1)
                                .context("Invalid volume end.")?;
                            ranges.entry(obj).or_default().push((first, end, tool));
                            continue;
                        }
                        let key = id("part").map_or((None, obj.clone()), |part| (Some(obj), part));
                        tools.insert(key, tool);
                    }
                }
            }
            _ => {
                let doc = Document::parse(&text)?;
                let root = doc.root_element();
                let prusa2 = root.descendants().any(|n| {
                    n.attribute("name") == Some("slic3rpe:MmPaintingVersion")
                        && n.text()
                            .and_then(|v| v.trim().parse::<u32>().ok())
                            .is_some_and(|v| v >= 2)
                });
                let mut materials = Materials::new();
                for group in root
                    .descendants()
                    .filter(|n| matches!(n.tag_name().name(), "basematerials" | "colorgroup"))
                {
                    let id = group
                        .attribute("id")
                        .context("Missing material group id.")?
                        .parse()?;
                    for (i, n) in group
                        .children()
                        .filter(|n| matches!(n.tag_name().name(), "base" | "color"))
                        .enumerate()
                    {
                        ensure!(colors.len() < 255, "Too many 3MF materials.");
                        materials.insert((id, i as u32), colors.len() as u8);
                        colors.push(
                            n.attribute("displaycolor")
                                .or_else(|| n.attribute("color"))
                                .unwrap_or("")
                                .to_owned(),
                        );
                    }
                }
                for node in root.descendants().filter(|n| n.has_tag_name("object")) {
                    let id = node
                        .attribute("id")
                        .context("Missing 3MF object id.")?
                        .to_owned();
                    let part = object(node, &file, &materials, prusa2)?;
                    faces += part.faces.len();
                    ensure!(
                        faces <= MAX_FACES && objects.insert((file.clone(), id), part).is_none(),
                        "Invalid or too complex 3MF assembly."
                    );
                }
                for n in root
                    .children()
                    .filter(|n| n.has_tag_name("build"))
                    .flat_map(|n| n.children())
                    .filter(|n| {
                        n.has_tag_name("item")
                            && !matches!(n.attribute("printable"), Some("0" | "false"))
                    })
                {
                    let scale = match root.attribute("unit").unwrap_or("millimeter") {
                        "millimeter" => 1.,
                        "micron" => 0.001,
                        "centimeter" => 10.,
                        "meter" => 1000.,
                        "inch" => 25.4,
                        "foot" => 304.8,
                        _ => bail!("Invalid 3MF unit."),
                    };
                    build.push((
                        instance(n, &file)?,
                        DAffine3::from_scale(DVec3::splat(scale)),
                    ));
                }
            }
        }
    }
    ensure!(!build.is_empty(), "No printable 3MF model found.");

    let mut pending: Vec<_> = build
        .iter()
        .rev()
        .map(|(item, root)| {
            (
                item,
                *root,
                None,
                0u8,
                0,
                fuzzy(&defaults, overrides.get(&item.key.1)),
            )
        })
        .collect();
    if let Some(text) = spectrum {
        mixing.spectrum(&text, &mut palette)?;
    }
    let extended = bambu && palette.filament.len() >= 18;
    for (i, c) in colors.iter().enumerate() {
        if palette.filament.get(i).is_none_or(Option::is_none) {
            Palette::set(&mut palette.filament, i, c);
        }
    }
    let mut groups = Vec::<Group>::new();
    let mut indices = HashMap::new();
    let mut painted = 0;
    let mut total = 0;
    let mut visits = 0;
    while let Some((item, parent, parent_id, inherited, depth, fuzzy)) = pending.pop() {
        visits += 1;
        ensure!(
            visits <= 10_000 && depth <= 64,
            "Invalid or too complex 3MF assembly."
        );
        let part = objects.get(&item.key).context("Missing 3MF object.")?;
        let matrix = parent * item.transform;
        let tool = tools
            .get(&(parent_id, item.key.1.clone()))
            .copied()
            .or(part.tool)
            .unwrap_or(inherited);
        ensure!(
            visits + pending.len() + part.children.len() <= 10_000,
            "Too many 3MF instances."
        );
        for child in part.children.iter().rev() {
            pending.push((
                child,
                matrix,
                Some(item.key.1.clone()),
                tool,
                depth + 1,
                fuzzy,
            ));
        }
        if !part.faces.is_empty() {
            total += part.faces.len();
            ensure!(total <= MAX_FACES, "Too many expanded 3MF triangles.");
            let mut add = |start: usize, end: usize, tool: u8| -> Result<()> {
                if start == end {
                    return Ok(());
                }
                let triangles: Vec<Triangle> = part.faces[start..end]
                    .iter()
                    .map(|t| t.map(|p| matrix.transform_point3(DVec3::from_array(p)).to_array()))
                    .collect();
                let key = (
                    tool,
                    fuzzy.map(|f| (f.spacing.to_bits(), f.thickness.to_bits(), f.all)),
                );
                let index = *indices.entry(key).or_insert_with(|| {
                    groups.push(Group {
                        tool,
                        fuzzy,
                        ..Default::default()
                    });
                    groups.len() - 1
                });
                let group = &mut groups[index];
                if !part.paint.is_empty() || !group.paint.is_empty() {
                    if group.paint.is_empty() {
                        for &t in group.meshes.iter().flatten() {
                            group.paint.push(Face::new(t, tool));
                        }
                        painted += group.paint.len();
                    }
                    let encoding = if part.prusa2 {
                        Encoding::Prusa2
                    } else if extended {
                        Encoding::Bambu
                    } else {
                        Encoding::Standard
                    };
                    let faces = &mut group.paint;
                    let base = faces.len();
                    for (i, &t) in triangles.iter().enumerate() {
                        match part.paint.get(&(start + i)) {
                            Some(Color::Code(code)) => {
                                paint::decode(code, t, encoding, tool, faces)?
                            }
                            Some(Color::Tool(id)) => faces.push(Face::new(t, *id)),
                            None => faces.push(Face::new(t, tool)),
                        }
                        ensure!(
                            painted + faces.len() - base <= MAX_FACES * 2,
                            "Too many painted faces."
                        );
                    }
                    painted += faces.len() - base;
                }
                group.meshes.push(triangles);
                Ok(())
            };
            let mut cursor = 0;
            if let Some(parts) = ranges.get(&item.key.1) {
                for &(start, end, slot) in parts {
                    ensure!(
                        cursor <= start && start < end && end <= part.faces.len(),
                        "Invalid 3MF volume."
                    );
                    add(cursor, start, tool)?;
                    add(start, end, slot)?;
                    cursor = end;
                }
            }
            add(cursor, part.faces.len(), tool)?;
        }
    }
    let mut model = Model {
        palette,
        mixing,
        ..Default::default()
    };
    if !model.mixing.stacks.is_empty() {
        let tools: Vec<_> = (0..model.palette.filament.len() as u8)
            .filter(|id| !model.mixing.stacks.contains_key(id))
            .collect();
        if tools.len() <= 32 {
            model.tools = tools;
        }
    }
    Ok((model, groups))
}
