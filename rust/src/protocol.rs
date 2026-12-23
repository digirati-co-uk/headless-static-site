//! Local wire protocol. Requests are issued only by a trusted local caller.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

pub const VERSION: u32 = 1;

#[derive(Deserialize)]
pub struct Request {
    pub version: u32,
    #[serde(flatten)]
    pub command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    Ping,
    Lock {
        directory: PathBuf,
    },
    Baseline {
        root: PathBuf,
    },
    Refresh {
        changed: Vec<PathBuf>,
    },
    Snapshot {
        roots: Vec<PathBuf>,
        #[serde(default)]
        detailed: bool,
    },
    HashInputs {
        paths: Vec<PathBuf>,
        portable: bool,
    },
    Restore {
        root: PathBuf,
        data: String,
        hash: String,
        expanded: usize,
        files: Vec<crate::restore::Entry>,
        base: Option<String>,
    },
    Patch {
        db: PathBuf,
        updates: std::collections::BTreeMap<String, String>,
        marker: String,
        expected: u64,
    },
    Scan {
        db: PathBuf,
        paths: Vec<PathBuf>,
    },
    Remember {
        db: PathBuf,
        entries: Vec<Entry>,
    },
    Commit {
        db: PathBuf,
        nodes: Vec<Node>,
        marker: String,
        expected: u64,
    },
    Impact {
        db: PathBuf,
        keys: Vec<String>,
    },
    Inventory {
        root: PathBuf,
        known: Vec<String>,
    },
    Verify {
        root: PathBuf,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Summary {
    pub signature: String,
    pub kind: String,
    pub id: String,
    #[serde(flatten)]
    pub attributes: serde_json::Map<String, Value>,
}

#[derive(Deserialize, Debug)]
pub struct Entry {
    pub path: PathBuf,
    pub summary: Summary,
}

#[derive(Serialize, Debug)]
pub struct Scan {
    /// One result per input in the same order. None requests host parsing.
    pub summaries: Vec<Option<Summary>>,
    pub hits: usize,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub key: String,
    pub fingerprint: String,
    pub dependencies: Vec<String>,
}

#[derive(Serialize, Debug)]
pub struct Delta {
    pub generation: u64,
    pub added: Vec<String>,
    pub changed: Vec<String>,
    pub removed: Vec<String>,
    pub affected: Vec<String>,
}

#[derive(Serialize, Debug)]
pub struct Impact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    pub generation: u64,
    pub marker: String,
    pub affected: Vec<String>,
}

#[derive(Serialize, Debug)]
pub struct Verification {
    pub files: usize,
    pub bytes: u64,
}
