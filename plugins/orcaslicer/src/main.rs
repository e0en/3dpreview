mod export;
use anyhow::{Context, Result, ensure};
use fdm_preview::{Model, Renderer, View};
use serde_json::json;
use std::{
    fs,
    io::{BufRead, Read, Seek, SeekFrom, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};
use tungstenite::{
    Message, accept_hdr_with_config,
    handshake::server::{Request, Response},
    http::StatusCode,
    protocol::WebSocketConfig,
};

const MAX_FILE: usize = 256 << 20;
const MAX_SIDE: u32 = 4096;

#[derive(PartialEq, Debug)]
struct Slice {
    path: PathBuf,
    modified: SystemTime,
    bytes: u64,
}

// Orca writes <day>/<project>/Metadata/.<pid>.<serial>.gcode.
// Only inspect the supplied session tree, never a WebSocket-supplied path.
fn newest(root: &Path) -> Result<Option<Slice>> {
    if !root.exists() {
        return Ok(None);
    }
    let mut latest: Option<Slice> = None;
    for day in fs::read_dir(root)? {
        let day = day?;
        if !day.file_type()?.is_dir() {
            continue;
        }
        for project in fs::read_dir(day.path())? {
            let project = project?;
            if !project.file_type()?.is_dir() {
                continue;
            }
            let dir = project.path().join("Metadata");
            if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                continue;
            }
            for file in fs::read_dir(dir)? {
                let file = file?;
                let name = file.file_name();
                let Some(id) = name
                    .to_str()
                    .and_then(|n| n.strip_prefix('.'))
                    .and_then(|n| n.strip_suffix(".gcode"))
                else {
                    continue;
                };
                let Some((pid, serial)) = id.split_once('.') else {
                    continue;
                };
                if pid.parse::<u32>().is_err() || serial.parse::<u32>().is_err() {
                    continue;
                }
                let meta = file.metadata()?;
                if !meta.is_file() || meta.len() == 0 {
                    continue;
                }
                let modified = meta.modified()?;
                if latest.as_ref().is_none_or(|s| modified > s.modified) {
                    latest = Some(Slice {
                        path: file.path(),
                        modified,
                        bytes: meta.len(),
                    });
                }
            }
        }
    }
    Ok(latest)
}

struct Still {
    view: View,
    pixels: Option<tungstenite::Bytes>,
}

#[derive(Default)]
struct Session {
    generation: Option<u64>,
    post_processed: bool,
    model: Option<Model>,
    source: Option<Slice>,
    renderer: Option<Renderer>,
    still: Option<Still>,
}

impl Session {
    fn load(&mut self, data: &[u8], source: Slice) -> Result<Message> {
        let model = Model::from_bytes(data, None)?;
        let colors = model.colors();
        let slots: Vec<_> = model
            .tools()
            .iter()
            .map(|&id| json!({"id":id,"color":colors.get(id as usize)}))
            .collect();
        let [low, high] = model.bounds();
        let [el, width, height] = model.rotation_bounds();
        let info = json!({
            "postProcessed":self.post_processed, "layers":model.layers().len(), "tools":slots,
            "low":low, "high":high, "framing":{"el":el,"width":width,"height":height},
        });
        self.still = None;
        self.source = Some(source);
        self.model = Some(model);
        Ok(Message::text(info.to_string()))
    }

    fn sync(&mut self, root: &Path) -> Result<Message> {
        // A user-selected export may be binary or lack Orca's temporary-file footer.
        let exported = root.is_file();
        let source = if exported {
            let meta = root.metadata()?;
            Some(Slice {
                path: root.to_owned(),
                modified: meta.modified()?,
                bytes: meta.len(),
            })
        } else {
            newest(root)?
        };
        let Some(file) = source else {
            return Ok(self.clear());
        };
        self.read_slice(file, exported)
    }

    fn clear(&mut self) -> Message {
        self.still = None;
        self.source = None;
        self.model = None;
        if let Some(renderer) = &self.renderer {
            renderer.clear_cache();
        }
        Message::text(r#"{"empty":true}"#)
    }

    fn read_slice(&mut self, file: Slice, exported: bool) -> Result<Message> {
        if self.source.as_ref() == Some(&file) {
            return Ok(Message::text(r#"{"unchanged":true}"#));
        }
        ensure!(file.bytes <= MAX_FILE as u64, "G-code exceeds 256 MiB");
        let mut input = fs::File::open(&file.path)?;
        if !exported {
            // Bambu profiles omit the final layer count. Both formats end with usage stats.
            input.seek(SeekFrom::Start(file.bytes.saturating_sub(8192)))?;
            let mut tail = Vec::new();
            (&mut input).take(8192).read_to_end(&mut tail)?;
            if !tail
                .split(|&c| c == b'\n')
                .any(|line| line.starts_with(b"; filament used [mm] = "))
            {
                return Ok(Message::text(r#"{"slicing":true}"#));
            }
            input.rewind()?;
        }
        let mut bytes = Vec::with_capacity(file.bytes as usize);
        (&mut input).take(file.bytes + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != file.bytes || input.metadata()?.modified()? != file.modified {
            return Ok(Message::text(r#"{"slicing":true}"#));
        }
        self.load(&bytes, file)
    }

    fn renderer(&mut self, view: &View) -> Result<(&Renderer, &Model)> {
        let model = self.model.as_ref().context("Slice a plate first")?;
        if self.renderer.is_none() {
            self.renderer = Some(pollster::block_on(Renderer::new())?);
        }
        let renderer = self.renderer.as_mut().context("GPU unavailable")?;
        if view.banana {
            renderer.set_scale_reference(
                serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/bounds")))?,
                include_bytes!(concat!(env!("OUT_DIR"), "/vertices")),
                include_bytes!(concat!(env!("OUT_DIR"), "/indices")),
                include_bytes!(concat!(env!("OUT_DIR"), "/mass")),
            );
        }
        Ok((renderer, model))
    }

    fn render(&mut self, text: &str) -> Result<Message> {
        ensure!(text.len() <= 32768, "View is too large");
        let view: View = serde_json::from_str(text)?;
        ensure!(
            (1..=MAX_SIDE).contains(&view.width)
                && (1..=MAX_SIDE).contains(&view.height)
                && view.width * view.height <= Renderer::MAX_PREVIEW_PIXELS,
            "Invalid render dimensions"
        );
        let (renderer, model) = self.renderer(&view)?;
        // One local frame in flight. Share the RGBA buffer with the save path
        // and defer PNG compression until the user actually exports.
        let (mut rgba, settled) = renderer.render_preview(model, &view)?;
        // Only a converged preview carries a trailing byte. Keep PNG data separate.
        if settled {
            rgba.push(1);
        }
        let frame = tungstenite::Bytes::from(rgba);
        self.still = (!view.moving).then(|| Still {
            view,
            pixels: (!settled).then(|| frame.clone()),
        });
        Ok(Message::Binary(frame))
    }

    fn buffers(&self, prepare: bool) -> Result<Message> {
        if let (Some(renderer), Some(model)) = (&self.renderer, &self.model) {
            if prepare {
                renderer.prepare_preview(model)?;
            } else {
                renderer.release_preview(
                    self.still
                        .as_ref()
                        .is_some_and(|frame| frame.pixels.is_none()),
                )?;
            }
        }
        Ok(Message::text("{}"))
    }

    fn motion(&self, text: &str) -> Result<Message> {
        let model = self.model.as_ref().context("missing slice")?;
        let still = self.still.as_ref().context("missing still")?;
        if let Some(index) = text.strip_prefix("paths:") {
            return Ok(Message::Binary(
                model.motion_paths(index.parse()?)?.to_vec().into(),
            ));
        }
        let [density, lighting]: [bool; 2] = serde_json::from_str(text)?;
        let renderer = self.renderer.as_ref().context("missing renderer")?;
        Ok(Message::Binary(
            renderer
                .motion_scene(model, &still.view, density, lighting)?
                .into(),
        ))
    }

    fn save(&mut self, output: &Path) -> Result<Message> {
        let still = self.still.as_mut().context("Wait for a still frame")?;
        if still.pixels.is_none() {
            let renderer = self.renderer.as_ref().context("GPU unavailable")?;
            let model = self.model.as_ref().context("missing slice")?;
            still.view.samples = 64;
            still.pixels = Some(renderer.render(model, &still.view)?.into());
            renderer.release_preview(false)?;
        }
        let pixels = still.pixels.as_ref().context("missing export frame")?;
        fs::create_dir_all(output)?;
        let stamp = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)?
            .as_millis();
        let path = output.join(format!("fdm-preview-{stamp}.png"));
        fdm_preview::save_png(&path, still.view.width, still.view.height, pixels)?;
        Ok(Message::text(json!({"saved":path}).to_string()))
    }
}

#[derive(Clone, Default)]
struct Event {
    generation: u64,
    path: PathBuf,
}

impl Session {
    fn sync_event(&mut self, root: &Path, event: Event) -> Result<Message> {
        if self.generation == Some(event.generation) {
            return Ok(Message::text(r#"{"unchanged":true}"#));
        }
        if event.path.as_os_str().is_empty() {
            self.generation = Some(event.generation);
            return Ok(self.clear());
        }
        // Only the parent pipe supplies paths. Never accept paths from WebSocket clients.
        let path = event.path.canonicalize()?;
        #[cfg(not(windows))]
        ensure!(path == event.path, "Invalid slice path");
        ensure!(
            path.extension().is_some_and(|ext| ext == "gcode"),
            "Expected G-code"
        );
        // Windows canonical paths carry a verbatim prefix. Compare the resolved
        // file and directory in the same namespace, including for junctions.
        let post_processed = !root.canonicalize().is_ok_and(|dir| path.starts_with(dir));
        if post_processed {
            ensure!(
                path.parent() == std::env::current_exe()?.canonicalize()?.parent(),
                "Unexpected snapshot directory"
            );
        }
        let meta = path.metadata()?;
        ensure!(meta.is_file(), "Expected a G-code file");
        // A new event may reuse both the filename and the filesystem timestamp.
        self.source = None;
        self.post_processed = post_processed;
        let reply = self.read_slice(
            Slice {
                path,
                modified: meta.modified()?,
                bytes: meta.len(),
            },
            true,
        )?;
        if self.source.is_none() {
            // The input changed during the read. Retry on the next sync.
            return Ok(reply);
        }
        self.generation = Some(event.generation);
        Ok(reply)
    }
}

fn serve(
    stream: TcpStream,
    root: &Path,
    output: &Path,
    token: &str,
    events: Option<&Mutex<Event>>,
) -> Result<()> {
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(Duration::from_secs(4)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(32768))
        .max_frame_size(Some(32768));
    let mut socket = accept_hdr_with_config(
        stream,
        |req: &Request, response: Response| {
            if req.uri().path() == token
                && req
                    .headers()
                    .get("origin")
                    .is_some_and(|value| value == "null" || value == "file://")
            {
                Ok(response)
            } else {
                let mut error = tungstenite::http::Response::new(None);
                *error.status_mut() = StatusCode::FORBIDDEN;
                Err(error)
            }
        },
        Some(config),
    )
    .map_err(|_| anyhow::anyhow!("WebSocket handshake rejected"))?;
    socket.get_mut().set_read_timeout(None)?;
    let mut session = Session::default();
    let mut upload = None;
    loop {
        let result = match socket.read()? {
            Message::Close(_) => return Ok(()),
            Message::Text(text) if text.starts_with("export:") => {
                session.export_frame(&text[7..], false)
            }
            Message::Text(text) if text.starts_with("png:") => {
                session.export_frame(&text[4..], true)
            }
            Message::Text(text) if text.starts_with("upload:") => {
                upload = None;
                export::Upload::new(output, &text[7..]).map(|file| {
                    upload = Some(file);
                    Message::text("{}")
                })
            }
            Message::Binary(data) => upload
                .as_mut()
                .context("No active export")
                .and_then(|file: &mut export::Upload| file.append(&data)),
            Message::Text(text) if text == "release" => session.buffers(false),
            Message::Text(text) if text == "prepare" => session.buffers(true),
            Message::Text(text) if text == "save" => session.save(output),
            Message::Text(text) if text == "sync" => match events {
                Some(events) => {
                    let event = events.lock().unwrap().clone();
                    session.sync_event(root, event)
                }
                None => session.sync(root),
            },
            Message::Text(text) if text.starts_with("motion:") => session.motion(&text[7..]),
            Message::Text(text) => session.render(&text),
            _ => continue,
        };
        socket.send(
            result.unwrap_or_else(|e| Message::text(json!({"error":e.to_string()}).to_string())),
        )?;
    }
}

fn main() -> Result<()> {
    let mode = std::env::args_os().nth(3);
    if std::env::args_os().nth(1).as_deref() == Some("--check".as_ref()) {
        println!("fdm-orca ready");
        return Ok(());
    }
    let root = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .context("Expected Orca model directory")?,
    );
    let output = PathBuf::from(
        std::env::args_os()
            .nth(2)
            .context("Expected output directory")?,
    );
    // Flatpak can outlive its main window. The page holds the only writer
    // of this pipe, so even a crashed Orca process releases the renderer.
    let events = (mode.as_deref() == Some("--events".as_ref()))
        .then(|| Arc::new(Mutex::new(Event::default())));
    if let Some(events) = events.clone() {
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                let mut event = events.lock().unwrap();
                event.generation += 1;
                event.path = line.into();
            }
            std::process::exit(0);
        });
    } else if mode.as_deref() == Some("--page".as_ref()) {
        std::thread::spawn(|| {
            let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
            std::process::exit(0);
        });
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("Session token: {e}"))?;
    let key = u128::from_le_bytes(bytes);
    let token = format!("/{key:032x}");
    println!("ws://{}{token}", listener.local_addr()?);
    std::io::stdout().flush()?;
    for stream in listener.incoming() {
        match serve(stream?, &root, &output, &token, events.as_deref()) {
            Ok(()) if mode.as_deref() == Some("--file".as_ref()) => break,
            Ok(()) => {}
            Err(e) => eprintln!("FDM Preview: {e}"),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a wgpu adapter"]
    fn converged_preview_resumes_to_full_quality_for_png() -> Result<()> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(format!("target/convergence-{}", std::process::id()));
        let mut session = Session {
            model: Some(Model::from_bytes(
                b"M83\n;LAYER_CHANGE\nG0 Z0.2\nG1 X10 E1\n",
                None,
            )?),
            ..Default::default()
        };
        // A tile with fewer than 52 pixels must settle even with high edge contrast.
        let frame = |samples, azimuth, transparent| {
            json!({
                "width":7,"height":7,"background":"studio","samples":samples,
                "azimuth":azimuth,"transparent":transparent
            })
            .to_string()
        };
        let len = 7 * 7 * 4;
        for (samples, angle, alpha) in [
            (2, 0, true),
            (4, 0, true),
            (2, 0, false),
            (4, 30, false),
            (2, 30, false),
        ] {
            assert_eq!(
                session
                    .render(&frame(samples, angle, alpha))?
                    .into_data()
                    .len(),
                len
            );
        }
        let early = session.render(&frame(4, 30, false))?.into_data();
        assert_eq!(&early[len..], &[1]);
        session.buffers(false)?;
        let reply = session.save(&root)?;
        let info: serde_json::Value = serde_json::from_str(reply.to_text()?)?;
        let file = fs::File::open(info["saved"].as_str().unwrap())?;
        let mut reader = png::Decoder::new(std::io::BufReader::new(file)).read_info()?;
        let mut pixels = vec![0; len];
        reader.next_frame(&mut pixels)?;
        session.renderer.as_ref().unwrap().clear_cache();
        assert_eq!(
            session.render(&frame(64, 30, false))?.into_data().as_ref(),
            pixels
        );
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn events_load_only_the_announced_file_and_replay_on_reconnect() -> Result<()> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(format!("target/event-{}", std::process::id()));
        fs::create_dir_all(&root)?;
        let path = root.join("test.gcode");
        let code = "M83\n;LAYER_CHANGE\nG0 Z0.2\nG1 X10 E1\n";
        fs::write(&path, code)?;
        let mut session = Session::default();
        let mut event = Event {
            generation: 1,
            path: path.clone(),
        };
        assert!(
            session
                .sync_event(&root.join("other"), event.clone())
                .is_err()
        );
        session.sync_event(&root, event.clone())?;
        fs::write(&path, format!("{code};LAYER_CHANGE\nG0 Z0.4\nG1 X20 E1\n"))?;
        assert_eq!(
            session.sync_event(&root, event.clone())?,
            Message::text(r#"{"unchanged":true}"#)
        );
        assert_eq!(session.model.as_ref().unwrap().layers().len(), 1);
        event.generation += 1;
        session.sync_event(&root, event.clone())?;
        assert_eq!(session.model.as_ref().unwrap().layers().len(), 2);
        let mut reopened = Session::default();
        reopened.sync_event(&root, event.clone())?;
        assert_eq!(reopened.model.as_ref().unwrap().layers().len(), 2);
        event.path.clear();
        event.generation += 1;
        assert_eq!(
            session.sync_event(&root, event)?,
            Message::text(r#"{"empty":true}"#)
        );
        assert!(session.model.is_none());
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn snapshots_follow_completed_slices_and_ignore_other_files() -> Result<()> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(format!("target/test-{}", std::process::id()));
        let dir = root.join("date/time#2#1/Metadata");
        fs::create_dir_all(&dir)?;
        let path = dir.join(".2.0.gcode");
        let mut s = Session::default();
        fs::write(dir.join("notes.gcode"), "ignore")?;
        assert_eq!(s.sync(&root)?, Message::text(r#"{"empty":true}"#));
        let code = "; filament_colour = #26A69A\nM83\n;LAYER_CHANGE\nG0 Z0.2\nG1 X10 E1\n";
        fs::write(&path, code)?;
        assert_eq!(s.sync(&root)?, Message::text(r#"{"slicing":true}"#));
        let mut standalone = Session::default();
        standalone.sync(&path)?;
        assert_eq!(standalone.model.as_ref().unwrap().layers().len(), 1);
        let complete = format!("{code}; filament used [mm] = 1\n; total layers count = 1\n");
        fs::write(&path, &complete)?;
        let reply = s.sync(&root)?;
        let data: serde_json::Value = serde_json::from_str(reply.to_text()?)?;
        assert_eq!(data["layers"], 1);
        assert_eq!(data["tools"][0]["color"], "#26A69A");
        assert_eq!(s.sync(&root)?, Message::text(r#"{"unchanged":true}"#));
        assert_eq!(fs::read_to_string(&path)?, complete);
        fs::write(
            &path,
            format!(
                "{code}T1100\nT1000\n; CHANGE_LAYER\nG0 Z0.4\nG1 Y10 E1\n; EXECUTABLE_BLOCK_END\n\n; filament used [mm] = 2\n"
            ),
        )?;
        s.sync(&root)?;
        assert_eq!(s.model.as_ref().unwrap().layers().len(), 2);
        assert!(s.save(&root).is_err());
        s.still = Some(Still {
            view: View {
                width: 1,
                height: 1,
                ..Default::default()
            },
            pixels: Some(tungstenite::Bytes::from_static(&[42, 17, 0, 128])),
        });
        let reply = s.save(&root)?;
        let info: serde_json::Value = serde_json::from_str(reply.to_text()?)?;
        let file = fs::File::open(info["saved"].as_str().unwrap())?;
        let mut reader = png::Decoder::new(std::io::BufReader::new(file)).read_info()?;
        let mut pixel = [0; 4];
        reader.next_frame(&mut pixel)?;
        assert_eq!(pixel, [42, 17, 0, 128]);
        assert_eq!(
            s.motion("paths:0")?.into_data().len(),
            std::mem::size_of_val(s.model.as_ref().unwrap().segments())
        );
        assert!(s.motion("paths:1").is_err());
        assert!(s.motion("paths:-1").is_err());
        assert!(s.motion("[true,true]").is_err());
        assert!(s.render(r#"{"width":8192}"#).is_err());
        fs::remove_dir_all(&root)?;
        Ok(())
    }
}
