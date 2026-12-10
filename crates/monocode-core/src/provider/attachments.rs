//! Translate the same validated local images into each transport's wire format.
use super::*;
impl Request {
    pub(super) fn codex_input(&self) -> Value {
        let mut blocks = vec![json!({"type":"text","text":self.prompt})];
        blocks.extend(
            self.settings
                .attachments
                .iter()
                .filter(|p| crate::composer::detected_image_mime(p).is_some())
                .map(|p| json!({"type":"localImage","path":p})),
        );
        json!(blocks)
    }
    pub(super) fn claude_content(&self, prompt: &str) -> Result<Value, String> {
        let mut blocks = Vec::new();
        for path in &self.settings.attachments {
            if let Some((mime, data)) = crate::composer::read_image(path)? {
                blocks.push(json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}}));
            }
        }
        if blocks.is_empty() {
            return Ok(json!(prompt));
        }
        blocks.insert(0, json!({"type":"text","text":prompt}));
        Ok(json!(blocks))
    }
    pub(super) fn acp_content(&self) -> Result<Value, String> {
        self.acp_prompt(true)
    }
    /// The prompt's blocks, with images inline or, for a DSH model that
    /// takes none, as links to the files.
    pub(super) fn acp_prompt(&self, inline_images: bool) -> Result<Value, String> {
        let mut blocks = vec![json!({"type":"text","text":self.prompt})];
        for path in &self.settings.attachments {
            // Its model opens a linked file with its own tools.
            if !inline_images && self.kind == Kind::Dsh {
                if let Some(mime) = crate::composer::detected_image_mime(path) {
                    let file = Path::new(path);
                    blocks.push(json!({
                        "type":"resource_link",
                        "name":file.file_name().map(|name| name.to_string_lossy()).unwrap_or_default(),
                        "uri":format!("file://{}", file.display()),
                        "mimeType":mime,
                    }));
                }
                continue;
            }
            if let Some((mime, data)) = crate::composer::read_image(path)? {
                blocks.push(json!({"type":"image","mimeType":mime,"data":data}));
            }
        }
        Ok(json!(blocks))
    }
    pub(super) fn pi_images(&self) -> Result<Value, String> {
        let mut blocks = Vec::new();
        for path in &self.settings.attachments {
            if let Some((mime, data)) = crate::composer::read_image(path)? {
                blocks.push(json!({"type":"image","mimeType":mime,"data":data}));
            }
        }
        Ok(json!(blocks))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn images_use_native_transport_blocks_and_text_stays_text() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("image.png");
        std::fs::write(&path, [137, 80, 78, 71]).unwrap();
        let mut request = Request {
            kind: Kind::Codex,
            binary: "unused".into(),
            cwd: temp.path().into(),
            prompt: "Look at this".into(),
            provider_id: None,
            model: None,
            settings: Settings::default(),
        };
        assert_eq!(request.claude_content("hello").unwrap(), json!("hello"));
        request.settings.attachments.push(path.clone());
        assert_eq!(
            request.codex_input()[1],
            json!({"type":"localImage","path":path})
        );
        assert_eq!(
            request.claude_content("hello").unwrap()[1]["source"]["data"],
            "iVBORw=="
        );
        assert_eq!(request.acp_content().unwrap()[1]["mimeType"], "image/png");
        assert_eq!(request.pi_images().unwrap()[0]["type"], "image");
    }
    #[test]
    fn mislabeled_jpg_with_png_bytes_sends_image_png_mime_type() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("pasted.jpg");
        let mut png = Vec::new();
        image::RgbaImage::from_pixel(2, 2, image::Rgba([10, 20, 30, 255]))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        std::fs::write(&path, &png).unwrap();
        let mut request = Request {
            kind: Kind::Antigravity,
            binary: "unused".into(),
            cwd: temp.path().into(),
            prompt: "Inspect".into(),
            provider_id: None,
            model: None,
            settings: Settings::default(),
        };
        request.settings.attachments.push(path);
        assert_eq!(request.acp_content().unwrap()[1]["mimeType"], "image/png");
        assert_eq!(
            request.claude_content("Inspect").unwrap()[1]["source"]["media_type"],
            "image/png"
        );
        assert_eq!(request.pi_images().unwrap()[0]["mimeType"], "image/png");
    }
}
