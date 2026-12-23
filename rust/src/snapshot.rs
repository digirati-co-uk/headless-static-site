//! Local change detection for explicitly declared, quiescent trees. Never
//! export this identity to another machine or follow links during discovery.
use anyhow::{Result, ensure};
use rayon::prelude::*;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

// Remote actions require actual content identities even on a fresh machine.
// Keep results in request order so no path is serialized a second time.
pub fn hash_inputs(paths: &[PathBuf], portable: bool) -> Result<Vec<String>> {
    let reserved = memchr::memmem::Finder::new(b"hss-portable.invalid");
    paths
        .par_iter()
        .map(|path| {
            let info = path.symlink_metadata()?;
            ensure!(
                info.is_file() && info.len() <= 128 * 1024 * 1024,
                "invalid remote input"
            );
            let bytes = std::fs::read(path)?;
            ensure!(bytes.len() as u64 == info.len(), "input size changed");
            ensure!(
                !portable || reserved.find(&bytes).is_none(),
                "reserved URL in source"
            );
            let digest = Sha256::digest(bytes);
            Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
        })
        .collect()
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Stamp {
    digest: String,
    files: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    entries: Option<Vec<(PathBuf, String)>>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn inspect(path: &Path) -> Result<(String, Vec<PathBuf>)> {
    use std::os::unix::fs::MetadataExt;
    let m = path.symlink_metadata()?;
    ensure!(m.is_file() || m.is_dir(), "link or special file");
    ensure!(
        m.ino() != 0 && m.ctime_nsec() != 0,
        "unreliable file identity"
    );
    let mut children = Vec::new();
    if m.is_dir() {
        for entry in path.read_dir()? {
            children.push(entry?.path());
        }
        children.sort_unstable();
    }
    let key = format!(
        "{}/{}/{}/{}/{}/{}/{}/{}",
        if m.is_dir() { 'd' } else { 'f' },
        m.dev(),
        m.ino(),
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec()
    );
    Ok((key, children))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn inspect(_: &Path) -> Result<(String, Vec<PathBuf>)> {
    anyhow::bail!("unsupported local file identity")
}

fn tree(root: &Path, detailed: bool) -> Result<Stamp> {
    ensure!(root.is_absolute(), "expected absolute root");
    let mut hash = Sha256::new();
    let mut level = vec![root.to_owned()];
    let mut files = 0;
    let mut entries = detailed.then(Vec::new);
    while !level.is_empty() {
        let rows = level
            .par_iter()
            .map(|p| inspect(p))
            .collect::<Result<Vec<_>>>()?;
        let mut next = vec![];
        for (path, (key, children)) in level.iter().zip(rows) {
            files += usize::from(key.starts_with('f'));
            hash.update(path.as_os_str().as_encoded_bytes());
            hash.update([0]);
            hash.update(&key);
            if let Some(rows) = &mut entries {
                ensure!(path.to_str().is_some(), "non-UTF8 path");
                rows.push((path.clone(), key));
            }
            hash.update([0]);
            next.extend(children);
        }
        level = next;
    }
    let digest = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    Ok(Stamp {
        digest,
        files,
        entries,
    })
}

/// Keep the verified preimage in the process that holds the output lock.
/// Recompute identities only for replacements and their immediate directories.
/// Unrelated concurrent mutations cannot become trusted by a post-write scan.
#[derive(Default)]
pub struct Baseline(Vec<(PathBuf, String)>);

impl Baseline {
    pub fn capture(&mut self, root: &Path) -> Option<Stamp> {
        self.0.clear();
        let mut stamp = tree(root, true).ok()?;
        self.0 = stamp.entries.take()?;
        Some(stamp)
    }
    pub fn refresh(&mut self, changed: Vec<PathBuf>) -> Result<String> {
        use std::collections::HashSet;
        let mut touched = HashSet::new();
        for path in changed {
            touched.insert(
                path.parent()
                    .ok_or_else(|| anyhow::anyhow!("missing parent"))?
                    .to_owned(),
            );
            touched.insert(path);
        }
        ensure!(!touched.is_empty(), "empty patch");
        let mut hash = Sha256::new();
        for (path, old) in std::mem::take(&mut self.0) {
            let key = if touched.remove(&path) {
                let (key, _) = inspect(&path)?;
                ensure!(key.as_bytes()[0] == old.as_bytes()[0], "changed file type");
                key
            } else {
                old
            };
            hash.update(path.as_os_str().as_encoded_bytes());
            hash.update([0]);
            hash.update(key);
            hash.update([0]);
        }
        ensure!(touched.is_empty(), "patch outside baseline");
        Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
    }
}

pub fn snapshot(roots: &[PathBuf], detailed: bool) -> Vec<Option<Stamp>> {
    roots.par_iter().map(|p| tree(p, detailed).ok()).collect()
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn refresh_tracks_only_expected_replacements() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let f = root.join("file");
        let g = root.join("other");
        fs::write(&f, "old")?;
        fs::write(&g, "same")?;
        let mut base = Baseline::default();
        base.capture(root).unwrap();
        fs::write(&f, "new")?;
        assert_eq!(base.refresh(vec![f.clone()])?, tree(root, false)?.digest);
        base.capture(root).unwrap();
        fs::write(&g, "unexpected")?;
        assert_ne!(base.refresh(vec![f.clone()])?, tree(root, false)?.digest);
        base.capture(root).unwrap();
        assert!(base.refresh(vec![root.join("untracked")]).is_err());
        Ok(())
    }

    #[test]
    fn portable_inputs_use_ordered_content_hashes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let a = temp.path().join("a");
        let b = temp.path().join("b");
        fs::write(&a, "abc")?;
        fs::write(&b, "")?;
        let paths = [b.clone(), a];
        assert_eq!(
            hash_inputs(&paths, true)?,
            [
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            ]
        );
        fs::write(&b, "https://hss-portable.invalid/a")?;
        assert!(hash_inputs(&paths, true).is_err());
        assert!(hash_inputs(&paths, false).is_ok());
        Ok(())
    }

    #[test]
    fn stable_tree_tracks_membership_edits_and_rejects_links() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let f = root.join("é");
        fs::write(&f, "one")?;
        let original = tree(root, true)?;
        assert_eq!(original, tree(root, true)?);
        assert_eq!(original.files, 1);
        let time = fs::metadata(&f)?.modified()?;
        fs::write(&f, "two")?;
        fs::File::options()
            .write(true)
            .open(&f)?
            .set_modified(time)?;
        let edited = tree(root, true)?;
        assert_ne!(original, edited);
        fs::rename(&f, root.join("other"))?;
        assert_ne!(edited, tree(root, true)?);
        symlink(root, &f)?;
        assert_eq!(
            snapshot(&[root.to_owned(), root.join("absent")], true),
            vec![None, None]
        );
        Ok(())
    }
}
