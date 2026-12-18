use super::{SliceSettings, Triangle, mesh::MAX_FACES};
use crate::{Model, Palette};
use anyhow::{Context, Result, bail, ensure};
use glam::{DAffine3, DVec3};
use roxmltree::{Document, Node};
use std::{
    collections::HashMap,
    io::{Cursor, Read},
};

type Key = (String, u32);
struct Instance {
    key: Key,
    transform: DAffine3,
}
struct Object {
    faces: Vec<Triangle>,
    children: Vec<Instance>,
}

fn instance(node: Node, file: &str) -> Result<Instance> {
    let id = node
        .attribute("objectid")
        .context("Missing 3MF object id.")?
        .parse()?;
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
        ensure!(v.len() == 12, "Invalid 3MF transform.");
        DAffine3::from_cols_array(v.as_slice().try_into()?)
    } else {
        DAffine3::IDENTITY
    };
    Ok(Instance {
        key: (path, id),
        transform,
    })
}

fn object(node: Node, file: &str) -> Result<Object> {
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
                faces.push([point("v1")?, point("v2")?, point("v3")?]);
            }
            _ => {}
        }
    }
    Ok(Object { faces, children })
}

pub(super) fn slice(bytes: &[u8], settings: SliceSettings) -> Result<Model> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
    let mut budget = 400u64 << 20;
    let mut objects = HashMap::new();
    let mut build = vec![];

    let mut palette = Palette::default();
    let mut tools = HashMap::<(Option<u32>, u32), u8>::new();
    let mut faces = 0;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i)?;
        let file = entry.name().to_ascii_lowercase();
        if !file.ends_with(".model")
            && !matches!(
                file.as_str(),
                "metadata/slic3r_pe.config"
                    | "metadata/project_settings.config"
                    | "metadata/model_settings.config"
                    | "metadata/slic3r_pe_model.config"
            )
        {
            continue;
        }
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
                    palette.comment(line.trim_start_matches(';'));
                }
            }
            "metadata/project_settings.config" => {
                let json: serde_json::Value = serde_json::from_str(&text)?;
                if let Some(colors) = json["filament_colour"].as_array() {
                    for (i, c) in colors.iter().take(255).enumerate() {
                        Palette::set(&mut palette.filament, i, c.as_str().unwrap_or(""));
                    }
                }
            }
            "metadata/model_settings.config" | "metadata/slic3r_pe_model.config" => {
                let doc = Document::parse(&text)?;
                for n in doc.descendants().filter(|n| {
                    n.has_tag_name("metadata") && n.attribute("key") == Some("extruder")
                }) {
                    let Some(tool) = n
                        .attribute("value")
                        .and_then(|t| t.parse::<u8>().ok())
                        .and_then(|t| t.checked_sub(1))
                    else {
                        continue;
                    };
                    let id = |tag: &str| {
                        n.ancestors()
                            .find(|a| a.has_tag_name(tag))?
                            .attribute("id")?
                            .parse::<u32>()
                            .ok()
                    };
                    if let Some(obj) = id("object") {
                        let key = id("part").map_or((None, obj), |part| (Some(obj), part));
                        tools.insert(key, tool);
                    }
                }
            }
            _ => {
                let doc = Document::parse(&text)?;
                let root = doc.root_element();
                for node in root.descendants().filter(|n| n.has_tag_name("object")) {
                    let id = node
                        .attribute("id")
                        .context("Missing 3MF object id.")?
                        .parse()?;
                    let part = object(node, &file)?;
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
                    .filter(|n| n.has_tag_name("item") && n.attribute("printable") != Some("0"))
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
        .map(|(item, root)| (item, *root, None, 0u8, 0))
        .collect();
    let mut volumes = vec![];
    let mut total = 0;
    let mut visits = 0;
    while let Some((item, parent, parent_id, inherited, depth)) = pending.pop() {
        visits += 1;
        ensure!(
            visits <= 10_000 && depth <= 64,
            "Invalid or too complex 3MF assembly."
        );
        let part = objects.get(&item.key).context("Missing 3MF object.")?;
        let matrix = parent * item.transform;
        let tool = tools
            .get(&(parent_id, item.key.1))
            .copied()
            .unwrap_or(inherited);
        ensure!(
            visits + pending.len() + part.children.len() <= 10_000,
            "Too many 3MF instances."
        );
        for child in part.children.iter().rev() {
            pending.push((child, matrix, Some(item.key.1), tool, depth + 1));
        }
        if !part.faces.is_empty() {
            total += part.faces.len();
            ensure!(total <= MAX_FACES, "Too many expanded 3MF triangles.");
            let triangles: Vec<Triangle> = part
                .faces
                .iter()
                .map(|t| t.map(|p| matrix.transform_point3(DVec3::from_array(p)).to_array()))
                .collect();
            volumes.push((triangles, tool));
        }
    }
    let refs: Vec<_> = volumes
        .iter()
        .map(|(mesh, tool)| (mesh.as_slice(), *tool))
        .collect();
    let mut model = Model::slice_volumes(&refs, settings)?;
    model.palette = palette;
    Ok(model)
}
