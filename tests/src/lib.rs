//! Shared code for the tests and the build: the v3 reference model, random
//! configs, and the v3 compile.
pub mod fixtures;
pub mod gen;
pub mod model;
pub mod token2022;

fn byte_literal(b: &[u8]) -> String {
    b.iter().map(|b| format!("\\x{b:02x}")).collect()
}

/// The v3 source files, in the order the source hash takes them.
pub const V3_FILES: [&str; 6] = ["cpi.rt", "curve.rt", "ids.rt", "launchpad.rt", "pool.rt", "state.rt"];

/// The sha256 of the v3 sources as they are on disk (and in the
/// repository): for each file of V3_FILES in order, its name, a newline,
/// its length in bytes in decimal, a newline, then its bytes.
pub fn source_sha256() -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../programs/v3");
    let mut h = Sha256::new();
    for name in V3_FILES {
        let src = std::fs::read(format!("{dir}/{name}")).unwrap_or_else(|e| panic!("{name}: {e}"));
        h.update(format!("{name}\n{}\n", src.len()).as_bytes());
        h.update(&src);
    }
    h.finalize().into()
}

/// Compiles the v3 program whose root file is `root` (`launchpad.rt` or
/// `pool.rt`) with rattlec v0.4.0, writing `revision` into
/// `source_hash()` in `ids.rt` in place of its 32 zero bytes, and the
/// sources' sha256 into `source_sha256()`. This is the
/// whole build: the app's "verify this program" does the same in the
/// browser with the same commit's sources.
pub fn compile_v3(root: &str, revision: &[u8; 32]) -> Vec<u8> {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../programs/v3");
    let zero = format!("pub fn source_hash() -> u64 {{\n    b\"{}\"", byte_literal(&[0u8; 32]));
    let filled = format!("pub fn source_hash() -> u64 {{\n    b\"{}\"", byte_literal(revision));
    let zero_sha = format!("pub fn source_sha256() -> u64 {{\n    b\"{}\"", byte_literal(&[0u8; 32]));
    let filled_sha = format!("pub fn source_sha256() -> u64 {{\n    b\"{}\"", byte_literal(&source_sha256()));
    let mut read = |name: &str| {
        let src = std::fs::read_to_string(format!("{dir}/{name}")).ok()?;
        if name == "ids.rt" {
            assert_eq!(src.matches(&zero).count(), 1, "ids.rt must hold the zero source hash");
            assert_eq!(src.matches(&zero_sha).count(), 1, "ids.rt must hold the zero source sha256");
            return Some(src.replace(&zero, &filled).replace(&zero_sha, &filled_sha));
        }
        Some(src)
    };
    let src = read(root).unwrap_or_else(|| panic!("can't read {dir}/{root}"));
    // No warnings either: rattlec's are likely mistakes (such as a store
    // into the generated code's own heap).
    let warnings = rattlec::warnings_files(root, &src, &mut read);
    assert!(warnings.is_empty(), "{root}: {}", warnings.iter().map(|w| w.render()).collect::<Vec<_>>().join("\n"));
    let out = rattlec::compile_files(root, &src, &mut read, rattlec::Options::default())
        .unwrap_or_else(|e| panic!("{}", e.render()));
    rattlec::elf::write(&out)
}
