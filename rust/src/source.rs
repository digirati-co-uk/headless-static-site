//! Disposable local index of summaries produced by the host's source parser.
//! Only metadata is read here. Never use these identities as remote cache keys.
use crate::protocol::{Entry, Scan, Summary};
use anyhow::{Result, ensure};
use rayon::prelude::*;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const APPLICATION: i32 = i32::from_be_bytes(*b"HSSS");
// Bump on changes to either the schema or the host's summary interpretation.
const VERSION: i32 = 1;
const MAX_BYTES: usize = 64 * 1024;

// Match fs.stat({ bigint: true }) on the host, including pre-epoch timestamps.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn signature(path: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    if !path.is_absolute() {
        return None;
    }
    let m = path.symlink_metadata().ok()?;
    // A whole-second ctime may come from a coarse filesystem. Take a miss
    // even if this is a coincidental whole second on a finer filesystem.
    if !m.is_file() || m.ino() == 0 || m.ctime_nsec() == 0 {
        return None;
    }
    let ns = |s: i64, n: i64| i128::from(s) * 1_000_000_000 + i128::from(n);
    Some(format!(
        "{}/{}/{}/{}/{}",
        m.dev(),
        m.ino(),
        m.size(),
        ns(m.mtime(), m.mtime_nsec()),
        ns(m.ctime(), m.ctime_nsec())
    ))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn signature(_: &Path) -> Option<String> {
    None
}

fn schema(conn: &Connection) -> Result<(i32, i32)> {
    Ok((
        conn.pragma_query_value(None, "application_id", |r| r.get(0))?,
        conn.pragma_query_value(None, "user_version", |r| r.get(0))?,
    ))
}

fn valid(summary: &Summary) -> bool {
    !summary.kind.is_empty()
        && !summary.id.is_empty()
        && summary.attributes.keys().all(|k| k == "label")
}

// Detect damaged rows even if the altered bytes still form a valid summary.
fn checksum(path: &str, bytes: &[u8]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(path.as_bytes());
    hash.update([0]);
    hash.update(bytes);
    hash.finalize().into()
}

pub fn scan(db: &Path, paths: Vec<PathBuf>) -> Result<Scan> {
    let mut result = Scan {
        summaries: vec![None; paths.len()],
        hits: 0,
    };
    if paths.is_empty() || !db.try_exists()? {
        return Ok(result);
    }
    let mut conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = conn.transaction()?;
    if schema(&tx)? != (APPLICATION, VERSION) {
        return Ok(result);
    }
    let mut lookup = tx.prepare(
        "SELECT summary, digest FROM sources WHERE path = ?1
         AND typeof(summary) = 'blob' AND length(summary) <= ?2
         AND typeof(digest) = 'blob' AND length(digest) = 32",
    )?;
    let identities: Vec<_> = paths.par_iter().map(|p| signature(p)).collect();
    for ((path, identity), slot) in paths.iter().zip(identities).zip(&mut result.summaries) {
        let (Some(key), Some(identity)) = (path.to_str(), identity) else {
            continue;
        };
        *slot = lookup
            .query_row(params![key, MAX_BYTES as i64], |row| {
                let bytes = row.get_ref(0)?.as_blob()?;
                let digest = row.get_ref(1)?.as_blob()?;
                if checksum(key, bytes) != digest {
                    return Ok(None);
                }
                Ok(serde_json::from_slice::<Summary>(bytes)
                    .ok()
                    .filter(|summary| valid(summary) && summary.signature == identity))
            })
            .optional()?
            .flatten();
        if slot.is_some() {
            result.hits += 1;
        }
    }
    Ok(result)
}

pub fn remember(db: &Path, entries: Vec<Entry>) -> Result<usize> {
    ensure!(
        entries.iter().all(|e| valid(&e.summary)),
        "invalid source summary"
    );
    let rows: Vec<_> = entries
        .par_iter()
        .filter_map(|entry| {
            let key = entry.path.to_str()?;
            if signature(&entry.path)? != entry.summary.signature {
                return None;
            }
            let bytes = serde_json::to_vec(&entry.summary).ok()?;
            if bytes.len() > MAX_BYTES {
                return None;
            }
            Some((key, checksum(key, &bytes), bytes))
        })
        .collect();
    if rows.is_empty() {
        return Ok(0);
    }
    let mut conn = Connection::open(db)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    match schema(&tx)? {
        (0, 0)
            if !tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema)", [], |r| {
                r.get::<_, bool>(0)
            })? =>
        {
            tx.pragma_update(None, "application_id", APPLICATION)?;
            tx.pragma_update(None, "user_version", VERSION)?;
            tx.execute_batch(
                "CREATE TABLE sources(
                path TEXT PRIMARY KEY, summary BLOB NOT NULL, digest BLOB NOT NULL
            ) STRICT, WITHOUT ROWID;",
            )?;
        }
        (APPLICATION, VERSION) => {}
        _ => anyhow::bail!("incompatible source index"),
    }
    let mut save = tx.prepare(
        "INSERT INTO sources(path, summary, digest) VALUES (?1, ?2, ?3)
         ON CONFLICT(path) DO UPDATE SET summary=excluded.summary, digest=excluded.digest",
    )?;
    for (key, digest, bytes) in &rows {
        save.execute(params![key, bytes, digest])?;
    }
    drop(save);
    tx.commit()?;
    Ok(rows.len())
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs, thread, time::Duration};
    use tempfile::tempdir;

    fn entry(path: &Path, label: Option<serde_json::Value>) -> Entry {
        let mut summary = Summary {
            signature: signature(path).unwrap(),
            id: "https://example.org/水".into(),
            kind: "Manifest".into(),
            attributes: Default::default(),
        };
        if let Some(value) = label {
            summary.attributes.insert("label".into(), value);
        }
        Entry {
            path: path.into(),
            summary,
        }
    }

    #[test]
    fn reopen_preserves_order_duplicates_and_optional_labels() -> Result<()> {
        let dir = tempdir()?;
        let db = dir.path().join("index");
        let paths = ["a", "b", "🇳🇱"].map(|p| dir.path().join(p));
        for path in &paths {
            fs::write(path, "x")?;
        }
        assert_eq!(scan(&db, paths.to_vec())?.hits, 0);
        assert!(!db.exists());
        let entries = vec![
            entry(&paths[0], None),
            entry(&paths[1], Some(json!(null))),
            entry(&paths[2], Some(json!({"nl":["雪🦉"]}))),
        ];
        let expected = [2, 1, 0, 2].map(|i| Some(entries[i].summary.clone()));
        assert_eq!(remember(&db, entries)?, 3);
        let order = [2, 1, 0, 2].map(|i| paths[i].clone()).to_vec();
        let result = scan(&db, order.clone())?;
        assert_eq!(result.summaries, expected);
        assert_eq!(result.hits, 4);
        fs::remove_file(&paths[1])?;
        let mut expected = expected;
        expected[1] = None;
        assert_eq!(scan(&db, order)?.summaries, expected);
        Ok(())
    }

    #[test]
    fn same_size_edit_with_restored_mtime_rejects_stale_writeback() -> Result<()> {
        let dir = tempdir()?;
        let db = dir.path().join("index");
        let path = dir.path().join("a");
        fs::write(&path, "a")?;
        let stale = entry(&path, None);
        assert_eq!(remember(&db, vec![entry(&path, None)])?, 1);
        let modified = path.metadata()?.modified()?;
        thread::sleep(Duration::from_millis(10));
        fs::write(&path, "b")?;
        fs::File::options()
            .write(true)
            .open(&path)?
            .set_modified(modified)?;
        assert_eq!(scan(&db, vec![path.clone()])?.hits, 0);
        assert_eq!(remember(&db, vec![stale])?, 0);
        assert_eq!(remember(&db, vec![entry(&path, None)])?, 1);
        assert_eq!(scan(&db, vec![path])?.hits, 1);
        Ok(())
    }

    #[test]
    fn malformed_entries_corruption_and_unknown_schema() -> Result<()> {
        let dir = tempdir()?;
        let db = dir.path().join("index");
        let path = dir.path().join("a");
        fs::write(&path, "a")?;
        let mut bad = entry(&path, None);
        bad.summary
            .attributes
            .insert("unexpected".into(), json!(true));
        assert!(remember(&db, vec![bad]).is_err());
        assert_eq!(
            remember(&db, vec![entry(&path, Some(json!("x".repeat(MAX_BYTES))))])?,
            0
        );
        remember(&db, vec![entry(&path, None)])?;
        let conn = Connection::open(&db)?;
        let changed = serde_json::to_vec(&entry(&path, Some(json!("damaged"))).summary)?;
        conn.execute("UPDATE sources SET summary=?1", [changed])?;
        assert_eq!(scan(&db, vec![path.clone()])?.hits, 0);
        remember(&db, vec![entry(&path, None)])?;
        conn.pragma_update(None, "user_version", VERSION + 1)?;
        assert_eq!(scan(&db, vec![path.clone()])?.hits, 0);
        assert!(remember(&db, vec![entry(&path, None)]).is_err());
        assert_eq!(schema(&conn)?, (APPLICATION, VERSION + 1));
        Ok(())
    }

    #[test]
    fn rejects_links_and_non_files() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("a");
        let link = dir.path().join("b");
        fs::write(&path, "x")?;
        std::os::unix::fs::symlink(&path, &link)?;
        assert!(signature(&link).is_none());
        assert!(signature(dir.path()).is_none());
        assert!(signature(Path::new("Cargo.toml")).is_none());
        Ok(())
    }
}
