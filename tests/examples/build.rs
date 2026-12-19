//! Compiles the programs with the rattle-svm version pinned in Cargo.lock,
//! the same one the tests run, into `target/deploy/<name>.so`:
//!
//!   cargo run --release --example build
//!
//! These are the bytes to deploy, and what a deployed program is checked
//! against. v2 uses the rattle-svm version in Cargo.lock; v3
//! (`launchpad-v3.so`, `pool-v3.so`) is built with rattlec v0.4.0
//! (`compile_v3`) and records the git commit it was built from, so the v3
//! sources must be committed first. `V3_CLUSTER=mainnet` builds v3 naming
//! mainnet's Raydium CPMM instead (`launchpad-v3-mainnet.so`,
//! `pool-v3-mainnet.so`; tests/tests/v3_mainnet.rs checks that only those
//! constants differ).

fn main() {
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
    let out = format!("{root}/target/deploy");
    std::fs::create_dir_all(&out).unwrap();
    for name in ["launchpad", "pool"] {
        let src = std::fs::read_to_string(format!("{root}/programs/{name}.rt")).unwrap();
        let so = rattle_svm::compile(&src).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        let path = format!("{out}/{name}.so");
        std::fs::write(&path, &so).unwrap();
        println!("{name}: {} bytes -> target/deploy/{name}.so", so.len());
    }
    let git = |args: &[&str]| {
        let o = std::process::Command::new("git").args(args).current_dir(root).output().unwrap();
        String::from_utf8(o.stdout).unwrap()
    };
    if !git(&["status", "--porcelain", "programs/v3"]).trim().is_empty() {
        panic!("programs/v3 has uncommitted changes: commit them, so the build can record the commit");
    }
    let commit = git(&["rev-parse", "HEAD"]);
    let commit = commit.trim();
    let mut revision = [0u8; 32];
    for i in 0..20 {
        revision[i] = u8::from_str_radix(&commit[2 * i..2 * i + 2], 16).unwrap();
    }
    let sha: String = rattle_launchpad_tests::source_sha256().iter().map(|b| format!("{b:02x}")).collect();
    println!("v3 sources' sha256: {sha}");
    let mainnet = match std::env::var("V3_CLUSTER").as_deref() {
        Ok("mainnet") => true,
        Ok("devnet") | Err(_) => false,
        Ok(other) => panic!("V3_CLUSTER is devnet or mainnet, not {other}"),
    };
    let (cluster, suffix) = if mainnet { (rattle_launchpad_tests::Cluster::Mainnet, "-mainnet") } else { (rattle_launchpad_tests::Cluster::Devnet, "") };
    for (base, root_file) in [("launchpad-v3", "launchpad.rt"), ("pool-v3", "pool.rt")] {
        let name = format!("{base}{suffix}");
        let so = rattle_launchpad_tests::compile_v3_for(root_file, &revision, cluster);
        std::fs::write(format!("{out}/{name}.so"), &so).unwrap();
        println!("{name}: {} bytes, commit {commit} -> target/deploy/{name}.so", so.len());
    }
}
