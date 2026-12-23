//! Expand a single authenticated pack into a private, empty staging tree.
//! The host checks the signed namespace and creates directories before dispatch.
//! The engine never publishes the tree or writes metadata from private packs.
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::bufread::GzDecoder;
use memchr::memmem;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    fs,
    io::{Read, Write},
    path::Path,
};

const MAX: usize = 64 * 1024 * 1024;
const NEUTRAL: &str = "https://hss-portable.invalid";
const DOMAIN: &str = "hss-portable.invalid";

#[derive(Deserialize)]
pub struct Entry {
    path: String,
    offset: usize,
    size: usize,
    hash: String,
}

#[derive(Serialize)]
pub struct Restored {
    bytes: usize,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    hints: Option<Value>,
}

fn digest(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut text = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(text, "{byte:02x}").unwrap();
    }
    text
}

fn rebase<'a>(path: &str, input: &'a [u8], base: Option<&str>) -> Result<Cow<'a, [u8]>> {
    let Some(base) = base.filter(|base| *base != NEUTRAL) else {
        return Ok(Cow::Borrowed(input));
    };
    if memmem::find(input, DOMAIN.as_bytes()).is_none() {
        return Ok(Cow::Borrowed(input));
    }
    ensure!(
        path.ends_with(".json") || path.ends_with(".jsonl"),
        "opaque file contains reserved origin"
    );
    let text = std::str::from_utf8(input)?;
    let count = text.matches(NEUTRAL).count();
    ensure!(
        base.len() <= 512 && input.len() + count * base.len().saturating_sub(NEUTRAL.len()) <= MAX,
        "oversized expansion"
    );
    let result = text.replace(NEUTRAL, base);
    ensure!(!result.contains(DOMAIN), "unresolved origin");
    Ok(Cow::Owned(result.into_bytes()))
}

pub fn restore(
    root: &Path,
    data: &str,
    hash: &str,
    expanded: usize,
    files: &[Entry],
    base: Option<&str>,
) -> Result<Vec<Restored>> {
    ensure!(
        expanded <= MAX && data.len() <= 24 * 1024 * 1024 && !files.is_empty(),
        "invalid pack size"
    );
    let compressed = STANDARD.decode(data)?;
    ensure!(
        compressed.len() <= 16 * 1024 * 1024 && digest(&compressed) == hash,
        "invalid pack checksum"
    );
    let mut decoder = GzDecoder::new(compressed.as_slice());
    let mut raw = Vec::with_capacity(expanded);
    (&mut decoder)
        .take(expanded as u64 + 1)
        .read_to_end(&mut raw)?;
    ensure!(
        raw.len() == expanded && decoder.into_inner().is_empty(),
        "wrong expanded size"
    );
    let root = fs::canonicalize(root)?;
    let mut pos = 0;
    for f in files {
        ensure!(
            crate::verify::safe(&f.path)
                && !f.path.starts_with("_hss/")
                && f.path != "meta/build.json",
            "invalid path"
        );
        ensure!(
            f.offset == pos + 4 && f.offset <= raw.len() && f.size <= raw.len() - f.offset,
            "invalid pack bounds"
        );
        ensure!(
            u32::from_be_bytes(raw[pos..f.offset].try_into()?) as usize == f.size,
            "wrong frame length"
        );
        pos = f.offset + f.size;
    }
    ensure!(pos == expanded, "trailing pack data");
    files
        .par_iter()
        .map(|f| -> Result<Restored> {
            let input = &raw[f.offset..f.offset + f.size];
            ensure!(digest(input) == f.hash, "file checksum mismatch");
            let bytes = rebase(&f.path, input, base)?;
            let sha256 = match &bytes {
                Cow::Borrowed(_) => f.hash.clone(),
                Cow::Owned(b) => digest(b),
            };
            let hints = if f.path.ends_with("/meta.json") {
                let meta: Value = serde_json::from_slice(&bytes)?;
                meta.get("hss:runtime").map(|v| json!({"hss:runtime":v}))
            } else {
                None
            };
            let path = root.join(&f.path);
            let parent = path.parent().unwrap();
            ensure!(
                fs::canonicalize(parent)? == parent,
                "symlink in staging directory"
            );
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)?
                .write_all(&bytes)?;
            Ok(Restored {
                bytes: bytes.len(),
                sha256,
                hints,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_and_rebases_pack() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let body = format!(r#"{{"id":"{NEUTRAL}/a"}}"#);
        let mut zip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        zip.write_all(&(body.len() as u32).to_be_bytes())?;
        zip.write_all(body.as_bytes())?;
        let compressed = zip.finish()?;
        let packed = STANDARD.encode(&compressed);
        let sum = digest(&compressed);
        let mut files = [Entry {
            path: "../escape".into(),
            offset: 4,
            size: body.len(),
            hash: digest(body.as_bytes()),
        }];
        let run = |files: &[Entry], size| {
            restore(
                tmp.path(),
                &packed,
                &sum,
                size,
                files,
                Some("https://example.org"),
            )
        };
        let size = body.len() + 4;
        assert!(run(&files, size).is_err());
        files[0].path = "a.json".into();
        assert!(run(&files, size - 1).is_err());
        files[0].offset = usize::MAX;
        assert!(run(&files, size).is_err());
        files[0].offset = 4;
        let result = run(&files, size)?;
        let expected = body.replace(NEUTRAL, "https://example.org");
        assert_eq!(fs::read_to_string(tmp.path().join("a.json"))?, expected);
        assert_eq!(result[0].sha256, digest(expected.as_bytes()));
        assert!(run(&files, size).is_err());
        assert!(rebase("a.db", body.as_bytes(), Some("https://a.test")).is_err());
        Ok(())
    }
}
