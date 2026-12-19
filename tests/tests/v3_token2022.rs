//! Token-2022 launch tokens (docs/SPEC-v3.md, Token-2022 launch tokens):
//! the facts the design relies on, checked against the Token-2022 program
//! LiteSVM ships with, from a plain wallet. A mint with the metadata-pointer
//! extension pointing at itself and its metadata in the mint; the size it
//! takes; the mint authority removed with the metadata kept; the metadata's
//! update authority set or removed; plain transfers between its accounts.

use litesvm::LiteSVM;
use rattle_launchpad_tests::token2022::*;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;


fn send(svm: &mut LiteSVM, ixs: &[Instruction], signers: &[&Keypair]) -> Result<u64, String> {
    svm.expire_blockhash();
    let tx = Transaction::new(signers, Message::new(ixs, Some(&signers[0].pubkey())), svm.latest_blockhash());
    svm.send_transaction(tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
}

fn u64_at(d: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

/// A launch-like mint from a wallet: pointer, mint, metadata, supply minted,
/// mint authority removed. Returns (svm, wallet, mint).
fn launch_like(name: &str, symbol: &str, uri: &str) -> (LiteSVM, Keypair, Keypair, u64) {
    let mut svm = LiteSVM::new().with_mainnet_features();
    let wallet = Keypair::new();
    svm.airdrop(&wallet.pubkey(), 10 * SOL).unwrap();
    let mint = Keypair::new();
    let size = mint_size(name, symbol, uri);
    let lamports = svm.minimum_balance_for_rent_exemption(size);
    let me = wallet.pubkey();
    let cu = send(&mut svm, &[
        create_account(&me, &mint.pubkey(), lamports, MINT_WITH_POINTER as u64, &token_2022()),
        init_metadata_pointer(&mint.pubkey(), &Address::default()),
        init_mint2(&mint.pubkey(), 6, &me),
        init_metadata(&mint.pubkey(), &me, &me, name, symbol, uri),
    ], &[&wallet, &mint]).unwrap();
    (svm, wallet, mint, cu)
}

#[test]
fn a_mint_holds_its_own_metadata_at_the_size_the_spec_gives() {
    for (name, symbol, uri) in [("Rattle Test", "RTEST", "https://example.com/t.json"), ("", "", ""), (&"n".repeat(32) as &str, &"s".repeat(10) as &str, &"u".repeat(200) as &str)] {
        let (mut svm, wallet, mint, cu) = launch_like(name, symbol, uri);
        let a = svm.get_account(&mint.pubkey()).unwrap();
        println!("token-2022 mint with metadata ({} bytes): {cu} compute units", a.data.len());
        assert_eq!(a.data.len(), mint_size(name, symbol, uri), "the size formula");
        assert_eq!(a.lamports, svm.minimum_balance_for_rent_exemption(a.data.len()), "pre-funded exactly");
        // The strings are in the mint, after the fixed part.
        let text = String::from_utf8_lossy(&a.data[MINT_WITH_POINTER..]).to_string();
        assert!(text.contains(name) && text.contains(symbol) && text.contains(uri));
        // The mint authority goes; the metadata stays and can lose its update authority too.
        let me = wallet.pubkey();
        send(&mut svm, &[remove_mint_authority(&mint.pubkey(), &me)], &[&wallet]).unwrap();
        assert_eq!(&svm.get_account(&mint.pubkey()).unwrap().data[0..4], &[0, 0, 0, 0], "no mint authority");
        send(&mut svm, &[update_metadata_authority(&mint.pubkey(), &me, &Address::default())], &[&wallet]).unwrap();
        assert!(send(&mut svm, &[update_metadata_authority(&mint.pubkey(), &me, &me)], &[&wallet]).is_err(), "nobody can change it now");
        assert_eq!(svm.get_account(&mint.pubkey()).unwrap().data.len(), mint_size(name, symbol, uri), "the metadata stays");
    }
}

#[test]
fn plain_transfers_move_these_tokens_between_165_byte_accounts() {
    let (mut svm, wallet, mint, _) = launch_like("Rattle Test", "RTEST", "https://example.com/t.json");
    let me = wallet.pubkey();
    let lamports = svm.minimum_balance_for_rent_exemption(165);
    let (a, b) = (Keypair::new(), Keypair::new());
    for k in [&a, &b] {
        send(&mut svm, &[create_account(&me, &k.pubkey(), lamports, 165, &token_2022()), init_account3(&k.pubkey(), &mint.pubkey(), &me)], &[&wallet, k]).unwrap();
    }
    send(&mut svm, &[mint_to(&mint.pubkey(), &a.pubkey(), &me, 1_000_000)], &[&wallet]).unwrap();
    let cu = send(&mut svm, &[transfer(&a.pubkey(), &b.pubkey(), &me, 400_000)], &[&wallet]).unwrap();
    println!("token-2022 plain transfer: {cu} compute units");
    assert_eq!(u64_at(&svm.get_account(&b.pubkey()).unwrap().data, 64), 400_000);
    assert_eq!(svm.get_account(&a.pubkey()).unwrap().data.len(), 165, "no account extensions needed");
}
