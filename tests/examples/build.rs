//! Compiles the programs with the rattle-svm version pinned in Cargo.lock,
//! the same one the tests run, into `target/deploy/<name>.so`:
//!
//!   cargo run --release --example build
//!
//! These are the bytes to deploy, and what a deployed program is checked
//! against.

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
}
