use super::*;
use std::fs::File;

// The page supplies encoded bytes, never a filesystem path. Keep the existing
// 32 KiB message limit and discard partial exports on disconnect.
pub struct Upload {
    file: File,
    path: PathBuf,
    remaining: usize,
}

impl Upload {
    pub fn new(output: &Path, spec: &str) -> Result<Self> {
        let (ext, length): (String, usize) = serde_json::from_str(spec)?;
        ensure!(
            matches!(ext.as_str(), "png" | "mp4" | "webm"),
            "Unknown export format"
        );
        ensure!((1..=MAX_FILE).contains(&length), "Invalid export size");
        fs::create_dir_all(output)?;
        let id = getrandom::u64().map_err(|_| anyhow::anyhow!("Cannot name export"))?;
        let path = output.join(format!("fdm-preview-{id:016x}.{ext}"));
        let file = File::create_new(&path)?;
        Ok(Self {
            file,
            path,
            remaining: length,
        })
    }

    pub fn append(&mut self, bytes: &[u8]) -> Result<Message> {
        ensure!(
            !bytes.is_empty() && bytes.len() <= self.remaining,
            "Invalid export chunk"
        );
        self.file.write_all(bytes)?;
        self.remaining -= bytes.len();
        Ok(if self.remaining == 0 {
            Message::text(json!({"saved":self.path}).to_string())
        } else {
            Message::text("{}")
        })
    }
}
impl Drop for Upload {
    fn drop(&mut self) {
        if self.remaining != 0 {
            let _ = fs::remove_file(&self.path);
        }
    }
}

impl Session {
    pub fn export_frame(&mut self, text: &str, png: bool) -> Result<Message> {
        let mut view: View = serde_json::from_str(text)?;
        ensure!(
            (1..=MAX_SIDE).contains(&view.width)
                && (1..=MAX_SIDE).contains(&view.height)
                && view.width * view.height <= 3840 * 2160
                && (1..=256).contains(&view.samples),
            "Invalid export dimensions or samples"
        );
        view.tile_size = 2048;
        view.output_aspect = true;
        view.moving = false;
        view.temporal = false;
        let (renderer, model) = self.renderer(&view)?;
        let pixels = if png {
            renderer.render_png(model, &view)?.unwrap_or_default()
        } else {
            renderer.render(model, &view)?
        };
        Ok(Message::Binary(pixels.into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exports_are_bounded_and_partial_files_are_removed() -> Result<()> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(format!("target/upload-{}", std::process::id()));
        assert!(Upload::new(&root, r#"["../png",2]"#).is_err());
        assert!(Upload::new(&root, r#"["mp4",268435457]"#).is_err());
        let mut upload = Upload::new(&root, r#"["webm",3]"#)?;
        let path = upload.path.clone();
        upload.append(b"ab")?;
        assert!(upload.append(b"cd").is_err());
        drop(upload);
        assert!(!path.exists());
        let mut upload = Upload::new(&root, r#"["png",3]"#)?;
        let path = upload.path.clone();
        upload.append(b"a")?;
        upload.append(b"bc")?;
        drop(upload);
        assert_eq!(fs::read(&path)?, b"abc");
        fs::remove_file(path)?;
        fs::remove_dir(root)?;
        Ok(())
    }
}
