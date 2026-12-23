//! Observed publication graph. Edges point from a consumer to its inputs.
//! Missing inputs are legal, and repeated inputs retain their positions.
use crate::protocol::{Delta, Impact, Node};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use std::collections::{BTreeSet, HashMap};
use std::path::Path;

const APPLICATION_ID: i64 = 0x48535347; // HSSG
const VERSION: i64 = 1;

fn initialized(db: &Connection) -> Result<bool> {
    let id: i64 = db.pragma_query_value(None, "application_id", |r| r.get(0))?;
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if id == 0 && version == 0 {
        let empty: bool =
            db.query_row("SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)", [], |r| {
                r.get(0)
            })?;
        ensure!(empty, "refusing to use a non-graph database");
        return Ok(false);
    }
    ensure!(
        id == APPLICATION_ID && version == VERSION,
        "incompatible graph schema"
    );
    Ok(true)
}

fn initialize(db: &Connection) -> Result<()> {
    db.pragma_update(None, "application_id", APPLICATION_ID)?;
    db.pragma_update(None, "user_version", VERSION)?;
    db.execute_batch(
        "CREATE TABLE publication (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            generation INTEGER NOT NULL CHECK(generation >= 0),
            marker TEXT NOT NULL
        ) STRICT;
        INSERT INTO publication VALUES(1, 0, '');
        CREATE TABLE nodes (
            key TEXT PRIMARY KEY,
            fingerprint TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE edges (
            consumer TEXT NOT NULL REFERENCES nodes(key) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL,
            dependency TEXT NOT NULL,
            PRIMARY KEY (consumer, ordinal)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX reverse_edges ON edges(dependency, consumer);",
    )?;
    Ok(())
}

fn publication(db: &Connection) -> Result<(u64, String)> {
    let (generation, marker): (i64, String) = db.query_row(
        "SELECT generation, marker FROM publication WHERE id = 1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((generation.try_into()?, marker))
}

fn expand(db: &Connection, seen: &mut BTreeSet<String>) -> Result<()> {
    let mut stack = seen.iter().cloned().collect::<Vec<_>>();
    let mut query = db.prepare("SELECT DISTINCT consumer FROM edges WHERE dependency = ?1")?;
    while let Some(key) = stack.pop() {
        let mut rows = query.query([key])?;
        while let Some(row) = rows.next()? {
            let consumer: String = row.get(0)?;
            if seen.insert(consumer.clone()) {
                stack.push(consumer);
            }
        }
    }
    Ok(())
}

pub fn impact(db: &Path, keys: Vec<String>) -> Result<Impact> {
    let mut seen = BTreeSet::from_iter(keys);
    let mut generation = 0;
    let mut marker = String::new();
    let mut action = None;
    if db.try_exists()? {
        let mut conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let tx = conn.transaction()?;
        if initialized(&tx)? {
            (generation, marker) = publication(&tx)?;
            if seen.is_empty() {
                action = tx
                    .query_row(
                        "SELECT fingerprint FROM nodes WHERE key = 'action:publish'",
                        [],
                        |row| row.get(0),
                    )
                    .optional()?;
            }
            expand(&tx, &mut seen)?;
        }
    }
    Ok(Impact {
        action,
        generation,
        marker,
        affected: seen.into_iter().collect(),
    })
}

struct Previous {
    fingerprint: String,
    dependencies: Vec<String>,
}

fn load(db: &Connection) -> Result<HashMap<String, Previous>> {
    let mut nodes = HashMap::new();
    let mut query = db.prepare("SELECT key, fingerprint FROM nodes")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        nodes.insert(
            row.get(0)?,
            Previous {
                fingerprint: row.get(1)?,
                dependencies: vec![],
            },
        );
    }
    let mut query =
        db.prepare("SELECT consumer, dependency FROM edges ORDER BY consumer, ordinal")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let key = row.get_ref(0)?.as_str()?;
        let Some(node) = nodes.get_mut(key) else {
            anyhow::bail!("orphan graph edge for {key}");
        };
        node.dependencies.push(row.get(1)?);
    }
    Ok(nodes)
}

/// Update fingerprints of existing nodes only. The caller has proved that
/// resource identities, membership, dependencies and file paths are unchanged.
pub fn patch(
    db: &Path,
    updates: std::collections::BTreeMap<String, String>,
    marker: String,
    expected: u64,
) -> Result<Delta> {
    ensure!(
        expected > 0 && !marker.is_empty() && updates.contains_key("action:publish"),
        "missing publication"
    );
    let mut conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.pragma_update(None, "trusted_schema", false)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure!(
        initialized(&tx)? && publication(&tx)?.0 == expected,
        "stale graph generation"
    );
    let mut changed = vec![];
    for (key, value) in updates {
        ensure!(
            !value.is_empty()
                && (key == "action:publish"
                    || key.starts_with("file:")
                    || key.starts_with("input:")),
            "invalid patch"
        );
        let prev: String =
            tx.query_row("SELECT fingerprint FROM nodes WHERE key=?1", [&key], |r| {
                r.get(0)
            })?;
        if prev != value {
            tx.execute(
                "UPDATE nodes SET fingerprint=?2 WHERE key=?1",
                params![key, value],
            )?;
            changed.push(key);
        }
    }
    let mut affected = BTreeSet::from_iter(changed.iter().cloned());
    expand(&tx, &mut affected)?;
    let generation = expected + 1;
    tx.execute(
        "UPDATE publication SET generation=?1, marker=?2 WHERE id=1",
        params![i64::try_from(generation)?, marker],
    )?;
    tx.commit()?;
    Ok(Delta {
        generation,
        added: vec![],
        removed: vec![],
        changed,
        affected: affected.into_iter().collect(),
    })
}

/// Replace the entire snapshot. Acquire the writer lock before checking the
/// generation so two publishers starting from the same state cannot both win.
pub fn commit(db: &Path, nodes: Vec<Node>, marker: String, expected: u64) -> Result<Delta> {
    ensure!(!marker.is_empty(), "missing publication marker");
    let mut next = HashMap::with_capacity(nodes.len());
    for node in &nodes {
        ensure!(
            !node.key.is_empty() && !node.fingerprint.is_empty(),
            "invalid graph node"
        );
        ensure!(
            !node.dependencies.iter().any(String::is_empty),
            "empty dependency key"
        );
        ensure!(
            next.insert(node.key.as_str(), node).is_none(),
            "duplicate graph key {}",
            node.key
        );
    }
    let mut conn = Connection::open(db)?;
    conn.pragma_update(None, "foreign_keys", true)?;
    conn.pragma_update(None, "trusted_schema", false)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !initialized(&tx)? {
        initialize(&tx)?;
    }
    let (current, _) = publication(&tx)?;
    ensure!(
        current == expected,
        "stale graph generation: expected {expected}, found {current}"
    );
    let generation = current + 1;
    let old = load(&tx)?;
    let mut added = vec![];
    let mut changed = vec![];
    for node in &nodes {
        match old.get(&node.key) {
            None => added.push(node.key.clone()),
            Some(prev)
                if prev.fingerprint != node.fingerprint
                    || prev.dependencies != node.dependencies =>
            {
                changed.push(node.key.clone())
            }
            _ => {}
        }
    }
    let mut removed: Vec<_> = old
        .keys()
        .filter(|k| !next.contains_key(k.as_str()))
        .cloned()
        .collect();
    added.sort_unstable();
    changed.sort_unstable();
    removed.sort_unstable();

    let mut affected = BTreeSet::from_iter(added.iter().chain(&changed).chain(&removed).cloned());
    // Every changed edge's consumer is itself a seed, so walking the old
    // and new indexes also covers paths that alternate between snapshots.
    let traverse = !affected.is_empty() && removed.len() < old.len();
    if traverse {
        expand(&tx, &mut affected)?;
    }
    {
        let mut delete = tx.prepare("DELETE FROM nodes WHERE key = ?1")?;
        for key in &removed {
            delete.execute([key])?;
        }
        let mut upsert = tx.prepare(
            "INSERT INTO nodes VALUES(?1, ?2) ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint",
        )?;
        let mut clear = tx.prepare("DELETE FROM edges WHERE consumer = ?1")?;
        let mut insert = tx.prepare("INSERT INTO edges VALUES(?1, ?2, ?3)")?;
        for key in added.iter().chain(&changed) {
            let node = next[key.as_str()];
            let prev = old.get(key);
            if prev.is_none_or(|p| p.fingerprint != node.fingerprint) {
                upsert.execute(params![key, node.fingerprint])?;
            }
            if let Some(prev) = prev {
                if prev.dependencies == node.dependencies {
                    continue;
                }
                clear.execute([key])?;
            }
            for (ordinal, dependency) in node.dependencies.iter().enumerate() {
                insert.execute(params![key, i64::try_from(ordinal)?, dependency])?;
            }
        }
    }
    if traverse {
        expand(&tx, &mut affected)?;
    }
    tx.execute(
        "UPDATE publication SET generation = ?1, marker = ?2 WHERE id = 1",
        params![i64::try_from(generation)?, marker],
    )?;
    tx.commit()?;
    Ok(Delta {
        generation,
        added,
        changed,
        removed,
        affected: affected.into_iter().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(key: &str, dependencies: &[&str]) -> Node {
        Node {
            key: key.into(),
            fingerprint: "v1".into(),
            dependencies: dependencies.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn patch_keeps_edges_and_rolls_back_invalid_nodes() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let db = tmp.path().join("g.db");
        commit(
            &db,
            vec![
                node("file:a", &[]),
                node("resource:a", &["file:a"]),
                node("action:publish", &["file:a"]),
            ],
            "old".into(),
            0,
        )?;
        let mut changes = std::collections::BTreeMap::from([
            ("file:a".into(), "edited".into()),
            ("action:publish".into(), "new".into()),
        ]);
        changes.insert("file:missing".into(), "missing".into());
        assert!(patch(&db, changes.clone(), "bad".into(), 1).is_err());
        assert_eq!(impact(&db, vec![])?.action.as_deref(), Some("v1"));
        changes.remove("file:missing");
        let delta = patch(&db, changes.clone(), "next".into(), 1)?;
        assert_eq!(delta.generation, 2);
        assert!(delta.affected.contains(&"resource:a".to_string()));
        assert!(patch(&db, changes, "bad".into(), 1).is_err());
        assert_eq!(impact(&db, vec![])?.marker, "next");
        Ok(())
    }

    #[test]
    fn missing_reopen_cycle_and_external_input() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("graph.db");
        let empty = impact(&db, vec!["z".into(), "a".into(), "z".into()])?;
        assert_eq!((empty.generation, empty.marker.as_str()), (0, ""));
        assert_eq!(empty.affected, ["a", "z"]);
        assert!(!db.exists());
        drop(Connection::open(&db)?);
        assert_eq!(impact(&db, vec![])?.generation, 0);
        let nodes = vec![node("b", &["a", "external", "external"]), node("a", &["b"])];
        let delta = commit(&db, nodes.clone(), "first".into(), 0)?;
        assert_eq!(delta.added, ["a", "b"]);
        assert_eq!(delta.affected, delta.added);
        Connection::open(&db)?.execute_batch(
            "CREATE TRIGGER unchanged BEFORE UPDATE ON nodes BEGIN SELECT RAISE(ABORT, 'rewrite'); END;
             CREATE TRIGGER no_delete BEFORE DELETE ON edges BEGIN SELECT RAISE(ABORT, 'rewrite'); END;",
        )?;
        let warm = commit(&db, nodes, "second".into(), 1)?;
        assert!(warm.affected.is_empty());
        let result = impact(&db, vec!["external".into()])?;
        assert_eq!((result.generation, result.marker.as_str()), (2, "second"));
        assert_eq!(result.affected, ["a", "b", "external"]);
        Ok(())
    }

    #[test]
    fn order_reparent_delete_and_recreate() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("graph.db");
        let mut nodes = vec![
            node("top", &["left", "right"]),
            node("left", &["x", "y", "x"]),
            node("right", &[]),
            node("x", &["file"]),
        ];
        commit(&db, nodes.clone(), "a".into(), 0)?;
        nodes[1] = node("left", &["x", "x", "y"]);
        let reordered = commit(&db, nodes.clone(), "b".into(), 1)?;
        assert_eq!(reordered.changed, ["left"]);
        assert_eq!(reordered.affected, ["left", "top"]);
        nodes[1] = node("left", &["y"]);
        nodes[2] = node("right", &["x"]);
        let moved = commit(&db, nodes.clone(), "c".into(), 2)?;
        assert_eq!(moved.changed, ["left", "right"]);
        assert_eq!(moved.affected, ["left", "right", "top"]);
        assert_eq!(
            impact(&db, vec!["file".into()])?.affected,
            ["file", "right", "top", "x"]
        );
        let deleted = commit(&db, nodes[..3].to_vec(), "d".into(), 3)?;
        assert_eq!(deleted.removed, ["x"]);
        assert_eq!(deleted.affected, ["right", "top", "x"]);
        assert_eq!(impact(&db, vec!["file".into()])?.affected, ["file"]);
        let recreated = commit(&db, nodes, "e".into(), 4)?;
        assert_eq!(recreated.affected, deleted.affected);
        Ok(())
    }

    #[test]
    fn stale_invalid_and_failed_writes_preserve_snapshot() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("graph.db");
        let existing = node("a", &["old"]);
        commit(&db, vec![existing.clone()], "first".into(), 0)?;
        assert!(commit(&db, vec![], "stale".into(), 0).is_err());
        assert!(commit(&db, vec![existing.clone(), existing], "duplicate".into(), 1).is_err());
        Connection::open(&db)?.execute_batch(
            "CREATE TRIGGER fail BEFORE UPDATE ON publication BEGIN SELECT RAISE(ABORT, 'failure'); END;",
        )?;
        assert!(commit(&db, vec![node("b", &[])], "new".into(), 1).is_err());
        let result = impact(&db, vec!["old".into()])?;
        assert_eq!((result.generation, result.marker.as_str()), (1, "first"));
        assert_eq!(result.affected, ["a", "old"]);
        Ok(())
    }

    #[test]
    fn concurrent_publishers_cannot_both_advance() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("graph.db");
        let mut nodes = vec![node("top", &["leaf"]), node("leaf", &[])];
        commit(&db, nodes.clone(), "first".into(), 0)?;
        nodes[1].fingerprint = "v2".into();
        let gate = std::sync::Barrier::new(2);
        let publish = |marker: &str| {
            gate.wait();
            commit(&db, nodes.clone(), marker.into(), 1)
        };
        let (a, b) = std::thread::scope(|scope| {
            let a = scope.spawn(|| publish("a"));
            let b = publish("b");
            (a.join().unwrap(), b)
        });
        let (winner, loser, marker) = if a.is_ok() { (a, b, "a") } else { (b, a, "b") };
        let delta = winner?;
        assert_eq!(delta.changed, ["leaf"]);
        assert_eq!(delta.affected, ["leaf", "top"]);
        assert!(
            loser
                .unwrap_err()
                .to_string()
                .contains("stale graph generation")
        );
        let result = impact(&db, vec![])?;
        assert_eq!((result.generation, result.marker.as_str()), (2, marker));
        Ok(())
    }

    #[test]
    fn reject_foreign_and_future_databases() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("graph.db");
        Connection::open(&db)?.execute_batch("CREATE TABLE other (k TEXT)")?;
        assert!(commit(&db, vec![], "first".into(), 0).is_err());
        let db = dir.path().join("future.db");
        commit(&db, vec![], "first".into(), 0)?;
        Connection::open(&db)?.pragma_update(None, "user_version", VERSION + 1)?;
        assert!(impact(&db, vec![]).is_err());
        assert!(commit(&db, vec![], "second".into(), 1).is_err());
        Ok(())
    }
}
