use anyhow::{Context, Result, ensure};
use hss_engine::{
    graph,
    protocol::{Command, Request, VERSION},
    snapshot, source, verify,
};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{self, BufRead, Read, Write},
    path::Path,
    thread,
};

const LIMIT: usize = 64 * 1024 * 1024;

fn lock(directory: &Path) -> Result<File> {
    fs::create_dir_all(directory)?;
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("writer.lock"))?;
    file.try_lock().context("HSS writer lock unavailable")?;
    Ok(file)
}

fn execute(line: &[u8], locks: &mut Vec<File>, baseline: &mut snapshot::Baseline) -> Result<Value> {
    let request: Request = serde_json::from_slice(line)?;
    ensure!(request.version == VERSION, "unsupported HSS protocol");
    Ok(match request.command {
        Command::Ping => json!({"engine":"hss-engine"}),
        Command::Lock { directory } => {
            locks.push(lock(&directory)?);
            json!(true)
        }
        Command::Baseline { root } => serde_json::to_value(baseline.capture(&root))?,
        Command::Refresh { changed } => json!(baseline.refresh(changed)?),
        Command::Snapshot { roots, detailed } => {
            serde_json::to_value(snapshot::snapshot(&roots, detailed))?
        }
        Command::HashInputs { paths, portable } => {
            serde_json::to_value(snapshot::hash_inputs(&paths, portable)?)?
        }
        Command::Restore {
            root,
            data,
            hash,
            expanded,
            files,
            base,
        } => serde_json::to_value(hss_engine::restore::restore(
            &root,
            &data,
            &hash,
            expanded,
            &files,
            base.as_deref(),
        )?)?,
        Command::Patch {
            db,
            updates,
            marker,
            expected,
        } => serde_json::to_value(graph::patch(&db, updates, marker, expected)?)?,
        Command::Scan { db, paths } => serde_json::to_value(source::scan(&db, paths)?)?,
        Command::Remember { db, entries } => json!(source::remember(&db, entries)?),
        Command::Commit {
            db,
            nodes,
            marker,
            expected,
        } => serde_json::to_value(graph::commit(&db, nodes, marker, expected)?)?,
        Command::Impact { db, keys } => serde_json::to_value(graph::impact(&db, keys)?)?,
        Command::Inventory { root, known } => {
            serde_json::to_value(verify::inventory(&root, known)?)?
        }
        Command::Verify { root } => serde_json::to_value(verify::verify(&root)?)?,
    })
}

fn main() -> Result<()> {
    rayon::ThreadPoolBuilder::new()
        .num_threads(thread::available_parallelism().map_or(4, |n| n.get().min(12)))
        .build_global()?;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [op, root] = args.as_slice()
        && op == "verify"
    {
        println!(
            "{}",
            serde_json::to_string(&verify::verify(Path::new(root))?)?
        );
        return Ok(());
    }
    ensure!(
        args.len() == 1 && args[0] == "serve",
        "usage: hss-engine serve | verify OUTPUT"
    );
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut locks = Vec::new();
    let mut baseline = snapshot::Baseline::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take((LIMIT + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        ensure!(n <= LIMIT && line.ends_with(b"\n"), "invalid frame length");
        let response = match execute(&line, &mut locks, &mut baseline) {
            Ok(value) => json!({"version":VERSION, "value":value}),
            Err(err) => json!({"version":VERSION, "error":format!("{err:#}")}),
        };
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
