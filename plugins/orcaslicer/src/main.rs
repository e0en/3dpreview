use anyhow::{Context, Result, ensure};
use fdm_preview::{Model, Renderer, View};
use serde_json::json;
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tungstenite::{
    Message, accept_hdr_with_config,
    handshake::server::{Request, Response},
    http::StatusCode,
    protocol::WebSocketConfig,
};

const MAX_FILE: usize = 256 << 20;
const MAX_SIDE: u32 = 2048;

#[derive(PartialEq, Debug)]
struct Slice {
    path: PathBuf,
    modified: SystemTime,
    bytes: u64,
}

// Orca 2.5.4 writes <day>/<project>/Metadata/.<pid>.<serial>.gcode.
// Only inspect the launcher's private temporary tree, never a client-supplied path.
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

fn encode(view: &View, pixels: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    if view.moving {
        // The moving pass has binary coverage. Match the canvas behind the still PNG.
        let mut rgb = Vec::with_capacity(pixels.len() / 4 * 3);
        for pixel in pixels.as_chunks::<4>().0 {
            rgb.extend_from_slice(if pixel[3] == 0 {
                &[233, 237, 240]
            } else {
                &pixel[..3]
            });
        }
        jpeg_encoder::Encoder::new(&mut out, 90).encode(
            &rgb,
            view.width as u16,
            view.height as u16,
            jpeg_encoder::ColorType::Rgb,
        )?;
    } else {
        let mut encoder = png::Encoder::new(&mut out, view.width, view.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_compression(png::Compression::Fastest);
        encoder.write_header()?.write_image_data(pixels)?;
    }
    Ok(out)
}

#[derive(Default)]
struct Session {
    model: Option<Model>,
    source: Option<Slice>,
    renderer: Option<Renderer>,
    pixels: Vec<u8>,
}

impl Session {
    fn load(&mut self, data: &[u8], source: Option<Slice>) -> Result<Message> {
        let model = Model::from_bytes(data, None)?;
        let colors = model.colors();
        let slots: Vec<_> = model
            .tools()
            .iter()
            .map(|&id| json!({"id":id,"color":colors.get(id as usize)}))
            .collect();
        let info = json!({"layers":model.layers().len(),"tools":slots});
        self.source = source;
        self.model = Some(model);
        Ok(Message::text(info.to_string()))
    }

    fn sync(&mut self, root: &Path) -> Result<Message> {
        let Some(file) = newest(root)? else {
            self.source = None;
            self.model = None;
            if let Some(renderer) = &self.renderer {
                renderer.clear_cache();
            }
            return Ok(Message::text(r#"{"empty":true}"#));
        };
        if self.source.as_ref() == Some(&file) {
            return Ok(Message::text(r#"{"unchanged":true}"#));
        }
        ensure!(file.bytes <= MAX_FILE as u64, "G-code exceeds 256 MiB");
        let mut bytes = Vec::with_capacity(file.bytes as usize);
        let mut input = fs::File::open(&file.path)?;
        (&mut input).take(file.bytes + 1).read_to_end(&mut bytes)?;
        let tail = &bytes[bytes.len().saturating_sub(8192)..];
        if bytes.len() as u64 != file.bytes
            || input.metadata()?.modified()? != file.modified
            || !String::from_utf8_lossy(tail).contains("; total layers count =")
        {
            return Ok(Message::text(r#"{"slicing":true}"#));
        }
        self.load(&bytes, Some(file))
    }

    fn render(&mut self, text: &str) -> Result<Message> {
        ensure!(text.len() <= 32768, "View is too large");
        let view: View = serde_json::from_str(text)?;
        ensure!(
            (1..=MAX_SIDE).contains(&view.width) && (1..=MAX_SIDE).contains(&view.height),
            "Invalid render dimensions"
        );
        let model = self.model.as_ref().context("Slice a plate first")?;
        if self.renderer.is_none() {
            self.renderer = Some(pollster::block_on(Renderer::new())?);
        }
        let renderer = self.renderer.as_ref().context("GPU unavailable")?;
        renderer.render_into(model, &view, &mut self.pixels)?;
        Ok(Message::binary(encode(&view, &self.pixels)?))
    }
}

fn serve(stream: TcpStream, root: &Path, token: &str) -> Result<()> {
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(Duration::from_secs(4)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FILE))
        .max_frame_size(Some(MAX_FILE));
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
    loop {
        let result = match socket.read()? {
            Message::Close(_) => return Ok(()),
            Message::Binary(bytes) => session.load(&bytes, None),
            Message::Text(text) if text == "sync" => session.sync(root),
            Message::Text(text) => session.render(&text),
            _ => continue,
        };
        socket.send(
            result.unwrap_or_else(|e| Message::text(json!({"error":e.to_string()}).to_string())),
        )?;
    }
}

fn main() -> Result<()> {
    let root = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .context("Expected Orca model directory")?,
    );
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("Session token: {e}"))?;
    let key = u128::from_le_bytes(bytes);
    let token = format!("/{key:032x}");
    println!("ws://{}{token}", listener.local_addr()?);
    std::io::stdout().flush()?;
    for stream in listener.incoming() {
        if let Err(e) = serve(stream?, &root, &token) {
            eprintln!("FDM Preview: {e}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let complete = format!("{code}; total layers count = 1\n");
        fs::write(&path, &complete)?;
        let reply = s.sync(&root)?;
        let data: serde_json::Value = serde_json::from_str(reply.to_text()?)?;
        assert_eq!(data["layers"], 1);
        assert_eq!(data["tools"][0]["color"], "#26A69A");
        assert_eq!(s.sync(&root)?, Message::text(r#"{"unchanged":true}"#));
        assert_eq!(fs::read_to_string(&path)?, complete);
        fs::write(
            &path,
            format!("{code};LAYER_CHANGE\nG0 Z0.4\nG1 Y10 E1\n; total layers count = 2\n"),
        )?;
        s.sync(&root)?;
        assert_eq!(s.model.as_ref().unwrap().layers().len(), 2);
        assert!(s.load(b"invalid", None).is_err());
        assert!(s.render(r#"{"width":8192}"#).is_err());
        fs::remove_dir_all(&root)?;
        Ok(())
    }

    #[test]
    fn motion_uses_jpeg_and_stills_preserve_alpha() -> Result<()> {
        let mut v = View {
            width: 1,
            height: 1,
            ..Default::default()
        };
        let pixels = [0; 4];
        assert!(encode(&v, &pixels)?.starts_with(b"\x89PNG"));
        v.moving = true;
        assert!(encode(&v, &pixels)?.starts_with(&[255, 216]));
        Ok(())
    }
}
