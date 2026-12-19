//! The mainnet build of v3 differs from the devnet build only in Raydium
//! CPMM's program id and create-pool fee receiver (docs/MAINNET-RUNBOOK.md,
//! "A mainnet ids commit"): every differing byte lies inside one of those
//! constants, and putting devnet's back gives the devnet build exactly.

use rattle_launchpad_tests::{compile_v3_for, Cluster};

fn find_all(hay: &[u8], needle: &[u8; 32]) -> Vec<usize> {
    hay.windows(32).enumerate().filter(|(_, w)| *w == needle).map(|(i, _)| i).collect()
}

#[test]
fn the_mainnet_build_differs_only_in_cpmms_ids() {
    let revision = [7u8; 32];
    let (dev, main) = (Cluster::Devnet.cpmm(), Cluster::Mainnet.cpmm());
    for root in ["launchpad.rt", "pool.rt"] {
        let d = compile_v3_for(root, &revision, Cluster::Devnet);
        let m = compile_v3_for(root, &revision, Cluster::Mainnet);
        assert_eq!(d.len(), m.len(), "{root}: same size");
        // Where devnet's constants are in the devnet build, mainnet's are in
        // the mainnet build, and nowhere else changes.
        let mut spans = Vec::new();
        for (dk, mk) in [(dev.0, main.0), (dev.1, main.1)] {
            let at = find_all(&d, &dk);
            assert_eq!(at, find_all(&m, &mk), "{root}: mainnet's value where devnet's was");
            assert!(find_all(&m, &dk).is_empty(), "{root}: no devnet value left in the mainnet build");
            spans.extend(at.iter().map(|&i| i..i + 32));
        }
        let differing: Vec<usize> = (0..d.len()).filter(|&i| d[i] != m[i]).collect();
        assert!(differing.iter().all(|i| spans.iter().any(|s| s.contains(i))), "{root}: a byte outside CPMM's ids differs");
        // (Both programs carry the constants: the pool compiles ids.rt too.)
        assert!(!differing.is_empty() && !spans.is_empty(), "{root}: the build names CPMM");
        let mut back = m.clone();
        for s in &spans {
            back[s.clone()].copy_from_slice(&d[s.clone()]);
        }
        assert_eq!(back, d, "{root}: devnet's values put back give the devnet build");
        eprintln!("{root}: {} bytes, {} differ, in {} constant(s)", d.len(), differing.len(), spans.len());
    }
}
