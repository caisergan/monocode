//! A single replaceable desktop image. Store display-sized BGRA pixels so warm
//! starts need neither a source-folder read nor a full-resolution decode.
use image::RgbaImage;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
};

pub fn load_bgra(source: &Path, cache: Option<&Path>) -> Result<RgbaImage, String> {
    let key: [u8; 32] = Sha256::digest(source.as_os_str().as_encoded_bytes()).into();
    if let Some(image) = cache.and_then(|file| read(file, &key)) {
        return Ok(image);
    }
    let mut image = super::read_image(source)?;
    for pixel in image.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    if let Some(file) = cache {
        // A read-only or full cache must not prevent the picture from drawing.
        let _ = save(file, &key, &image);
    }
    Ok(image)
}

fn read(path: &Path, key: &[u8; 32]) -> Option<RgbaImage> {
    let mut file = File::open(path).ok()?;
    let mut header = [0; 40];
    file.read_exact(&mut header).ok()?;
    if header[..32] != key[..] {
        return None;
    }
    let width = u32::from_le_bytes(header[32..36].try_into().ok()?);
    let height = u32::from_le_bytes(header[36..].try_into().ok()?);
    if !(1..=2048).contains(&width) || !(1..=2048).contains(&height) {
        return None;
    }
    let len = (width * height * 4) as usize;
    if file.metadata().ok()?.len() != (header.len() + len) as u64 {
        return None;
    }
    let mut pixels = vec![0; len];
    file.read_exact(&mut pixels).ok()?;
    RgbaImage::from_raw(width, height, pixels)
}

fn save(path: &Path, key: &[u8; 32], image: &RgbaImage) -> std::io::Result<()> {
    let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(key)?;
    file.write_all(&image.width().to_le_bytes())?;
    file.write_all(&image.height().to_le_bytes())?;
    file.write_all(image.as_raw())?;
    file.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warm_start_does_not_need_source_and_different_desktops_never_share_pixels() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("first.png");
        let other = dir.path().join("other.png");
        let cache = dir.path().join("cache/desktop-v1");
        RgbaImage::from_pixel(4096, 32, image::Rgba([10, 20, 30, 255]))
            .save(&source)
            .unwrap();
        let first = load_bgra(&source, Some(&cache)).unwrap();
        assert_eq!(first.dimensions(), (2048, 16));
        assert_eq!(first.get_pixel(0, 0).0, [30, 20, 10, 255]);
        std::fs::rename(&source, &other).unwrap();
        assert_eq!(load_bgra(&source, Some(&cache)).unwrap(), first);
        assert!(load_bgra(&dir.path().join("missing.png"), Some(&cache)).is_err());
        load_bgra(&other, Some(&cache)).unwrap();
        assert!(load_bgra(&source, Some(&cache)).is_err());
    }

    #[test]
    fn damaged_or_unwritable_cache_falls_back_to_source() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.png");
        let cache = dir.path().join("desktop-v1");
        RgbaImage::new(2, 3).save(&source).unwrap();
        let expected = load_bgra(&source, Some(&cache)).unwrap();
        std::fs::write(&cache, b"incomplete").unwrap();
        assert_eq!(load_bgra(&source, Some(&cache)).unwrap(), expected);
        assert_eq!(
            load_bgra(&source, Some(&cache.join("invalid"))).unwrap(),
            expected
        );
    }
}
