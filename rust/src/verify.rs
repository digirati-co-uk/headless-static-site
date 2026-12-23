//! Byte verification for a completed, quiescent build. TypeScript still
//! validates the resource semantics and the rest of the manifest schema.

use crate::protocol::Verification;
use anyhow::{Context, Result, bail, ensure};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::Path;

const MARKER: &str = "meta/build.json";
const REQUIRED: &[&str] = &[
    "rootCollection",
    "manifestsCollection",
    "collectionsCollection",
    "resources",
    "sitemap",
    "indices",
    "facets",
    "canvasSearch",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format_version: u64,
    contract_version: String,
    mode: String,
    entrypoints: BTreeMap<String, String>,
    #[serde(default)]
    search: Vec<String>,
    #[serde(default)]
    analysis: Vec<String>,
    files: Vec<Item>,
}

#[derive(Deserialize, Serialize)]
pub struct Item {
    path: String,
    bytes: u64,
    sha256: String,
}

pub(crate) fn safe(path: &str) -> bool {
    !path.contains(['\\', '\0'])
        && !matches!(path.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

// Inspect every component first, including the marker's parents. DirEntry's
// file_type does not follow symlinks. Never join a manifest path before this.
fn inspect(root: &Path) -> Result<HashSet<String>> {
    ensure!(
        root.symlink_metadata()?.is_dir(),
        "Expected a real output directory"
    );
    let mut files = HashSet::new();
    let mut pending = vec![String::new()];
    // Release each directory handle before recursing. Parallelism is bounded
    // by the same pool as hashing. Consume results in sorted frontier order
    // so a failure is deterministic even on wide resource trees.
    while !pending.is_empty() {
        let levels = pending
            .par_iter()
            .map(|prefix| -> Result<_> {
                let mut items = Vec::new();
                for entry in fs::read_dir(root.join(prefix))? {
                    let entry = entry?;
                    let name = entry
                        .file_name()
                        .into_string()
                        .map_err(|_| anyhow::anyhow!("Non-UTF-8 output path"))?;
                    items.push((format!("{prefix}{name}"), entry.file_type()?));
                }
                items.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                Ok(items)
            })
            .collect::<Vec<_>>();
        pending.clear();
        for items in levels {
            for (path, kind) in items? {
                if kind.is_dir() {
                    pending.push(format!("{path}/"));
                } else if kind.is_file() {
                    files.insert(path);
                } else {
                    bail!("Unexpected link or special file: {path}");
                }
            }
        }
    }
    Ok(files)
}

fn hash_file(
    root: &Path,
    path: &str,
    expected: Option<u64>,
    buffer: &mut [u8],
) -> Result<(u64, [u8; 32])> {
    let mut file = fs::File::open(root.join(path))?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && expected.is_none_or(|len| metadata.len() == len),
        "Incorrect size"
    );
    let mut hash = Sha256::new();
    let mut total = 0u64;
    loop {
        let count = file.read(buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
        total += count as u64;
    }
    ensure!(total == metadata.len(), "Incorrect size");
    Ok((total, hash.finalize().into()))
}

// Resolve every path from the directory walk, never from host input. The host
// already hashed its own writes. Only read externally produced files here.
#[derive(Serialize)]
pub struct Inventory {
    known: Vec<String>,
    measured: Vec<Item>,
}

pub fn inventory(root: &Path, known: Vec<String>) -> Result<Inventory> {
    let mut actual = inspect(root)?;
    actual.remove(MARKER);
    actual.remove("meta/resource-descriptors.json");
    let known: Vec<_> = known
        .into_iter()
        .filter(|path| actual.remove(path))
        .collect();
    let mut remaining: Vec<_> = actual.into_iter().collect();
    remaining.sort_unstable();
    let measured = remaining
        .into_par_iter()
        .map_init(
            || vec![0u8; 32 * 1024],
            |buffer, path| -> Result<_> {
                ensure!(safe(&path), "Unsafe output path: {path}");
                let (bytes, digest) =
                    hash_file(root, &path, None, buffer).with_context(|| path.clone())?;
                let sha256 = digest.iter().map(|b| format!("{b:02x}")).collect();
                Ok(Item {
                    path,
                    bytes,
                    sha256,
                })
            },
        )
        .collect::<Result<Vec<_>>>()?;
    Ok(Inventory { known, measured })
}

fn check(root: &Path, item: &Item, buffer: &mut [u8]) -> Result<()> {
    let (_, digest) = hash_file(root, &item.path, Some(item.bytes), buffer)?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let expected = item.sha256.as_bytes();
    ensure!(
        expected.len() == 64
            && digest
                .iter()
                .zip(expected.as_chunks::<2>().0)
                .all(|(&b, &pair)| pair == [HEX[(b >> 4) as usize], HEX[(b & 15) as usize]]),
        "Incorrect SHA-256 checksum"
    );
    Ok(())
}

pub fn verify(root: &Path) -> Result<Verification> {
    // A trailing slash can make lstat follow a symlink to a directory.
    let root = root.components().as_path();
    let mut actual = inspect(root)?;
    ensure!(actual.remove(MARKER), "Missing {MARKER}");
    let manifest: Manifest =
        serde_json::from_slice(&fs::read(root.join(MARKER))?).context("Invalid meta/build.json")?;
    ensure!(
        manifest.format_version == 1
            && manifest.contract_version == "1.2"
            && manifest.mode == "full",
        "Expected a full HSS 1.2 build"
    );
    for &key in REQUIRED {
        ensure!(
            manifest.entrypoints.contains_key(key),
            "Missing entrypoint: {key}"
        );
    }
    ensure!(
        manifest.entrypoints["rootCollection"] == "collection.json",
        "Invalid root collection"
    );
    for path in manifest
        .entrypoints
        .values()
        .chain(&manifest.search)
        .chain(&manifest.analysis)
    {
        ensure!(
            safe(path) && actual.contains(path),
            "Invalid or missing entrypoint: {path}"
        );
    }
    let mut bytes = 0u64;
    for item in &manifest.files {
        ensure!(safe(&item.path), "Unsafe output path: {}", item.path);
        ensure!(
            actual.remove(&item.path),
            "Missing or duplicate file: {}",
            item.path
        );
        bytes = bytes
            .checked_add(item.bytes)
            .context("Inventory size overflow")?;
    }
    if let Some(path) = actual.iter().min() {
        bail!("Unmanaged file in output: {path}");
    }

    // find_first preserves inventory order even if a later file fails sooner.
    if let Some(error) = manifest
        .files
        .par_iter()
        .map_init(
            || vec![0u8; 32 * 1024],
            |buffer, item| {
                check(root, item, buffer).map_err(|e| anyhow::anyhow!("{}: {e}", item.path))
            },
        )
        .find_first(Result::is_err)
    {
        error?;
    }
    Ok(Verification {
        files: manifest.files.len(),
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use tempfile::{TempDir, tempdir};

    fn fixture() -> (TempDir, Value) {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("meta")).unwrap();
        let mut files = vec![];
        for (path, data) in [("collection.json", vec![1; 70_000]), ("meta/empty", vec![])] {
            fs::write(dir.path().join(path), &data).unwrap();
            let digest: String = Sha256::digest(&data)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            files.push(json!({"path": path, "bytes": data.len(), "sha256": digest}));
        }
        let entrypoints: BTreeMap<_, _> = REQUIRED
            .iter()
            .map(|key| (*key, "collection.json"))
            .collect();
        let manifest = json!({"formatVersion": 1, "contractVersion": "1.2", "mode": "full", "entrypoints": entrypoints, "files": files});
        save(&dir, &manifest);
        (dir, manifest)
    }

    fn save(dir: &TempDir, manifest: &Value) {
        fs::write(dir.path().join(MARKER), manifest.to_string()).unwrap();
    }

    #[test]
    fn inventory_reuses_only_existing_paths_and_streams_unknown_files() {
        let (dir, manifest) = fixture();
        fs::write(
            dir.path().join("meta/resource-descriptors.json"),
            "reserved",
        )
        .unwrap();
        let result = inventory(
            dir.path(),
            vec!["missing".into(), "meta/empty".into(), "../outside".into()],
        )
        .unwrap();
        assert_eq!(result.known, ["meta/empty"]);
        assert_eq!(result.measured.len(), 1);
        assert_eq!(
            serde_json::to_value(&result.measured[0]).unwrap(),
            manifest["files"][0]
        );
    }

    #[test]
    fn streams_files_and_reports_first_failure_in_inventory_order() {
        let (dir, _) = fixture();
        let result = verify(dir.path()).unwrap();
        assert_eq!((result.files, result.bytes), (2, 70_000));
        fs::write(dir.path().join("meta/empty"), "extra").unwrap();
        assert!(
            verify(dir.path())
                .unwrap_err()
                .to_string()
                .contains("Incorrect size")
        );
        fs::write(dir.path().join("collection.json"), vec![0; 70_000]).unwrap();
        assert!(
            verify(dir.path())
                .unwrap_err()
                .to_string()
                .contains("collection.json: Incorrect SHA-256")
        );
    }

    #[test]
    fn requires_full_matching_contract_and_entrypoints() {
        let (dir, original) = fixture();
        for (field, value) in [
            ("mode", json!("partial")),
            ("formatVersion", json!(2)),
            ("contractVersion", json!("1.1")),
            ("analysis", json!(["missing"])),
        ] {
            let mut manifest = original.clone();
            manifest[field] = value;
            save(&dir, &manifest);
            assert!(verify(dir.path()).is_err());
        }
        let mut manifest = original.clone();
        manifest["entrypoints"]["rootCollection"] = json!("meta/empty");
        save(&dir, &manifest);
        assert!(verify(dir.path()).is_err());
        let mut manifest = original;
        manifest["entrypoints"]
            .as_object_mut()
            .unwrap()
            .remove("sitemap");
        save(&dir, &manifest);
        assert!(verify(dir.path()).is_err());
    }

    #[test]
    fn rejects_unsafe_duplicate_missing_and_unmanaged_paths() {
        let (dir, mut manifest) = fixture();
        for path in [
            "", "../x", "a/./x", "/x", "C:/x", "a\\b", "a//x", "x/", "a\0b",
        ] {
            assert!(!safe(path));
        }
        fs::write(dir.path().join("extra"), "").unwrap();
        assert!(
            verify(dir.path())
                .unwrap_err()
                .to_string()
                .contains("Unmanaged file")
        );
        for path in ["collection.json", "../outside", "missing", MARKER] {
            manifest["files"][1]["path"] = json!(path);
            save(&dir, &manifest);
            let error = verify(dir.path()).unwrap_err().to_string();
            assert!(error.contains(path) && !error.contains("Unmanaged file"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_root_marker_directory_files_and_special_files() {
        use std::os::unix::{fs::symlink, net::UnixListener};
        let (dir, _) = fixture();
        let root = dir.path();
        let other = tempdir().unwrap();
        let link = other.path().join("link");
        symlink(root, &link).unwrap();
        assert!(verify(&link).is_err());
        assert!(verify(&link.join("")).is_err());
        let socket = UnixListener::bind(root.join("socket")).unwrap();
        assert!(
            verify(root)
                .unwrap_err()
                .to_string()
                .contains("special file")
        );
        drop(socket);
        fs::remove_file(root.join("socket")).unwrap();
        for name in ["collection.json", "meta/build.json", "meta"] {
            let path = root.join(name);
            let target = other.path().join("external");
            fs::rename(&path, &target).unwrap();
            symlink(&target, &path).unwrap();
            assert!(
                verify(root)
                    .unwrap_err()
                    .to_string()
                    .contains("Unexpected link")
            );
            fs::remove_file(&path).unwrap();
            fs::rename(target, path).unwrap();
        }
    }
}
