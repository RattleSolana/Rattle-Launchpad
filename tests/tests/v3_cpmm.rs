//! Graduation to Raydium CPMM (docs/SPEC-v3.md): the CPMM program and its
//! devnet accounts, dumped by `tests/fetch-fixtures.sh`, in LiteSVM.
//!
//! These check what the launchpad relies on about CPMM itself,
//! with a plain wallet as the pool's creator: that `initialize_v2` runs
//! here, what it costs its creator, where the LP goes, and that the
//! creator fee can be collected.

use litesvm::LiteSVM;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use rattle_launchpad_tests::fixtures;
use std::str::FromStr;

const SOL: u64 = 1_000_000_000;

fn key(s: &str) -> Address {
    Address::from_str(s).unwrap()
}
fn cpmm() -> Address {
    key("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb")
}
fn amm_config() -> Address {
    key("5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy")
}
fn fee_receiver() -> Address {
    key("3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy")
}
fn token_program() -> Address {
    key("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
}
fn ata_program() -> Address {
    key("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
}
fn system_program() -> Address {
    key("11111111111111111111111111111111")
}
fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}
fn ata(owner: &Address, mint: &Address) -> Address {
    pda(&[owner.as_ref(), token_program().as_ref(), mint.as_ref()], &ata_program())
}
fn u64_at(d: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

struct Env {
    svm: LiteSVM,
}

impl Env {
    fn new() -> Env {
        let mut svm = LiteSVM::new().with_mainnet_features();
        svm.add_program_from_file(cpmm(), fixtures::program_path("raydium_cpmm.so")).unwrap();
        svm.set_account(amm_config(), fixtures::account("cpmm_amm_config_0.json")).unwrap();
        svm.set_account(fee_receiver(), fixtures::account("cpmm_create_pool_fee.json")).unwrap();
        Env { svm }
    }

    fn mint(&mut self, decimals: u8) -> Address {
        let key = Address::new_unique();
        let mut d = vec![0u8; 82];
        d[36..44].copy_from_slice(&u64::MAX.to_le_bytes());
        d[44] = decimals;
        d[45] = 1;
        let lamports = self.svm.minimum_balance_for_rent_exemption(82);
        self.svm.set_account(key, Account { lamports, data: d, owner: token_program(), executable: false, rent_epoch: 0 }).unwrap();
        key
    }

    fn token(&mut self, mint: &Address, owner: &Address, amount: u64) -> Address {
        let key = Address::new_unique();
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1;
        let lamports = self.svm.minimum_balance_for_rent_exemption(165);
        self.svm.set_account(key, Account { lamports, data: d, owner: token_program(), executable: false, rent_epoch: 0 }).unwrap();
        key
    }

    fn amount(&self, key: &Address) -> u64 {
        self.svm.get_account(key).map(|a| u64_at(&a.data, 64)).unwrap_or(0)
    }

    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<u64, String> {
        let msg = Message::new(ixs, Some(&signers[0].pubkey()));
        let tx = Transaction::new(signers, msg, self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }
}

/// CPMM's accounts for a pool of `a` and `b` on AmmConfig 0.
struct Pool {
    state: Address,
    authority: Address,
    mint0: Address,
    mint1: Address,
    lp_mint: Address,
    vault0: Address,
    vault1: Address,
    observation: Address,
}

fn pool_of(a: &Address, b: &Address) -> Pool {
    let (mint0, mint1) = if a.as_ref() < b.as_ref() { (*a, *b) } else { (*b, *a) };
    let state = pda(&[b"pool", amm_config().as_ref(), mint0.as_ref(), mint1.as_ref()], &cpmm());
    Pool {
        state,
        authority: pda(&[b"vault_and_lp_mint_auth_seed"], &cpmm()),
        mint0,
        mint1,
        lp_mint: pda(&[b"pool_lp_mint", state.as_ref()], &cpmm()),
        vault0: pda(&[b"pool_vault", state.as_ref(), mint0.as_ref()], &cpmm()),
        vault1: pda(&[b"pool_vault", state.as_ref(), mint1.as_ref()], &cpmm()),
        observation: pda(&[b"observation", state.as_ref()], &cpmm()),
    }
}

/// `initialize_v2(amount0, amount1, open_time, creator_fee_on)`.
fn initialize_v2(p: &Pool, creator: &Address, from0: &Address, from1: &Address, amount0: u64, amount1: u64, creator_fee_on: Option<u8>) -> Instruction {
    let mut data = vec![67, 153, 175, 39, 218, 16, 38, 32];
    data.extend_from_slice(&amount0.to_le_bytes());
    data.extend_from_slice(&amount1.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    match creator_fee_on {
        None => data.push(0),
        Some(v) => data.extend_from_slice(&[1, v]),
    }
    let w = |k: Address| AccountMeta::new(k, false);
    let r = |k: Address| AccountMeta::new_readonly(k, false);
    Instruction {
        program_id: cpmm(),
        accounts: vec![
            AccountMeta::new(*creator, true),
            r(amm_config()),
            r(p.authority),
            w(p.state),
            r(p.mint0),
            r(p.mint1),
            w(p.lp_mint),
            w(*from0),
            w(*from1),
            w(ata(creator, &p.lp_mint)),
            w(p.vault0),
            w(p.vault1),
            w(fee_receiver()),
            w(p.observation),
            r(token_program()),
            r(token_program()),
            r(token_program()),
            r(ata_program()),
            r(system_program()),
        ],
        data,
    }
}

#[test]
fn cpmm_initializes_a_pool_from_a_wallet() {
    let mut env = Env::new();
    let creator = Keypair::new();
    env.svm.airdrop(&creator.pubkey(), 10 * SOL).unwrap();
    let (a, b) = (env.mint(6), env.mint(9));
    let p = pool_of(&a, &b);
    let (amount_a, amount_b) = (2_940_000_000u64, 209_066_666_650_000u64);
    let ta = env.token(&a, &creator.pubkey(), amount_a);
    let tb = env.token(&b, &creator.pubkey(), amount_b);
    let (from0, from1, amount0, amount1) = if p.mint0 == a { (ta, tb, amount_a, amount_b) } else { (tb, ta, amount_b, amount_a) };
    let before = env.svm.get_balance(&creator.pubkey()).unwrap();
    let fee_before = env.svm.get_balance(&fee_receiver()).unwrap();
    let cu = env.send(&[initialize_v2(&p, &creator.pubkey(), &from0, &from1, amount0, amount1, Some(0))], &[&creator]).unwrap();
    let cost = before - env.svm.get_balance(&creator.pubkey()).unwrap();
    let fee = env.svm.get_balance(&fee_receiver()).unwrap() - fee_before;
    let lp = env.amount(&ata(&creator.pubkey(), &p.lp_mint));
    println!("cpmm initialize_v2: {cu} compute units; the creator paid {cost} lamports, {fee} of it the create-pool fee; LP {lp}");
    assert_eq!(env.amount(&p.vault0), amount0, "vault 0 holds the amount");
    assert_eq!(env.amount(&p.vault1), amount1, "vault 1 holds the amount");
    assert_eq!(env.amount(&from0) + env.amount(&from1), 0, "both amounts moved");
    assert_eq!(fee, 150_000_000, "the create-pool fee (AmmConfig 0)");
    assert!(lp > 0, "LP minted to the creator's associated account");
}

/// `swap_base_input(amount_in, minimum_out)`, from `input` (of `mint_in`) to `output`.
fn swap(p: &Pool, payer: &Address, input: &Address, output: &Address, mint_in: &Address, amount_in: u64) -> Instruction {
    let (vin, vout, mint_out) = if *mint_in == p.mint0 { (p.vault0, p.vault1, p.mint1) } else { (p.vault1, p.vault0, p.mint0) };
    let mut data = vec![143, 190, 90, 218, 196, 30, 51, 222];
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    let w = |k: Address| AccountMeta::new(k, false);
    let r = |k: Address| AccountMeta::new_readonly(k, false);
    Instruction {
        program_id: cpmm(),
        accounts: vec![
            AccountMeta::new_readonly(*payer, true),
            r(p.authority),
            r(amm_config()),
            w(p.state),
            w(*input),
            w(*output),
            w(vin),
            w(vout),
            r(token_program()),
            r(token_program()),
            r(*mint_in),
            r(mint_out),
            w(p.observation),
        ],
        data,
    }
}

/// `collect_creator_fee()`, signed by the pool's creator, into its associated accounts.
fn collect_creator_fee(p: &Pool, creator: &Address) -> Instruction {
    let w = |k: Address| AccountMeta::new(k, false);
    let r = |k: Address| AccountMeta::new_readonly(k, false);
    let share = pda(&[b"creator_fee_share", creator.as_ref(), amm_config().as_ref()], &cpmm());
    Instruction {
        program_id: cpmm(),
        accounts: vec![
            AccountMeta::new(*creator, true),
            r(p.authority),
            w(p.state),
            r(amm_config()),
            w(p.vault0),
            w(p.vault1),
            r(p.mint0),
            r(p.mint1),
            w(ata(creator, &p.mint0)),
            w(ata(creator, &p.mint1)),
            r(token_program()),
            r(token_program()),
            r(ata_program()),
            r(system_program()),
            r(share),
        ],
        data: vec![20, 22, 86, 123, 198, 28, 219, 132],
    }
}

#[test]
fn cpmm_pays_its_creator_fee_to_the_pool_creator() {
    let mut env = Env::new();
    let creator = Keypair::new();
    env.svm.airdrop(&creator.pubkey(), 10 * SOL).unwrap();
    let (a, b) = (env.mint(6), env.mint(9));
    let p = pool_of(&a, &b);
    let t0 = env.token(&p.mint0, &creator.pubkey(), 1_000_000_000_000);
    let t1 = env.token(&p.mint1, &creator.pubkey(), 1_000_000_000_000);
    env.send(&[initialize_v2(&p, &creator.pubkey(), &t0, &t1, 1_000_000_000_000, 1_000_000_000_000, Some(0))], &[&creator]).unwrap();
    // A pool opens after its creation time: swaps wait for the clock (a
    // second here, as on chain).
    let mut clock = env.svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp += 10;
    clock.slot += 25;
    env.svm.set_sysvar(&clock);
    // A trader swaps both ways.
    let trader = Keypair::new();
    env.svm.airdrop(&trader.pubkey(), 10 * SOL).unwrap();
    let u0 = env.token(&p.mint0, &trader.pubkey(), 100_000_000_000);
    let u1 = env.token(&p.mint1, &trader.pubkey(), 100_000_000_000);
    let cu = env.send(&[swap(&p, &trader.pubkey(), &u0, &u1, &p.mint0, 10_000_000_000)], &[&trader]).unwrap();
    env.send(&[swap(&p, &trader.pubkey(), &u1, &u0, &p.mint1, 10_000_000_000)], &[&trader]).unwrap();
    println!("cpmm swap: {cu} compute units");
    // Only the creator collects, into its associated accounts.
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    let mut steal = collect_creator_fee(&p, &creator.pubkey());
    steal.accounts[0] = AccountMeta::new(stranger.pubkey(), true);
    assert!(env.send(&[steal], &[&stranger]).is_err(), "only the pool's creator collects");
    let cu = env.send(&[collect_creator_fee(&p, &creator.pubkey())], &[&creator]).unwrap();
    let (f0, f1) = (env.amount(&ata(&creator.pubkey(), &p.mint0)), env.amount(&ata(&creator.pubkey(), &p.mint1)));
    println!("cpmm collect_creator_fee: {cu} compute units; collected {f0} and {f1}");
    // 0.25% of each 10,000,000,000 swap's input.
    assert!(f0 > 0 && f1 > 0, "the creator fee accrued in both tokens");
    assert!(f0.abs_diff(25_000_000) <= 1 && f1.abs_diff(25_000_000) <= 1, "0.25% of the input: {f0} {f1}");
}

#[test]
/// What claim_cpmm_fees relies on: CPMM pays the creator fee only into the
/// creator's associated accounts, and its 15th account must be the creator
/// fee share address ("creator_fee_share", creator, AmmConfig).
fn cpmm_collects_only_into_associated_accounts() {
    let mut env = Env::new();
    let creator = Keypair::new();
    env.svm.airdrop(&creator.pubkey(), 10 * SOL).unwrap();
    let (a, b) = (env.mint(6), env.mint(9));
    let p = pool_of(&a, &b);
    let t0 = env.token(&p.mint0, &creator.pubkey(), 1_000_000_000_000);
    let t1 = env.token(&p.mint1, &creator.pubkey(), 1_000_000_000_000);
    env.send(&[initialize_v2(&p, &creator.pubkey(), &t0, &t1, 1_000_000_000_000, 1_000_000_000_000, Some(0))], &[&creator]).unwrap();
    let mut clock = env.svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp += 10;
    env.svm.set_sysvar(&clock);
    let trader = Keypair::new();
    env.svm.airdrop(&trader.pubkey(), 10 * SOL).unwrap();
    let u0 = env.token(&p.mint0, &trader.pubkey(), 100_000_000_000);
    let u1 = env.token(&p.mint1, &trader.pubkey(), 100_000_000_000);
    env.send(&[swap(&p, &trader.pubkey(), &u0, &u1, &p.mint0, 10_000_000_000)], &[&trader]).unwrap();
    // Plain (non-associated) token accounts of the creator's.
    let n0 = env.token(&p.mint0, &creator.pubkey(), 0);
    let n1 = env.token(&p.mint1, &creator.pubkey(), 0);
    let mut ix = collect_creator_fee(&p, &creator.pubkey());
    ix.accounts[8].pubkey = n0;
    ix.accounts[9].pubkey = n1;
    assert!(env.send(&[ix], &[&creator]).unwrap_err().contains("Custom(3014)"), "AccountNotAssociatedTokenAccount");
    // A random 15th account.
    let mut ix = collect_creator_fee(&p, &creator.pubkey());
    ix.accounts[14].pubkey = Address::new_unique();
    assert!(env.send(&[ix], &[&creator]).unwrap_err().contains("Custom(2006)"), "ConstraintSeeds on the fee share");
    let mut ix = collect_creator_fee(&p, &creator.pubkey());
    ix.accounts.truncate(14);
    assert!(env.send(&[ix], &[&creator]).unwrap_err().contains("Custom(3005)"), "the fee share is required");
    env.send(&[collect_creator_fee(&p, &creator.pubkey())], &[&creator]).unwrap();
}

/// What Token-2022 launches rely on: CPMM takes a Token-2022 mint with the
/// metadata pointer and metadata in it (and its mint authority removed),
/// with Token-2022 as that side's token program.
#[test]
fn cpmm_takes_a_token_2022_mint_with_metadata() {
    use rattle_launchpad_tests::token2022 as t22;
    let mut env = Env::new();
    let creator = Keypair::new();
    env.svm.airdrop(&creator.pubkey(), 10 * SOL).unwrap();
    let me = creator.pubkey();
    // The Token-2022 mint, as a launch would make it, and an account with the supply.
    let mint = Keypair::new();
    let (name, symbol, uri) = ("Rattle Test", "RTEST", "https://example.com/t.json");
    let lamports = env.svm.minimum_balance_for_rent_exemption(t22::mint_size(name, symbol, uri));
    let holder = Keypair::new();
    let acc_rent = env.svm.minimum_balance_for_rent_exemption(165);
    env.send(&[
        t22::create_account(&me, &mint.pubkey(), lamports, t22::MINT_WITH_POINTER as u64, &t22::token_2022()),
        t22::init_metadata_pointer(&mint.pubkey(), &Address::default()),
        t22::init_mint2(&mint.pubkey(), 6, &me),
        t22::init_metadata(&mint.pubkey(), &me, &me, name, symbol, uri),
        t22::create_account(&me, &holder.pubkey(), acc_rent, 165, &t22::token_2022()),
        t22::init_account3(&holder.pubkey(), &mint.pubkey(), &me),
        t22::mint_to(&mint.pubkey(), &holder.pubkey(), &me, 1_000_000_000_000),
        t22::remove_mint_authority(&mint.pubkey(), &me),
    ], &[&creator, &mint, &holder]).unwrap();
    let quote = env.mint(6);
    let tq = env.token(&quote, &me, 1_000_000_000_000);
    let p = pool_of(&mint.pubkey(), &quote);
    let (from0, from1) = if p.mint0 == quote { (tq, holder.pubkey()) } else { (holder.pubkey(), tq) };
    let mut ix = initialize_v2(&p, &me, &from0, &from1, 1_000_000_000_000, 1_000_000_000_000, Some(0));
    // That side's token program, and its vault (an associated-style PDA, the same seeds).
    let side = if p.mint0 == mint.pubkey() { 15 } else { 16 };
    ix.accounts[side] = AccountMeta::new_readonly(t22::token_2022(), false);
    env.send(&[ix], &[&creator]).unwrap();
    let vault = if p.mint0 == mint.pubkey() { p.vault0 } else { p.vault1 };
    let v = env.svm.get_account(&vault).unwrap();
    assert_eq!(v.owner, t22::token_2022(), "the Token-2022 side's vault is a Token-2022 account");
    assert_eq!(u64_at(&v.data, 64), 1_000_000_000_000);
}
