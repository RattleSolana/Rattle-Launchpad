//! Accounts dumped from devnet by `tests/fetch-fixtures.sh`.

use solana_account::Account;
use solana_address::Address;
use std::str::FromStr;

/// The program dumped as `name` (an .so file under fixtures/).
pub fn program_path(name: &str) -> String {
    let path = format!("{}/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    assert!(std::path::Path::new(&path).exists(), "missing {path}: run tests/fetch-fixtures.sh");
    path
}

/// The base64 `data` of a `solana account --output json-compact` file, and its owner.
pub fn account(name: &str) -> Account {
    let path = format!("{}/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("missing {path}: run tests/fetch-fixtures.sh"));
    let field = |k: &str| {
        let i = text.find(&format!("\"{k}\":")).unwrap() + k.len() + 3;
        text[i..].trim_start_matches(['[', '"']).split('"').next().unwrap().to_string()
    };
    let lamports = {
        let i = text.find("\"lamports\":").unwrap() + 11;
        text[i..].split([',', '}']).next().unwrap().trim().parse().unwrap()
    };
    Account { lamports, data: base64(&field("data")), owner: Address::from_str(&field("owner")).unwrap(), executable: false, rent_epoch: 0 }
}

fn base64(s: &str) -> Vec<u8> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => panic!("not base64"),
    } as u32;
    let b: Vec<u8> = s.bytes().filter(|&c| c != b'=').collect();
    let mut out = Vec::new();
    for ch in b.chunks(4) {
        let mut n = 0u32;
        for (i, &c) in ch.iter().enumerate() {
            n |= val(c) << (18 - 6 * i);
        }
        for i in 0..ch.len() - 1 {
            out.push((n >> (16 - 8 * i)) as u8);
        }
    }
    out
}

