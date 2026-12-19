//! Shared code for the tests and the build: the v3 reference model, random
//! configs, and the v3 compile.
pub mod gen;
pub mod model;

fn byte_literal(b: &[u8]) -> String {
    b.iter().map(|b| format!("\\x{b:02x}")).collect()
}

/// Compiles the v3 program whose root file is `root` (`launchpad.rt` or
/// `pool.rt`) with rattle-svm v0.1.0, writing `revision` into
/// `source_hash()` in `ids.rt` in place of its 32 zero bytes. This is the
/// whole build: the app's "verify this program" does the same in the
/// browser with the same commit's sources.
pub fn compile_v3(root: &str, revision: &[u8; 32]) -> Vec<u8> {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../programs/v3");
    let zero = format!("pub fn source_hash() -> u64 {{\n    b\"{}\"", byte_literal(&[0u8; 32]));
    let filled = format!("pub fn source_hash() -> u64 {{\n    b\"{}\"", byte_literal(revision));
    let mut read = |name: &str| {
        let src = std::fs::read_to_string(format!("{dir}/{name}")).ok()?;
        if name == "ids.rt" {
            assert_eq!(src.matches(&zero).count(), 1, "ids.rt must hold the zero source hash");
            return Some(src.replace(&zero, &filled));
        }
        Some(src)
    };
    let src = read(root).unwrap_or_else(|| panic!("can't read {dir}/{root}"));
    let out = rattle_svm_v3::compile_files(root, &src, &mut read, rattle_svm_v3::Options::default())
        .unwrap_or_else(|e| panic!("{}", e.render()));
    rattle_svm_v3::elf::write(&out)
}
