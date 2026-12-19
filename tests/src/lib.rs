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
    compile_v3_for(root, revision, Cluster::Devnet)
}

/// Which cluster's Raydium CPMM a build names. `ids.rt` holds devnet's;
/// a mainnet build swaps in mainnet's program id and create-pool fee
/// receiver and changes nothing else (the launchpad's and the pool's own
/// ids are the deployer's keys, and stay as they are here).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cluster {
    Devnet,
    Mainnet,
}

/// Raydium CPMM's program id and create-pool fee receiver on each cluster
/// (base58), as `ids.rt` names them for devnet; docs/MAINNET-RUNBOOK.md
/// says where the mainnet ones come from.
pub const CPMM_DEVNET: (&str, &str) = ("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb", "3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy");
pub const CPMM_MAINNET: (&str, &str) = ("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8");

impl Cluster {
    /// (program id, create-pool fee receiver) as 32 bytes each.
    pub fn cpmm(self) -> ([u8; 32], [u8; 32]) {
        let (p, f) = match self {
            Cluster::Devnet => CPMM_DEVNET,
            Cluster::Mainnet => CPMM_MAINNET,
        };
        let key = |s: &str| -> [u8; 32] { s.parse::<solana_address::Address>().unwrap().to_bytes() };
        (key(p), key(f))
    }
}

/// `compile_v3` for a cluster: on mainnet, `cpmm_program_id()` and
/// `cpmm_fee_receiver()` in `ids.rt` name mainnet's CPMM. Each devnet
/// value must be in `ids.rt` exactly once.
pub fn compile_v3_for(root: &str, revision: &[u8; 32], cluster: Cluster) -> Vec<u8> {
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
            let mut src = src.replace(&zero, &filled).replace(&zero_sha, &filled_sha);
            if cluster == Cluster::Mainnet {
                let (dev, main) = (Cluster::Devnet.cpmm(), Cluster::Mainnet.cpmm());
                for (d, m) in [(dev.0, main.0), (dev.1, main.1)] {
                    let d = format!("b\"{}\"", byte_literal(&d));
                    assert_eq!(src.matches(&d).count(), 1, "ids.rt must name each devnet CPMM value once");
                    src = src.replace(&d, &format!("b\"{}\"", byte_literal(&m)));
                }
            }
            return Some(src);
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
