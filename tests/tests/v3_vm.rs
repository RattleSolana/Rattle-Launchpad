//! Launchpad v3 and its pool in Solana's VM (litesvm, mainnet features),
//! with the real SPL Token and Token Metadata programs: every instruction
//! is checked against the reference model in src/model.rs, over random
//! configs and random trading, and then attacked.
//!
//! The Token Metadata program isn't in this repository: fetch it from devnet
//! first with `./fetch-fixtures.sh` (needs the Solana CLI). `V3_VM_CASES`
//! sets the number of random launches (default 12).

use litesvm::LiteSVM;
use rattle_launchpad_tests::{compile_v3_for, Cluster, CPMM_DEVNET, CPMM_MAINNET};
use rattle_launchpad_tests::fixtures;
use rattle_launchpad_tests::gen::*;
use rattle_launchpad_tests::model::{self, Config, ConfigParams, FeeMode, Kind};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::str::FromStr;
use std::sync::OnceLock;

const SOL: u64 = 1_000_000_000;
const CURVE_SIZE: usize = 384;
/// The curve's pool address, once graduated.
const CURVE_POOL: usize = 248;
const BURN_LP_BIT: u64 = 128;
/// Frozen program revision ccd7b02677f80a9223f99686abb0cf4844f0d2b0, padded to 32 bytes.
const SOURCE_HASH: [u8; 32] = [
    0xcc, 0xd7, 0xb0, 0x26, 0x77, 0xf8, 0x0a, 0x92, 0x23, 0xf9, 0x96, 0x86, 0xab, 0xb0, 0xcf, 0x48,
    0x44, 0xf0, 0xd2, 0xb0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
];

// Error codes (programs/v3/cpi.rt).
const WRONG_ACCOUNT_COUNT: u32 = 2;
const NOT_OWNED: u32 = 4;
const NOT_SIGNER: u32 = 5;
const ALREADY_INITIALIZED: u32 = 8;
const WRONG_OWNER: u32 = 11;
const SLIPPAGE: u32 = 13;
const SOLD_OUT: u32 = 14;
const NOT_SOLD_OUT: u32 = 24;
const ALREADY_GRADUATED: u32 = 25;
const NOT_GRADUATED: u32 = 27;
const NOTHING_TO_CLAIM: u32 = 28;
const LOCKED: u32 = 29;
const BAD_PARAMS: u32 = 18;
const WRONG_CONFIG: u32 = 19;
const WRONG_PROGRAM: u32 = 20;

fn cases() -> u64 {
    std::env::var("V3_VM_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(12)
}

// --------------------------------------------------------------- programs

fn launchpad_id() -> Address {
    Address::from_str("GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz").unwrap()
}

fn pool_id() -> Address {
    Address::from_str("9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg").unwrap()
}

fn system_program() -> Address {
    Address::from_str("11111111111111111111111111111111").unwrap()
}

fn token_program() -> Address {
    Address::from_str("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").unwrap()
}

/// Wrapped SOL's mint: SPL Token treats its accounts as native (their
/// balance is their lamports above the rent reserve).
fn native_mint() -> Address {
    Address::from_str("So11111111111111111111111111111111111111112").unwrap()
}

fn token_2022() -> Address {
    Address::from_str("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").unwrap()
}

fn metadata_program() -> Address {
    Address::from_str("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s").unwrap()
}

thread_local! {
    /// Which cluster's Raydium CPMM the programs name and the tests load
    /// (`on_mainnet`); devnet unless a test says otherwise.
    static CLUSTER: std::cell::Cell<Cluster> = const { std::cell::Cell::new(Cluster::Devnet) };
}

/// Runs `f` with the mainnet build of both programs and Raydium CPMM's
/// mainnet program and accounts (tests/fetch-fixtures.sh).
fn on_mainnet(f: fn()) {
    CLUSTER.with(|c| c.set(Cluster::Mainnet));
    f();
    CLUSTER.with(|c| c.set(Cluster::Devnet));
}

fn cluster() -> Cluster {
    CLUSTER.with(|c| c.get())
}

fn programs() -> &'static (Vec<u8>, Vec<u8>) {
    static DEVNET: OnceLock<(Vec<u8>, Vec<u8>)> = OnceLock::new();
    static MAINNET: OnceLock<(Vec<u8>, Vec<u8>)> = OnceLock::new();
    let c = cluster();
    let build = move || (compile_v3_for("launchpad.rt", &SOURCE_HASH, c), compile_v3_for("pool.rt", &SOURCE_HASH, c));
    match c {
        Cluster::Devnet => DEVNET.get_or_init(build),
        Cluster::Mainnet => MAINNET.get_or_init(build),
    }
}

/// All devnet VM tests run the byte-for-byte release pair. Changing the
/// program revision requires reviewing the new digests with the operator.
#[test]
fn devnet_vm_uses_the_frozen_release() {
    use sha2::{Digest, Sha256};
    let (launchpad, pool) = programs();
    assert_eq!(launchpad.len(), 188_760);
    assert_eq!(pool.len(), 108_840);
    assert_eq!(
        format!("{:x}", Sha256::digest(launchpad)),
        "bca1a91935b3f2649fd741b7b457e882399b8e7e6018cab6f34238f5407ae643"
    );
    assert_eq!(
        format!("{:x}", Sha256::digest(pool)),
        "413d4fc3c3d1be170ba8b5dd1111d19346676abb5d163e33158ac4fbf6ad1969"
    );
}

// -------------------------------------------------------------- addresses

fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}

fn config_address(partner: &Address, id: u64) -> Address {
    pda(&[b"config", partner.as_ref(), &id.to_le_bytes()], &launchpad_id())
}

fn metadata_address(mint: &Address) -> Address {
    pda(&[b"metadata", metadata_program().as_ref(), mint.as_ref()], &metadata_program())
}

/// A launch's accounts.
#[derive(Clone, Copy, Debug)]
struct Launch {
    curve: Address,
    config: Address,
    creator: Address,
    mint: Address,
    authority: Address,
    base_vault: Address,
    quote_vault: Address,
}

impl Launch {
    fn new(curve: Address, config: Address, creator: Address) -> Launch {
        let p = launchpad_id();
        Launch {
            curve,
            config,
            creator,
            mint: pda(&[b"mint", curve.as_ref()], &p),
            authority: pda(&[b"authority", curve.as_ref()], &p),
            base_vault: pda(&[b"base", curve.as_ref()], &p),
            quote_vault: pda(&[b"quote", curve.as_ref()], &p),
        }
    }

    fn pool(&self) -> PoolKeys {
        let p = pool_id();
        let pool = pda(&[b"pool", self.mint.as_ref()], &p);
        PoolKeys {
            pool,
            authority: pda(&[b"authority", pool.as_ref()], &p),
            base_vault: pda(&[b"base", pool.as_ref()], &p),
            quote_vault: pda(&[b"quote", pool.as_ref()], &p),
            creator_position: pda(&[b"locked-creator", pool.as_ref()], &p),
            platform_position: pda(&[b"locked-platform", pool.as_ref()], &p),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct PoolKeys {
    pool: Address,
    authority: Address,
    base_vault: Address,
    quote_vault: Address,
    creator_position: Address,
    platform_position: Address,
}

fn position_address(pool: &Address, owner: &Address) -> Address {
    pda(&[b"position", pool.as_ref(), owner.as_ref()], &pool_id())
}

// ------------------------------------------------------------ data layout

fn words(tag: u64, rest: &[u64]) -> Vec<u8> {
    let mut d = tag.to_le_bytes().to_vec();
    for w in rest {
        d.extend_from_slice(&w.to_le_bytes());
    }
    d
}

fn config_data(id: u64, recipient: &Address, leftover: &Address, p: &ConfigParams) -> Vec<u8> {
    let mut d = words(0, &[id]);
    d.extend_from_slice(recipient.as_ref());
    d.extend_from_slice(leftover.as_ref());
    for w in p.numbers() {
        d.extend_from_slice(&w.to_le_bytes());
    }
    d.extend_from_slice(&(p.segments.len() as u64).to_le_bytes());
    for &(end, vq, vt) in &p.segments {
        for w in [end, vq, vt] {
            d.extend_from_slice(&w.to_le_bytes());
        }
    }
    d
}

fn field(v: &[u8], n: usize) -> Vec<u8> {
    let mut f = vec![0u8; n];
    f[..v.len()].copy_from_slice(v);
    f
}

fn launch_data(name: &str, symbol: &str, uri: &str) -> Vec<u8> {
    let mut d = words(1, &[name.len() as u64, symbol.len() as u64, uri.len() as u64]);
    d.extend_from_slice(&field(name.as_bytes(), 32));
    d.extend_from_slice(&field(symbol.as_bytes(), 16));
    d.extend_from_slice(&field(uri.as_bytes(), 200));
    assert_eq!(d.len(), 280);
    d
}

fn u64_at(d: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

/// A curve as read back from chain, in the model's terms.
fn read_curve(d: &[u8]) -> model::Curve {
    model::Curve {
        sold: u64_at(d, 136),
        reserve: u64_at(d, 144),
        creator_fees: u64_at(d, 152),
        platform_fees: u64_at(d, 160),
        state: u64_at(d, 168),
        launch_slot: u64_at(d, 176),
        vol: u64_at(d, 184),
        vol_slot: u64_at(d, 192),
        graduation_slot: u64_at(d, 200),
        vest_claimed: u64_at(d, 208),
        creator_base_fees: u64_at(d, 280),
        platform_base_fees: u64_at(d, 288),
        holder_acc: (u64_at(d, 336) as u128) << 64 | u64_at(d, 328) as u128,
        holder_staked: u64_at(d, 344),
        holder_fees: u64_at(d, 352),
        holder_inactive: u64_at(d, 368),
        sold_out_slot: u64_at(d, 376),
    }
}

fn read_pool(d: &[u8]) -> model::Pool {
    model::Pool {
        quote: u64_at(d, 168),
        base: u64_at(d, 176),
        shares: u64_at(d, 184),
        fee_bps: u64_at(d, 192),
        acc: (u64_at(d, 208) as u128) << 64 | u64_at(d, 200) as u128,
        fees_owed: u64_at(d, 216),
    }
}

fn read_position(d: &[u8]) -> model::Position {
    model::Position {
        shares: u64_at(d, 72),
        snapshot: (u64_at(d, 88) as u128) << 64 | u64_at(d, 80) as u128,
        pending: u64_at(d, 96),
        locked: u64_at(d, 104) != 0,
    }
}

/// The custom error code a failed transaction returned, if any.
fn code(r: &Result<Vec<String>, String>) -> Option<u32> {
    let e = r.as_ref().err()?;
    let at = e.find("Custom(")? + 7;
    e[at..].split(')').next()?.parse().ok()
}

fn expect_code(r: Result<Vec<String>, String>, want: u32, what: &str) {
    assert_eq!(code(&r), Some(want), "{what}: {r:?}");
}

// ------------------------------------------------------------ environment

struct Env {
    svm: LiteSVM,
    partner: Keypair,
    recipient: Keypair,
    leftover: Keypair,
    quote_mint: Address,
    next_id: u64,
}

impl Env {
    fn new() -> Env {
        Env::with_quote(Address::new_unique(), 6)
    }

    /// Quoted in wrapped SOL.
    fn native() -> Env {
        Env::with_quote(native_mint(), 9)
    }

    fn with_quote(quote_mint: Address, decimals: u8) -> Env {
        let mut svm = LiteSVM::new().with_mainnet_features();
        let (launchpad, pool) = programs();
        svm.add_program(launchpad_id(), launchpad).unwrap();
        svm.add_program(pool_id(), pool).unwrap();
        let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/mpl_token_metadata.so");
        assert!(std::path::Path::new(fixture).exists(), "missing {fixture}: run tests/fetch-fixtures.sh");
        svm.add_program_from_file(metadata_program(), fixture).unwrap();
        // Raydium CPMM, its AmmConfig 0 and create-pool fee receiver, from
        // the cluster the programs were built for.
        let suffix = if cluster() == Cluster::Mainnet { "_mainnet" } else { "" };
        svm.add_program_from_file(cpmm_id(), fixtures::program_path(&format!("raydium_cpmm{suffix}.so"))).unwrap();
        svm.set_account(amm_config_address(0), fixtures::account(&format!("cpmm_amm_config_0{suffix}.json"))).unwrap();
        svm.set_account(cpmm_fee_receiver(), fixtures::account(&format!("cpmm_create_pool_fee{suffix}.json"))).unwrap();
        let partner = Keypair::new();
        let recipient = Keypair::new();
        let leftover = Keypair::new();
        for k in [&partner, &recipient, &leftover] {
            svm.airdrop(&k.pubkey(), 100 * SOL).unwrap();
        }
        let mut env = Env { svm, partner, recipient, leftover, quote_mint, next_id: 0 };
        env.set_mint(&quote_mint, decimals, token_program());
        env
    }

    fn set_mint(&mut self, key: &Address, decimals: u8, owner: Address) {
        let mut d = vec![0u8; 82];
        d[36..44].copy_from_slice(&u64::MAX.to_le_bytes());
        d[44] = decimals;
        d[45] = 1;
        let lamports = self.svm.minimum_balance_for_rent_exemption(82);
        self.svm.set_account(*key, Account { lamports, data: d, owner, executable: false, rent_epoch: 0 }).unwrap();
    }

    /// A token account of `mint` for `owner` holding `amount`, at a new address.
    fn token_account(&mut self, mint: &Address, owner: &Address, amount: u64) -> Address {
        let key = Address::new_unique();
        self.set_token(&key, mint, owner, amount);
        key
    }

    fn set_token(&mut self, key: &Address, mint: &Address, owner: &Address, amount: u64) {
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1;
        let mut lamports = self.svm.minimum_balance_for_rent_exemption(165);
        if *mint == native_mint() {
            // A native account: is_native = Some(rent reserve), and the
            // balance is held as lamports on top of the reserve.
            d[109..113].copy_from_slice(&1u32.to_le_bytes());
            d[113..121].copy_from_slice(&lamports.to_le_bytes());
            lamports += amount;
        }
        self.svm.set_account(*key, Account { lamports, data: d, owner: token_program(), executable: false, rent_epoch: 0 }).unwrap();
    }

    fn amount(&self, key: &Address) -> u64 {
        self.svm.get_account(key).map(|a| u64_at(&a.data, 64)).unwrap_or(0)
    }

    fn data(&self, key: &Address) -> Vec<u8> {
        self.svm.get_account(key).map(|a| a.data).unwrap_or_default()
    }

    fn slot(&self) -> u64 {
        self.svm.get_sysvar::<solana_clock::Clock>().slot
    }

    fn warp(&mut self, slots: u64) {
        let s = self.slot();
        self.svm.warp_to_slot(s + slots);
    }

    fn user(&mut self) -> Keypair {
        let kp = Keypair::new();
        self.svm.airdrop(&kp.pubkey(), 100 * SOL).unwrap();
        kp
    }

    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<Vec<String>, String> {
        self.svm.expire_blockhash();
        let mut all = vec![compute_limit(1_400_000)];
        all.extend_from_slice(ixs);
        let tx = Transaction::new(signers, Message::new(&all, Some(&signers[0].pubkey())), self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map(|m| m.logs).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }

    // ------------------------------------------------------- launchpad

    fn config_ix(&self, partner: &Address, id: u64, p: &ConfigParams, quote_mint: &Address) -> Instruction {
        ix(launchpad_id(), config_data(id, &self.recipient.pubkey(), &self.leftover.pubkey(), p), vec![
            AccountMeta::new(config_address(partner, id), false),
            AccountMeta::new(*partner, true),
            AccountMeta::new_readonly(*quote_mint, false),
            AccountMeta::new_readonly(system_program(), false),
        ])
    }

    fn try_config(&mut self, p: &ConfigParams) -> (Address, Result<Vec<String>, String>) {
        let id = self.next_id;
        self.next_id += 1;
        let partner = self.partner.insecure_clone();
        let ix = self.config_ix(&partner.pubkey(), id, p, &self.quote_mint.clone());
        (config_address(&partner.pubkey(), id), self.send(&[ix], &[&partner]))
    }

    fn config(&mut self, p: &ConfigParams) -> Address {
        let (c, r) = self.try_config(p);
        r.unwrap();
        c
    }

    fn launch_ix(&self, l: &Launch, policy: u64) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(l.curve, true),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new(l.creator, true),
            AccountMeta::new(l.mint, false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new(l.base_vault, false),
            AccountMeta::new(l.quote_vault, false),
            AccountMeta::new_readonly(self.quote_mint, false),
            AccountMeta::new(metadata_address(&l.mint), false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(token_program(), false),
            AccountMeta::new_readonly(metadata_program(), false),
        ];
        if policy == 2 {
            accounts.push(AccountMeta::new_readonly(self.partner.pubkey(), false));
        }
        ix(launchpad_id(), launch_data("Rattle Test", "RTEST", "https://example.com/t.json"), accounts)
    }

    /// A blank curve account of the launchpad's, as a client's
    /// CreateAccount would make it.
    fn blank_curve(&mut self) -> Keypair {
        let curve = Keypair::new();
        let lamports = self.svm.minimum_balance_for_rent_exemption(CURVE_SIZE);
        self.svm
            .set_account(curve.pubkey(), Account { lamports, data: vec![0; CURVE_SIZE], owner: launchpad_id(), executable: false, rent_epoch: 0 })
            .unwrap();
        curve
    }

    fn try_launch(&mut self, config: &Address, creator: &Keypair, policy: u64) -> (Launch, Result<Vec<String>, String>) {
        let curve = self.blank_curve();
        let l = Launch::new(curve.pubkey(), *config, creator.pubkey());
        let ix = self.launch_ix(&l, policy);
        let r = self.send(&[ix], &[creator, &curve]);
        (l, r)
    }

    fn launch(&mut self, config: &Address, creator: &Keypair, policy: u64) -> Launch {
        let (l, r) = self.try_launch(config, creator, policy);
        r.unwrap();
        l
    }

    fn trade_ix(&self, l: &Launch, kind: Kind, trader: &Trader, a: u64, b: u64, referrer: Option<Address>) -> Instruction {
        let tag = match kind {
            Kind::BuyExactIn => 2,
            Kind::BuyExactOut => 3,
            Kind::SellExactIn => 4,
            Kind::SellExactOut => 5,
        };
        let mut accounts = vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new_readonly(trader.kp.pubkey(), true),
            AccountMeta::new(trader.quote, false),
            AccountMeta::new(trader.base, false),
            AccountMeta::new(l.base_vault, false),
            AccountMeta::new(l.quote_vault, false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ];
        if let Some(r) = referrer {
            accounts.push(AccountMeta::new(r, false));
        }
        ix(launchpad_id(), words(tag, &[a, b]), accounts)
    }

    fn trader(&mut self, l: &Launch, quote: u64) -> Trader {
        let kp = self.user();
        let q = self.quote_mint;
        let quote = self.token_account(&q, &kp.pubkey(), quote);
        let base = self.token_account(&l.mint, &kp.pubkey(), 0);
        Trader { kp, quote, base }
    }

    fn trade(&mut self, l: &Launch, kind: Kind, t: &Trader, a: u64, b: u64, referrer: Option<Address>) -> Result<Vec<String>, String> {
        let ix = self.trade_ix(l, kind, t, a, b, referrer);
        let kp = t.kp.insecure_clone();
        self.send(&[ix], &[&kp])
    }

    fn claim_ix(&self, l: &Launch, tag: u64, who: &Address, to: &Address) -> Instruction {
        ix(launchpad_id(), words(tag, &[]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new_readonly(*who, true),
            AccountMeta::new(*to, false),
            AccountMeta::new(l.quote_vault, false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    /// claim_creator_base_fees (10) or claim_platform_base_fees (11).
    fn base_claim_ix(&self, l: &Launch, tag: u64, who: &Address, to: &Address) -> Instruction {
        let mut i = self.vest_ix(l, who, to);
        i.data = words(tag, &[]);
        i
    }

    fn vest_ix(&self, l: &Launch, who: &Address, to: &Address) -> Instruction {
        ix(launchpad_id(), words(9, &[]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new_readonly(*who, true),
            AccountMeta::new(*to, false),
            AccountMeta::new(l.base_vault, false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn transfer_ix(&self, l: &Launch, from: &Address, to: &Address) -> Instruction {
        ix(launchpad_id(), words(19, &[]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(*from, true),
            AccountMeta::new_readonly(*to, true),
        ])
    }

    fn graduate_ix(&self, l: &Launch, payer: &Address, leftover_account: &Address) -> Instruction {
        let p = l.pool();
        ix(launchpad_id(), words(8, &[]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new(*payer, true),
            AccountMeta::new_readonly(l.mint, false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new(l.base_vault, false),
            AccountMeta::new(l.quote_vault, false),
            AccountMeta::new_readonly(self.quote_mint, false),
            AccountMeta::new(*leftover_account, false),
            AccountMeta::new_readonly(token_program(), false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(pool_id(), false),
            AccountMeta::new(p.pool, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new(p.base_vault, false),
            AccountMeta::new(p.quote_vault, false),
            AccountMeta::new(p.creator_position, false),
            AccountMeta::new(p.platform_position, false),
        ])
    }

    fn curve(&self, l: &Launch) -> model::Curve {
        read_curve(&self.data(&l.curve))
    }

    // ------------------------------------------------------------ pool

    fn swap_ix(&self, l: &Launch, t: &Trader, side: u64, amount: u64, min_out: u64) -> Instruction {
        let p = l.pool();
        let lp_on = self.svm.get_account(&p.pool).is_some_and(|a| a.data.len() > 249 && a.data[249] != 0);
        let mut i = self.swap_ix_without_lp(l, t, side, amount, min_out);
        if lp_on {
            i.accounts.push(AccountMeta::new(pda(&[b"lp-state", p.pool.as_ref()], &pool_id()), false));
        }
        i
    }

    fn swap_ix_without_lp(&self, l: &Launch, t: &Trader, side: u64, amount: u64, min_out: u64) -> Instruction {
        let p = l.pool();
        ix(pool_id(), words(1, &[side, amount, min_out]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new(p.base_vault, false),
            AccountMeta::new(p.quote_vault, false),
            AccountMeta::new_readonly(t.kp.pubkey(), true),
            AccountMeta::new(t.quote, false),
            AccountMeta::new(t.base, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn add_ix(&self, l: &Launch, t: &Trader, max_quote: u64, max_base: u64, min_shares: u64) -> Instruction {
        let p = l.pool();
        ix(pool_id(), words(2, &[max_quote, max_base, min_shares]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(position_address(&p.pool, &t.kp.pubkey()), false),
            AccountMeta::new(t.kp.pubkey(), true),
            AccountMeta::new(t.quote, false),
            AccountMeta::new(t.base, false),
            AccountMeta::new(p.base_vault, false),
            AccountMeta::new(p.quote_vault, false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn remove_ix(&self, l: &Launch, position: &Address, t: &Trader, shares: u64, min_quote: u64, min_base: u64) -> Instruction {
        let p = l.pool();
        ix(pool_id(), words(3, &[shares, min_quote, min_base]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(*position, false),
            AccountMeta::new_readonly(t.kp.pubkey(), true),
            AccountMeta::new(t.quote, false),
            AccountMeta::new(t.base, false),
            AccountMeta::new(p.base_vault, false),
            AccountMeta::new(p.quote_vault, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn pool_claim_ix(&self, l: &Launch, position: &Address, owner: &Address, to: &Address) -> Instruction {
        let p = l.pool();
        ix(pool_id(), words(4, &[]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(*position, false),
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(*to, false),
            AccountMeta::new(p.quote_vault, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }
}

struct Trader {
    kp: Keypair,
    quote: Address,
    base: Address,
}

fn ix(program_id: Address, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program_id, accounts, data }
}

fn compute_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    ix(Address::from_str("ComputeBudget111111111111111111111111111111").unwrap(), data, vec![])
}

/// A simple config: two segments, a linear anti-sniper fee, a dynamic fee,
/// creator and referral shares, vesting and a leftover.
fn simple_params() -> ConfigParams {
    let segments = vec![(400_000_000_000_000, 20_000_000_000, 1_000_000_000_000_000), (700_000_000_000_000, 60_000_000_000, 1_200_000_000_000_000)];
    let mut p = ConfigParams {
        token_decimals: 6,
        total_supply: 0,
        vest_amount: 50_000_000_000_000,
        vest_cliff: 100,
        vest_duration: 1_000,
        migration_fee_bps: 200,
        migration_creator_bps: 5_000,
        lp_creator_bps: 4_000,
        holder_share_bps: 0,
        pool_fee_bps: 30,
        metadata_policy: 0,
        fee_mode: FeeMode::Linear,
        base_fees: false,
        referrer_allowlist: false,
        fee_start_bps: 2_000,
        fee_end_bps: 100,
        fee_period: 50,
        fee_reduction_bps: 0,
        dyn_max_bps: 300,
        dyn_factor: 5_000,
        dyn_half_life: 20,
        creator_share_bps: 3_000,
        referral_share_bps: 2_000,
        segments,
        cpmm: None,
        token_2022: false,
    };
    p.total_supply = 1 << 62;
    let c = Config::new(p.clone()).unwrap();
    p.total_supply = c.sale_amount + c.pool_tokens + p.vest_amount + 12_345;
    p
}

// ------------------------------------------------------------------ tests

#[test]
fn configs_match_the_model() {
    let mut env = Env::new();
    let mut rng = Rng(0x7633_0001);
    let mut created = 0;
    for i in 0..150 {
        let mut p = random_config(&mut rng).p;
        // Break some: an invalid field, or a supply one short.
        match i % 5 {
            1 => p.total_supply -= 1,
            2 => p.fee_start_bps = 5_001,
            3 => p.segments[0].2 = p.segments[0].0,
            _ => {}
        }
        let want = Config::new(p.clone());
        let (key, r) = env.try_config(&p);
        match want {
            Err(_) => expect_code(r, BAD_PARAMS, "an invalid config"),
            Ok(c) => {
                r.unwrap();
                created += 1;
                let d = env.data(&key);
                assert_eq!(d.len(), 856);
                assert_eq!(u64_at(&d, 168), c.sale_amount);
                assert_eq!(u64_at(&d, 176), c.pool_tokens);
                assert_eq!(u64_at(&d, 208), c.threshold);
                assert_eq!(u64_at(&d, 336), c.seg.len() as u64);
                for (k, s) in c.seg.iter().enumerate() {
                    let at = 344 + 32 * k;
                    assert_eq!((u64_at(&d, at), u64_at(&d, at + 8), u64_at(&d, at + 16), u64_at(&d, at + 24)), (s.end, s.vq, s.vt, s.q0));
                }
                assert_eq!(&d[8..40], env.partner.pubkey().as_ref());
                assert_eq!(&d[72..104], env.quote_mint.as_ref());
            }
        }
    }
    assert!(created > 50, "{created} configs created");
}

#[test]
fn config_creation_is_guarded() {
    let mut env = Env::new();
    let p = simple_params();
    let partner = env.partner.insecure_clone();
    // Only the partner can create configs under its key.
    let mallory = env.user();
    let mut ix = env.config_ix(&partner.pubkey(), 7, &p, &env.quote_mint.clone());
    ix.accounts[1] = AccountMeta::new(partner.pubkey(), false);
    ix.accounts.push(AccountMeta::new(mallory.pubkey(), true));
    assert!(env.send(&[ix], &[&mallory]).is_err(), "a partner who didn't sign");
    // Re-creating a config fails; a pre-funded address doesn't block it.
    let key = config_address(&partner.pubkey(), 3);
    let tx = transfer(&mallory.pubkey(), &key, 1_000_000);
    env.send(&[tx], &[&mallory]).unwrap();
    let ix = env.config_ix(&partner.pubkey(), 3, &p, &env.quote_mint.clone());
    env.send(std::slice::from_ref(&ix), &[&partner]).unwrap();
    expect_code(env.send(&[ix], &[&partner]), ALREADY_INITIALIZED, "a second create_config");
    // The quote mint must be an SPL Token mint: not Token-2022, not a fake.
    let t22 = Address::new_unique();
    env.set_mint(&t22, 6, token_2022());
    let ix = env.config_ix(&partner.pubkey(), 4, &p, &t22);
    expect_code(env.send(&[ix], &[&partner]), NOT_OWNED, "a Token-2022 quote mint");
    let fake = Address::new_unique();
    env.set_mint(&fake, 6, mallory.pubkey());
    let ix = env.config_ix(&partner.pubkey(), 5, &p, &fake);
    expect_code(env.send(&[ix], &[&partner]), NOT_OWNED, "a fake quote mint");
}

fn transfer(from: &Address, to: &Address, lamports: u64) -> Instruction {
    let mut data = 2u32.to_le_bytes().to_vec();
    data.extend_from_slice(&lamports.to_le_bytes());
    ix(system_program(), data, vec![AccountMeta::new(*from, true), AccountMeta::new(*to, false)])
}

#[test]
fn launch_mints_the_fixed_supply_and_records_the_source() {
    let mut env = Env::new();
    for policy in 0..3 {
        let mut p = simple_params();
        p.metadata_policy = policy;
        let config = env.config(&p);
        let creator = env.user();
        // Someone pre-funds the launch's mint and vaults: launch still works.
        let curve = env.blank_curve();
        let l = Launch::new(curve.pubkey(), config, creator.pubkey());
        let grief = env.user();
        let ixs: Vec<_> = [l.mint, l.base_vault, l.quote_vault, metadata_address(&l.mint)].iter().map(|k| transfer(&grief.pubkey(), k, 1_000_000)).collect();
        env.send(&ixs, &[&grief]).unwrap();
        let ix = env.launch_ix(&l, policy);
        env.send(std::slice::from_ref(&ix), &[&creator, &curve]).unwrap();

        let mint = env.data(&l.mint);
        assert_eq!(&mint[0..4], &[0, 0, 0, 0], "no mint authority");
        assert_eq!(u64_at(&mint, 36), p.total_supply);
        assert_eq!(mint[44] as u64, p.token_decimals);
        assert_eq!(&mint[46..50], &[0, 0, 0, 0], "no freeze authority");
        assert_eq!(env.amount(&l.base_vault), p.total_supply);
        assert_eq!(env.amount(&l.quote_vault), 0);
        let d = env.data(&l.curve);
        assert_eq!(&d[104..136], &SOURCE_HASH, "the source hash");
        assert_eq!(&d[296..328], &rattle_launchpad_tests::source_sha256(), "the sources' sha256");
        assert_ne!(&d[296..328], &[0u8; 32]);
        assert_eq!(&d[40..72], creator.pubkey().as_ref());
        let c = env.curve(&l);
        assert_eq!(c, model::Curve::launch(c.launch_slot));
        // Metadata: update authority and mutability by policy.
        let m = env.data(&metadata_address(&l.mint));
        let update = [l.authority, creator.pubkey(), env.partner.pubkey()][policy as usize];
        assert_eq!(&m[1..33], update.as_ref(), "update authority, policy {policy}");
        assert!(String::from_utf8_lossy(&m).contains("Rattle Test"));
        // After the padded names: no seller fee, no creators, and mutable
        // only when someone holds the update authority.
        assert_eq!(&m[319..322], &[0, 0, 0], "no seller fee, no creators");
        assert_eq!(m[323], (policy != 0) as u8, "mutable, policy {policy}");
        // The config names its own id and address bump.
        let d = env.data(&config);
        let (id, bump) = (u64_at(&d, 136), u64_at(&d, 144));
        let partner = env.partner.pubkey();
        assert_eq!(Address::find_program_address(&[b"config", partner.as_ref(), &id.to_le_bytes()], &launchpad_id()), (config, bump as u8));
        // Launching again on the same curve fails.
        expect_code(env.send(&[ix], &[&creator, &curve]), ALREADY_INITIALIZED, "a second launch");
    }
}

#[test]
fn launch_is_guarded() {
    let mut env = Env::new();
    let config = env.config(&simple_params());
    let creator = env.user();
    // The curve must sign: nobody can launch on someone else's account.
    let curve = env.blank_curve();
    let l = Launch::new(curve.pubkey(), config, creator.pubkey());
    let mut ix = env.launch_ix(&l, 0);
    ix.accounts[0].is_signer = false;
    expect_code(env.send(&[ix], &[&creator]), NOT_SIGNER, "an unsigned curve");
    // A curve account owned by another program.
    let other = Keypair::new();
    env.svm.set_account(other.pubkey(), Account { lamports: SOL, data: vec![0; CURVE_SIZE], owner: system_program(), executable: false, rent_epoch: 0 }).unwrap();
    let l = Launch::new(other.pubkey(), config, creator.pubkey());
    let ix = env.launch_ix(&l, 0);
    expect_code(env.send(&[ix], &[&creator, &other]), NOT_OWNED, "a curve not owned by the launchpad");
    // A quote mint that isn't the config's.
    let curve = env.blank_curve();
    let l = Launch::new(curve.pubkey(), config, creator.pubkey());
    let mut ix = env.launch_ix(&l, 0);
    let other_mint = Address::new_unique();
    env.set_mint(&other_mint, 6, token_program());
    ix.accounts[7] = AccountMeta::new_readonly(other_mint, false);
    assert_eq!(code(&env.send(&[ix], &[&creator, &curve])), Some(22));
    // Every other account substituted.
    let curve = env.blank_curve();
    let l = Launch::new(curve.pubkey(), config, creator.pubkey());
    let ix = env.launch_ix(&l, 0);
    let fresh = env.blank_curve();
    let alt = Launch::new(fresh.pubkey(), config, creator.pubkey());
    let alt_ix = env.launch_ix(&alt, 0);
    for i in 3..ix.accounts.len() {
        for sub in [alt_ix.accounts[i].pubkey, Address::new_unique()] {
            if sub == ix.accounts[i].pubkey {
                continue;
            }
            let mut bad = ix.clone();
            bad.accounts[i].pubkey = sub;
            assert!(env.send(&[bad], &[&creator, &curve]).is_err(), "launch with account {i} substituted");
        }
    }
    check_refusals(&mut env, &ix, &alt_ix, "launch");
    env.send(&[ix], &[&creator, &curve]).unwrap();
}

/// The client and reference model check the u64 sum before clipping the
/// last purchase to the raise target. Exercise both fee denominations.
#[test]
fn buy_budget_must_fit_before_the_final_fill_is_clamped() {
    for base_fees in [true, false] {
        let mut env = Env::new();
        let mut params = cpmm_params(0, false);
        params.fee_mode = FeeMode::Fixed;
        params.fee_start_bps = 0;
        params.fee_end_bps = 0;
        params.dyn_max_bps = 0;
        params.base_fees = base_fees;
        let config = env.config(&params);
        let creator = env.user();
        let launch = env.launch(&config, &creator, params.metadata_policy);
        let buyer = env.trader(&launch, 1 << 50);
        let buy =
            |env: &mut Env, amount| env.trade(&launch, Kind::BuyExactIn, &buyer, amount, 0, None);
        buy(&mut env, 10_000_000).unwrap();
        let before = env.curve(&launch);
        assert!(before.reserve > 0 && before.state == 0);
        let balance = env.amount(&buyer.quote);
        let limit = u64::MAX - before.reserve;
        expect_code(buy(&mut env, limit + 1), BAD_PARAMS, "reserve plus budget");
        assert_eq!(env.curve(&launch), before);
        assert_eq!(env.amount(&buyer.quote), balance);
        buy(&mut env, limit).unwrap();
        let after = env.curve(&launch);
        assert_eq!(after.state, 1);
        assert_eq!(
            balance - env.amount(&buyer.quote),
            after.reserve - before.reserve
        );
    }
}

/// Random trading against the model, then sell-out, graduation, vesting
/// and the pool, all checked step by step.
#[test]
fn random_launches_match_the_model() {
    random_launches(false, 0x7633_0002, cases());
}

/// Case 2083 of the SPL run spends more quote than the buyer still has.
/// The pricing model can quote it, but the token transfer must roll back.
#[test]
fn pool_buy_with_insufficient_quote_keeps_balances_unchanged() {
    let refused = random_launches(false, 0x6fc2_a6de_d46f_8647, 1);
    assert!(
        refused > 0,
        "the regression must exercise a short quote balance"
    );
}

/// Regression: at V3_VM_CASES=400 this seed drains the liquidity
/// provider's base, after which the model accepted an add the provider
/// couldn't pay for and the harness expected it to succeed (the program
/// correctly refused it). The harness checks for a refused add.
#[test]
fn random_launches_with_a_drained_provider_match_the_model() {
    random_launches(false, 0x7633_2022, cases());
}

/// The same, quoted in wrapped SOL: SPL Token's native accounts move
/// lamports with every transfer.
#[test]
fn random_wrapped_sol_launches_match_the_model() {
    random_launches(true, 0x7633_5017, cases());
}

/// The exact product of `factors` as a 256-bit number, most significant
/// limb first (so arrays compare as numbers); panics past 256 bits.
fn mul256(factors: &[u128]) -> [u64; 4] {
    // Little-endian limbs times a 64-bit number, shifted up `shift` limbs.
    fn times(le: &[u64; 4], m: u64, shift: usize) -> [u64; 4] {
        let mut out = [0u64; 4];
        let mut carry = 0u128;
        for i in 0..4 {
            let v = le[i] as u128 * m as u128 + carry; // < 2^128
            if i + shift < 4 {
                out[i + shift] = v as u64;
            } else {
                assert!(v as u64 == 0, "the product passes 256 bits");
            }
            carry = v >> 64;
        }
        assert!(carry == 0, "the product passes 256 bits");
        out
    }
    fn add(a: [u64; 4], b: [u64; 4]) -> [u64; 4] {
        let mut out = [0u64; 4];
        let mut carry = 0u128;
        for i in 0..4 {
            let v = a[i] as u128 + b[i] as u128 + carry;
            out[i] = v as u64;
            carry = v >> 64;
        }
        assert!(carry == 0, "the product passes 256 bits");
        out
    }
    let mut le = [1u64, 0, 0, 0];
    for &f in factors {
        le = add(times(&le, f as u64, 0), times(&le, (f >> 64) as u64, 1));
    }
    [le[3], le[2], le[1], le[0]]
}

#[test]
fn mul256_multiplies() {
    assert_eq!(mul256(&[u128::MAX, 2]), [0, 1, u64::MAX, u64::MAX - 1]);
    assert_eq!(mul256(&[1 << 100, 1 << 100]), [1 << 8, 0, 0, 0]);
    assert_eq!(mul256(&[3, 5, 7]), [0, 0, 0, 105]);
    assert!(mul256(&[u128::MAX, u128::MAX]) > mul256(&[u128::MAX, u128::MAX - 1]));
}

/// The model's price move against exact 256-bit arithmetic, on random
/// configs and on the extremes the config rules allow: never more than one
/// bps out. The program matches the model trade by trade elsewhere.
#[test]
fn price_moves_are_within_one_bps_of_exact() {
    let mut rng = Rng(0x7633_0d11);
    let mut pairs: Vec<([u64; 3], [u64; 3], u64)> = vec![];
    for _ in 0..500 {
        let c = random_config(&mut rng);
        for _ in 0..50 {
            let from = rng.range(0, c.sale_amount);
            let to = if rng.below(2) == 0 { rng.range(0, c.sale_amount) } else { (from + rng.wide(c.sale_amount)).min(c.sale_amount) };
            let at = |s: u64| {
                let i = c.segment_of(s);
                [c.seg[i].vq, c.seg[i].vt, c.seg[i].vt - (s - c.seg_start(i))]
            };
            pairs.push((at(from), at(to), c.price_move(from, to)));
        }
    }
    // One segment each: the cheapest and dearest prices, and next to nothing left.
    for (vq, vt, len) in [(1u64, 1u64 << 60, (1u64 << 60) - 1), (1 << 48, 1 << 60, (1 << 60) - 1), (1, 2, 1), (1 << 48, 2, 1), (1, 1 << 60, 1), (1 << 48, 1 << 60, 1 << 59)] {
        let mut c = Config::new(simple_params()).unwrap();
        c.seg.truncate(1);
        c.seg[0] = model::Segment { end: len, vq, vt, q0: 0 };
        for (from, to) in [(0, len), (len, 0), (0, len.div_ceil(2)), (len / 2, len), (len, len), (0, 1), (len - 1, len)] {
            pairs.push(([vq, vt, vt - from], [vq, vt, vt - to], c.price_move(from, to)));
        }
    }
    let (mut up, mut down, mut capped) = (0, 0, 0);
    for (a, b, got) in pairs {
        // ratio = n / d, compared as 10,000 n against (10,000 +- got) d.
        let wide = |x: [u64; 3], left: u64, times: u64| mul256(&[x[0] as u128 * x[1] as u128, left as u128, left as u128, times as u128]);
        let n = wide(b, a[2], 10_000);
        let d = |bps: u64| wide(a, b[2], bps);
        let what = format!("{a:?} to {b:?}: {got}");
        if got == 1_000_000 {
            capped += 1;
            assert!(n >= d(1_009_999), "{what}");
        } else if n >= d(10_000) {
            up += 1;
            assert!(n >= d(10_000 + got.saturating_sub(1)) && n < d(10_000 + got + 2), "{what}");
        } else {
            down += 1;
            assert!(n > d(10_000u64.saturating_sub(got + 2)) || got >= 9_999, "{what}");
            assert!(got <= 10_000 && n <= d(10_001 - got), "{what}");
        }
    }
    assert!(up > 1_000 && down > 1_000 && capped > 10, "{up} up, {down} down, {capped} capped");
}

/// The compiled `price`, `price_move` and `update_vol` against the model on
/// the widest prices and clocks, which no random launch comes near.
#[test]
fn the_compiled_fee_matches_the_model_at_the_extremes() {
    let mut env = Env::new();
    let id = Address::new_unique();
    env.svm.add_program(id, &compile_stand_in("fee_probe.rt", include_str!("../src/fee_probe.rt"))).unwrap();
    let payer = env.user();
    let mut rng = Rng(0x7633_0e11);
    let edge = |rng: &mut Rng, max: u64| match rng.below(4) {
        0 => max,
        1 => 1,
        2 => rng.range(1, max),
        _ => rng.wide(max),
    };
    let (mut capped, mut down, mut kept, mut restarted) = (0, 0, 0, 0);
    for case in 0..4_000 {
        let mut c = Config::new(dynamic_params(simple_params().segments)).unwrap();
        c.p.dyn_half_life = [1, 20, u64::MAX, rng.range(1, 1 << 40)][rng.below(4) as usize];
        c.seg.clear();
        let mut end = 0;
        for _ in 0..rng.range(1, 3) {
            let vt = edge(&mut rng, (1 << 60) - 1) + 1;
            // Often sold down to the last token of the virtual reserve.
            let len = if rng.below(2) == 0 { vt - 1 } else { rng.range(1, vt - 1) };
            end += len;
            c.seg.push(model::Segment { end, vq: edge(&mut rng, 1 << 48), vt, q0: 0 });
        }
        let at = |rng: &mut Rng| match rng.below(4) {
            0 => 0,
            1 => end,
            2 => c.seg[rng.below(c.seg.len() as u64) as usize].end,
            _ => rng.range(0, end),
        };
        let from = at(&mut rng);
        let to = if rng.below(4) == 0 { from.saturating_add(rng.below(3)).min(end) } else { at(&mut rng) };
        let now = if rng.below(4) == 0 { u64::MAX } else { rng.range(1, 1 << 50) };
        let since = [0, 1, rng.below(now), (c.p.dyn_half_life - 1).min(now)][rng.below(4) as usize];
        let old = model::Curve { vol: [0, 1, 999_999, 1_000_000, rng.below(1_000_001)][rng.below(5) as usize], vol_slot: now - since, ..Default::default() };
        let mut want = old;
        want.record_move(&c, from, to, now);

        let mut data = vec![0u8; 856 + 384];
        let mut put = |at: usize, v: u64| data[at..at + 8].copy_from_slice(&v.to_le_bytes());
        put(296, c.p.dyn_max_bps);
        put(304, c.p.dyn_factor);
        put(312, c.p.dyn_half_life);
        put(336, c.seg.len() as u64);
        for (i, s) in c.seg.iter().enumerate() {
            put(344 + 32 * i, s.end);
            put(352 + 32 * i, s.vq);
            put(360 + 32 * i, s.vt);
        }
        put(856 + 184, old.vol);
        put(856 + 192, old.vol_slot);
        let key = Address::new_unique();
        env.svm.set_account(key, Account { lamports: SOL, data, owner: id, executable: false, rent_epoch: 0 }).unwrap();
        let probe = ix(id, [from, to, now].iter().flat_map(|v| v.to_le_bytes()).collect(), vec![AccountMeta::new(key, false)]);
        env.send(&[probe], &[&payer]).unwrap_or_else(|e| panic!("case {case} {:?} {from} to {to}: {e}", c.seg));
        let got = env.data(&key);
        assert_eq!((u64_at(&got, 856 + 184), u64_at(&got, 856 + 192)), (want.vol, want.vol_slot), "case {case}: {:?} {from} to {to} at {now}, {old:?}", c.seg);
        let moved = c.price_move(from, to);
        assert_eq!(u64_at(&got, 0), moved, "case {case}: the move");
        capped += (moved == 1_000_000) as u32;
        down += (moved > 0 && to < from) as u32;
        if want.vol_slot == now { restarted += 1 } else { kept += 1 }
    }
    assert!(capped > 200 && down > 200 && kept > 200 && restarted > 200, "{capped} capped, {down} down, {kept} kept, {restarted} restarted");
}

/// A small trade beforehand can't make a large move's volatility halve
/// early: a move larger than what's left starts a half-life of its own.
#[test]
fn a_large_move_gets_a_whole_half_life() {
    let p = dynamic_params(vec![(400_000_000_000, 20_000_000_000, 1_000_000_000_000), (700_000_000_000, 60_000_000_000, 1_200_000_000_000)]);
    let mut env = Env::new();
    let config = env.config(&p);
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 50);
    env.warp(1_000);
    env.trade(&l, Kind::BuyExactIn, &t, 1_100_000, 0, None).unwrap();
    assert_eq!(env.curve(&l).vol, 1);
    env.warp(19);
    env.trade(&l, Kind::BuyExactIn, &t, 3_000_000_000, 0, None).unwrap();
    let big = env.curve(&l);
    assert!(big.vol > 3_000 && big.vol_slot == env.slot());
    // One a little smaller than what's left keeps the clock.
    env.warp(19);
    env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
    let next = env.curve(&l);
    assert!(next.vol > big.vol && next.vol_slot == big.vol_slot);
}

/// A config with only a dynamic fee over a 1% base, on the given segments.
fn dynamic_params(segments: Vec<(u64, u64, u64)>) -> ConfigParams {
    let mut p = ConfigParams {
        fee_mode: FeeMode::Fixed, fee_start_bps: 100, fee_end_bps: 100, fee_period: 0,
        dyn_max_bps: 2_000, dyn_factor: 10_000, dyn_half_life: 20,
        vest_amount: 0, vest_cliff: 0, vest_duration: 0, total_supply: 1 << 62, segments,
        ..simple_params()
    };
    let c = Config::new(p.clone()).unwrap();
    p.total_supply = c.sale_amount + c.pool_tokens;
    p
}

/// The volatility halves every half-life however often others trade.
#[test]
fn frequent_trades_do_not_keep_the_dynamic_fee_up() {
    // Dear enough tokens that the size of the first move isn't in question.
    let p = dynamic_params(vec![(400_000_000_000, 20_000_000_000, 1_000_000_000_000), (700_000_000_000, 60_000_000_000, 1_200_000_000_000)]);
    let c = Config::new(p.clone()).unwrap();
    for every in [1u64, 5, 19, 20, 21, 39] {
        let mut env = Env::new();
        let config = env.config(&p);
        let creator = env.user();
        let l = env.launch(&config, &creator, 0);
        let t = env.trader(&l, 1 << 50);
        env.trade(&l, Kind::BuyExactIn, &t, 3_000_000_000, 0, None).unwrap();
        let start = env.curve(&l);
        assert!(start.vol > 3_000 && start.rate(&c, start.vol_slot) == 2_100, "the fee starts at its cap");
        for k in 1..=200 / every {
            env.warp(every);
            env.trade(&l, Kind::BuyExactIn, &t, 1_000, 0, None).unwrap();
            assert_eq!(env.curve(&l).vol, start.vol >> (k * every / 20), "a trade every {every} slots, the {k}th");
        }
        assert!(env.curve(&l).rate(&c, start.vol_slot + 200) <= 103, "a trade every {every} slots");
    }
}

/// At an ordinary launch price (a 6-decimal token, 10^15 units, tens of
/// SOL raised) every buy of 1% of the raise records the move it makes.
#[test]
fn the_dynamic_fee_sees_moves_at_ordinary_prices() {
    let p = dynamic_params(simple_params().segments);
    let c = Config::new(p.clone()).unwrap();
    let mut env = Env::new();
    let config = env.config(&p);
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 50);
    let mut recorded = vec![];
    for _ in 0..98 {
        // Long enough apart that nothing is left of the move before.
        env.warp(2_000);
        env.trade(&l, Kind::BuyExactIn, &t, c.threshold / 100, 0, None).unwrap();
        recorded.push(env.curve(&l).vol);
    }
    // One of them crosses into the second, separately priced, segment.
    let steps = recorded.iter().filter(|v| (50..=500).contains(*v)).count();
    assert!(steps >= 97, "{recorded:?}");
}

fn random_launches(native: bool, seed: u64, count: u64) -> u64 {
    let mut rng = Rng(seed);
    let mut short_buys = 0;
    for case in 0..count {
        let case_seed = rng.0;
        let mut env = if native { Env::native() } else { Env::new() };
        let c = loop {
            let c = random_config(&mut rng);
            // Keep amounts a trader can hold.
            if c.threshold < 1 << 61 {
                break c;
            }
        };
        let policy = c.p.metadata_policy;
        let config = env.config(&c.p);
        let creator = env.user();
        let l = env.launch(&config, &creator, policy);
        let mut m = env.curve(&l);
        let traders: Vec<Trader> = (0..3).map(|_| env.trader(&l, 1 << 62)).collect();
        let q = env.quote_mint;
        let referrer = env.token_account(&q, &Address::new_unique(), 0);
        // Base-fee buys pay the referral share in tokens, to an account of the mint.
        let base_referrer = env.token_account(&l.mint, &Address::new_unique(), 0);
        let mut held = [0u64; 3];
        let mut referral_paid = 0;
        let mut base_referral_paid = 0;
        let (mut accepted, mut refused, mut pool_ops) = (0, 0, 0);
        for step in 0..40 {
            if rng.below(3) == 0 {
                env.warp(rng.range(1, 60));
            }
            let now = env.slot();
            let who = rng.below(3) as usize;
            let t = &traders[who];
            let kind = [Kind::BuyExactIn, Kind::BuyExactOut, Kind::SellExactIn, Kind::SellExactOut][rng.below(4) as usize];
            let left = c.sale_amount - m.sold;
            let (a, b) = match kind {
                Kind::BuyExactIn => (rng.wide(c.threshold.max(2) / 2 + 1), 0),
                Kind::BuyExactOut => (rng.wide(left.max(2) / 3 + 1), u64::MAX),
                Kind::SellExactIn => (rng.wide(held[who].max(1)), 0),
                Kind::SellExactOut => (rng.wide(m.reserve.max(2) / 2 + 1), held[who]),
            };
            let with_ref = rng.below(2) == 0;
            let mut want = m;
            let res = want.trade(&c, kind, a, b, now, with_ref);
            // The model can't know balances: skip sells the trader can't cover.
            if let Ok(tr) = res {
                if matches!(kind, Kind::SellExactIn | Kind::SellExactOut) && tr.tokens > held[who] {
                    continue;
                }
                if matches!(kind, Kind::BuyExactIn | Kind::BuyExactOut) && tr.trader_buy_pays() > env.amount(&t.quote) {
                    continue;
                }
            }
            let buy = matches!(kind, Kind::BuyExactIn | Kind::BuyExactOut);
            let ref_account = if buy && c.p.base_fees { base_referrer } else { referrer };
            let before = (env.amount(&t.quote), env.amount(&t.base), env.amount(&ref_account));
            let r = env.trade(&l, kind, t, a, b, with_ref.then_some(ref_account));
            match res {
                Ok(tr) => {
                    r.unwrap_or_else(|e| panic!("case {case} step {step}: {kind:?}({a}, {b}) {tr:?}: {e}"));
                    let after = (env.amount(&t.quote), env.amount(&t.base), env.amount(&ref_account));
                    if buy {
                        assert_eq!(before.0 - after.0, tr.trader_buy_pays());
                        assert_eq!(after.1 - before.1, tr.trader_buy_gets());
                        held[who] += tr.trader_buy_gets();
                    } else {
                        assert_eq!(after.0 - before.0, tr.quote - tr.fee);
                        assert_eq!(before.1 - after.1, tr.tokens);
                        held[who] -= tr.tokens;
                    }
                    assert_eq!(after.2 - before.2, tr.referral);
                    if tr.fee_in_base {
                        base_referral_paid += tr.referral;
                    } else {
                        referral_paid += tr.referral;
                    }
                    m = want;
                    accepted += 1;
                }
                Err(e) => {
                    refused += 1;
                    let got = code(&r);
                    if e == model::Error::Overflow {
                        assert!(r.is_err() && got.is_none(), "case {case} step {step}: want an abort, got {r:?}");
                    } else {
                        assert_eq!(got, Some(e as u32), "case {case} step {step}: {kind:?}({a}, {b}): {r:?}");
                    }
                }
            }
            assert_eq!(env.curve(&l), m, "case {case} step {step}");
            assert_eq!(env.amount(&l.quote_vault), m.reserve + m.creator_fees + m.platform_fees);
            assert_eq!(env.amount(&l.base_vault), c.p.total_supply - m.sold + m.creator_base_fees + m.platform_base_fees);
        }
        assert_eq!(env.amount(&referrer), referral_paid);
        assert_eq!(env.amount(&base_referrer), base_referral_paid);
        if !c.p.base_fees {
            assert_eq!((m.creator_base_fees, m.platform_base_fees), (0, 0));
        }

        // Fees, claimable any time.
        let creator_quote = env.token_account(&q, &creator.pubkey(), 0);
        let recipient = env.recipient.insecure_clone();
        let recipient_quote = env.token_account(&q, &recipient.pubkey(), 0);
        if m.creator_fees > 0 {
            let ix = env.claim_ix(&l, 6, &creator.pubkey(), &creator_quote);
            env.send(&[ix], &[&creator]).unwrap();
            assert_eq!(env.amount(&creator_quote), m.creator_fees);
            m.creator_fees = 0;
        }
        let ix = env.claim_ix(&l, 6, &creator.pubkey(), &creator_quote);
        expect_code(env.send(&[ix], &[&creator]), NOTHING_TO_CLAIM, "a second creator claim");
        // Base fees, claimable any time too, in tokens.
        let creator_base = env.token_account(&l.mint, &creator.pubkey(), 0);
        if m.creator_base_fees > 0 {
            let ix = env.base_claim_ix(&l, 10, &creator.pubkey(), &creator_base);
            env.send(&[ix], &[&creator]).unwrap();
            assert_eq!(env.amount(&creator_base), m.creator_base_fees);
            m.creator_base_fees = 0;
            assert_eq!(env.curve(&l), m);
            env.set_token(&creator_base, &l.mint, &creator.pubkey(), 0);
        }
        let ix = env.base_claim_ix(&l, 10, &creator.pubkey(), &creator_base);
        expect_code(env.send(&[ix], &[&creator]), NOTHING_TO_CLAIM, "a creator base claim with nothing owed");

        // Graduation before sell-out fails.
        let payer = env.user();
        let leftover_account = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
        let ix = env.graduate_ix(&l, &payer.pubkey(), &leftover_account);
        if m.state == 0 {
            expect_code(env.send(std::slice::from_ref(&ix), &[&payer]), NOT_SOLD_OUT, "graduating early");
            // Buy out the rest.
            let t = &traders[0];
            let have = env.amount(&t.base);
            env.set_token(&t.quote, &q, &t.kp.pubkey(), 1 << 63);
            assert_eq!(env.amount(&t.base), have);
            if c.p.base_fees {
                // Exact in, with more than enough: the curve caps it at the threshold.
                let tr = m.trade(&c, Kind::BuyExactIn, 1 << 62, 0, env.slot(), false).unwrap();
                env.trade(&l, Kind::BuyExactIn, t, 1 << 62, 0, None).unwrap();
                held[0] += tr.trader_buy_gets();
            } else {
                let rest = c.sale_amount - m.sold;
                let tr = m.trade(&c, Kind::BuyExactOut, rest, u64::MAX, env.slot(), false).unwrap();
                env.trade(&l, Kind::BuyExactOut, t, rest, u64::MAX, None).unwrap();
                held[0] += tr.tokens;
            }
        }
        assert_eq!(env.curve(&l), m);
        assert_eq!(m.state, 1);
        // Sold out: no more trading.
        let r = env.trade(&l, Kind::SellExactIn, &traders[0], 1, 0, None);
        assert_eq!(code(&r), Some(14), "selling after sell-out");
        // Vesting waits for graduation.
        if c.p.vest_amount > 0 {
            let ix = env.vest_ix(&l, &creator.pubkey(), &creator_base);
            expect_code(env.send(&[ix], &[&creator]), NOT_GRADUATED, "vesting before graduation");
        }

        let now = env.slot();
        let g = m.graduate(&c, now).unwrap();
        env.send(&[ix], &[&payer]).unwrap_or_else(|e| panic!("case {case}: graduate: {e}"));
        assert_eq!(env.curve(&l), m, "case {case} after graduation");
        expect_code(env.send(&[env.graduate_ix(&l, &payer.pubkey(), &leftover_account)], &[&payer]), ALREADY_GRADUATED, "graduating twice");
        assert_eq!(env.amount(&leftover_account), g.leftover);
        assert_eq!(env.amount(&l.base_vault), c.p.vest_amount + m.creator_base_fees + m.platform_base_fees);
        // The platform's base fees, after graduation (they wait in the base vault).
        let recipient_base = env.token_account(&l.mint, &env.recipient.pubkey(), 0);
        if m.platform_base_fees > 0 {
            let r = env.recipient.insecure_clone();
            let ix = env.base_claim_ix(&l, 11, &r.pubkey(), &recipient_base);
            env.send(&[ix], &[&r]).unwrap();
            assert_eq!(env.amount(&recipient_base), m.platform_base_fees);
            m.platform_base_fees = 0;
        }
        if m.creator_base_fees > 0 {
            let ix = env.base_claim_ix(&l, 10, &creator.pubkey(), &creator_base);
            env.send(&[ix], &[&creator]).unwrap();
            assert_eq!(env.amount(&creator_base), m.creator_base_fees);
            m.creator_base_fees = 0;
            env.set_token(&creator_base, &l.mint, &creator.pubkey(), 0);
        }
        assert_eq!(env.curve(&l), m);
        assert_eq!(env.amount(&l.base_vault), c.p.vest_amount);
        assert_eq!(env.amount(&l.quote_vault), m.creator_fees + m.platform_fees);
        let keys = l.pool();
        let (mut pool, creator_shares, platform_shares) = model::Pool::open(g.pool_quote, g.pool_tokens, c.p.pool_fee_bps, c.p.lp_creator_bps);
        assert_eq!(read_pool(&env.data(&keys.pool)), pool);
        assert_eq!(env.amount(&keys.quote_vault), g.pool_quote);
        assert_eq!(env.amount(&keys.base_vault), g.pool_tokens);
        let mut creator_pos = read_position(&env.data(&keys.creator_position));
        let mut platform_pos = read_position(&env.data(&keys.platform_position));
        assert_eq!((creator_pos.shares, creator_pos.locked), (creator_shares, true));
        assert_eq!((platform_pos.shares, platform_pos.locked), (platform_shares, true));
        assert_eq!(&env.data(&keys.creator_position)[40..72], creator.pubkey().as_ref());
        assert_eq!(&env.data(&keys.platform_position)[40..72], recipient.pubkey().as_ref());
        // The pool opens no cheaper than the curve closed.
        let last = c.seg.last().unwrap();
        let len = last.end - if c.seg.len() > 1 { c.seg[c.seg.len() - 2].end } else { 0 };
        let rest = (last.vt - len) as u128;
        // Both sides take up to about 2^183: compared exactly in 256 bits.
        assert!(mul256(&[g.pool_quote as u128, rest, rest]) >= mul256(&[g.pool_tokens as u128, last.vq as u128, last.vt as u128]));

        // Platform fees, including the migration fee.
        if m.platform_fees > 0 {
            let ix = env.claim_ix(&l, 7, &recipient.pubkey(), &recipient_quote);
            env.send(&[ix], &[&recipient]).unwrap();
            assert_eq!(env.amount(&recipient_quote), m.platform_fees);
        }

        // Vesting: nothing before the cliff, linear after, all at the end.
        if c.p.vest_amount > 0 {
            let mut claimed = 0;
            for _ in 0..4 {
                let now = env.slot();
                let due = m.vested(&c, now);
                let ix = env.vest_ix(&l, &creator.pubkey(), &creator_base);
                let r = env.send(&[ix], &[&creator]);
                if due == 0 {
                    expect_code(r, NOTHING_TO_CLAIM, "vesting with nothing due");
                } else {
                    r.unwrap();
                    claimed += due;
                    m.vest_claimed += due;
                }
                assert_eq!(env.amount(&creator_base), claimed);
                env.warp(c.p.vest_cliff / 2 + c.p.vest_duration / 3 + 1);
            }
            env.warp(c.p.vest_cliff + c.p.vest_duration + 1);
            let due = m.vested(&c, env.slot());
            if due > 0 {
                let ix = env.vest_ix(&l, &creator.pubkey(), &creator_base);
                env.send(&[ix], &[&creator]).unwrap();
            }
            assert_eq!(env.amount(&creator_base), c.p.vest_amount);
            assert_eq!(env.amount(&l.base_vault), 0);
        }

        // Pool trading, liquidity and fee claims against the model.
        let lp = env.trader(&l, 1 << 62);
        env.set_token(&lp.base, &l.mint, &lp.kp.pubkey(), g.pool_tokens);
        let mut lp_pos = model::Position::default();
        let mut lp_quote = 1u64 << 62;
        let mut lp_base = g.pool_tokens;
        for _ in 0..30 {
            match rng.below(5) {
                0 | 1 => {
                    let side = rng.below(2);
                    let t = &traders[rng.below(3) as usize];
                    let who = traders.iter().position(|x| x.kp.pubkey() == t.kp.pubkey()).unwrap();
                    let amount = if side == 0 { rng.wide(pool.quote) } else { rng.wide(held[who].max(1)) };
                    let mut want = pool.clone();
                    let res = if side == 0 { want.buy(amount, 0) } else { want.sell(amount, 0) };
                    if side == 1 && amount > held[who] {
                        continue;
                    }
                    let balances = (env.amount(&t.quote), env.amount(&t.base));
                    let r = env.send(&[env.swap_ix(&l, t, side, amount, 0)], &[&t.kp]);
                    match res {
                        Ok(_) if side == 0 && amount > balances.0 => {
                            expect_code(r, 1, "SPL Token insufficient funds");
                            assert_eq!((env.amount(&t.quote), env.amount(&t.base)), balances);
                            short_buys += 1;
                        }
                        Ok(out) => {
                            r.unwrap_or_else(|e| panic!("case {case} seed {case_seed:x} side {side} amount {amount} balances {balances:?}: {e}"));
                            if side == 0 {
                                assert_eq!(env.amount(&t.quote), balances.0 - amount);
                                assert_eq!(env.amount(&t.base), balances.1 + out);
                                held[who] += out;
                            } else {
                                assert_eq!(env.amount(&t.quote), balances.0 + out);
                                assert_eq!(env.amount(&t.base), balances.1 - amount);
                                held[who] -= amount;
                            }
                            pool = want;
                        }
                        Err(e) => assert_eq!(code(&r), Some(e as u32), "pool swap: {r:?}"),
                    }
                }
                2 => {
                    let mut want = pool.clone();
                    let mut pos = lp_pos;
                    let (mq, mb) = (rng.wide(lp_quote.min(pool.quote).max(1)), rng.wide(lp_base.max(1)));
                    let res = want.add(&mut pos, mq, mb, 0);
                    let r = env.send(&[env.add_ix(&l, &lp, mq, mb, 0)], &[&lp.kp]);
                    match res {
                        // The model can't know balances: an add needing more
                        // than the provider holds (its base can run out) fails
                        // in the token program.
                        Ok((_, q, b)) if q > lp_quote || b > lp_base => {
                            assert!(r.is_err(), "an add beyond the provider's balance");
                        }
                        Ok((_, q, b)) => {
                            r.unwrap();
                            lp_quote -= q;
                            lp_base -= b;
                            pool = want;
                            lp_pos = pos;
                        }
                        Err(e) => assert_eq!(code(&r), Some(e as u32), "add: {r:?}"),
                    }
                }
                3 if lp_pos.shares > 0 => {
                    let shares = rng.range(1, lp_pos.shares);
                    let mut want = pool.clone();
                    let mut pos = lp_pos;
                    let (q, b) = want.remove(&mut pos, shares, 0, 0).unwrap();
                    let position = position_address(&keys.pool, &lp.kp.pubkey());
                    env.send(&[env.remove_ix(&l, &position, &lp, shares, 0, 0)], &[&lp.kp]).unwrap();
                    lp_quote += q;
                    lp_base += b;
                    pool = want;
                    lp_pos = pos;
                }
                _ => {
                    // A locked position claims its fees, or the provider's.
                    let own = position_address(&keys.pool, &lp.kp.pubkey());
                    let (owner, key, pos) = match rng.below(3) {
                        0 => (&creator, keys.creator_position, &mut creator_pos),
                        1 if !env.data(&own).is_empty() => (&lp.kp, own, &mut lp_pos),
                        _ => (&recipient, keys.platform_position, &mut platform_pos),
                    };
                    let to = env.token_account(&q, &owner.pubkey(), 0);
                    let res = pool.claim(pos);
                    let r = env.send(&[env.pool_claim_ix(&l, &key, &owner.pubkey(), &to)], &[owner]);
                    match res {
                        Ok(paid) => {
                            r.unwrap();
                            assert_eq!(env.amount(&to), paid);
                        }
                        Err(e) => assert_eq!(code(&r), Some(e as u32), "claim: {r:?}"),
                    }
                }
            }
            pool_ops += 1;
            assert_eq!(read_pool(&env.data(&keys.pool)), pool, "case {case}");
            let position = env.data(&position_address(&keys.pool, &lp.kp.pubkey()));
            if !position.is_empty() {
                assert_eq!(read_position(&position), lp_pos, "case {case}: the provider's position");
            }
            assert_eq!(read_position(&env.data(&keys.creator_position)), creator_pos, "case {case}");
            assert_eq!(read_position(&env.data(&keys.platform_position)), platform_pos, "case {case}");
            assert_eq!(env.amount(&keys.quote_vault), pool.quote + pool.fees_owed);
            assert_eq!(env.amount(&keys.base_vault), pool.base);
        }
        eprintln!("case {case}: {} segments, {accepted} trades, {refused} refused, {pool_ops} pool steps, {} quote in pool fees owed", c.seg.len(), pool.fees_owed);
        // Locked positions can't be withdrawn.
        let creator_trader = Trader { kp: creator.insecure_clone(), quote: creator_quote, base: creator_base };
        let ix = env.remove_ix(&l, &keys.creator_position, &creator_trader, 1, 0, 0);
        let r = env.send(&[ix], &[&creator]);
        if creator_pos.shares > 0 {
            expect_code(r, LOCKED, "removing locked liquidity");
        } else {
            assert!(r.is_err());
        }
    }
    short_buys
}

// ------------------------------------------------------------- attacks

/// What substitutes for an account in the matrix: a fresh key, a copy of
/// the account at another address, the same copy owned by another program,
/// and the matching account of a second launch.
fn substitutes(env: &mut Env, key: &Address, alt: &Address) -> Vec<Address> {
    let mut out = vec![Address::new_unique()];
    if let Some(a) = env.svm.get_account(key) {
        if !a.executable {
            let copy = Address::new_unique();
            env.svm.set_account(copy, a.clone()).unwrap();
            out.push(copy);
            let foreign = Address::new_unique();
            env.svm.set_account(foreign, Account { owner: Address::new_unique(), ..a }).unwrap();
            out.push(foreign);
        }
    }
    if alt != key {
        out.push(*alt);
    }
    out
}

/// The names of the programs' error codes (programs/v3/cpi.rt).
const ERROR_NAMES: [(u32, &str); 31] = [
    (1, "UNKNOWN_INSTRUCTION"),
    (2, "WRONG_ACCOUNT_COUNT"),
    (3, "DUPLICATE_ACCOUNT"),
    (4, "NOT_OWNED"),
    (5, "NOT_SIGNER"),
    (6, "NOT_WRITABLE"),
    (7, "BAD_DATA"),
    (8, "ALREADY_INITIALIZED"),
    (9, "WRONG_ACCOUNT_TYPE"),
    (11, "WRONG_OWNER"),
    (12, "ZERO_AMOUNT"),
    (13, "SLIPPAGE"),
    (14, "SOLD_OUT"),
    (16, "ACCOUNTING"),
    (17, "TOO_SMALL"),
    (18, "BAD_PARAMS"),
    (19, "WRONG_CONFIG"),
    (20, "WRONG_PROGRAM"),
    (21, "WRONG_ADDRESS"),
    (22, "WRONG_MINT"),
    (23, "CALL_FAILED"),
    (24, "NOT_SOLD_OUT"),
    (25, "ALREADY_GRADUATED"),
    (26, "VAULT_NOT_EMPTY"),
    (27, "NOT_GRADUATED"),
    (28, "NOTHING_TO_CLAIM"),
    (29, "LOCKED"),
    (30, "BAD_TOKEN_ACCOUNT"),
    (31, "LP_ENABLED"),
    (32, "LP_NOT_ENABLED"),
    (33, "REFERRER_NOT_ALLOWED"),
];

/// Runs `f` on a copy of the VM that checks no signatures, then puts the VM
/// back as it was. Programs still see who signed, from the flags, so a test
/// can sign for anyone: a stranger, or a program's own address.
fn unsigned<T>(env: &mut Env, f: impl FnOnce(&mut Env) -> T) -> T {
    let real = env.svm.clone();
    env.svm = real.clone().with_sigverify(false);
    let r = f(env);
    env.svm = real;
    r
}

/// What becomes of `ix`, without keeping its effects: "ok", the error a
/// program of ours returned, or, when something else refused it, who and
/// what ("token:3", "runtime:PrivilegeEscalation"). Only inside `unsigned`.
fn outcome(env: &mut Env, ix: &Instruction, payer: &Address) -> String {
    let all = [compute_limit(1_400_000), ix.clone()];
    let tx = Transaction::new_unsigned(Message::new_with_blockhash(&all, Some(payer), &env.svm.latest_blockhash()));
    let e = match env.svm.simulate_transaction(tx) {
        Ok(_) => return "ok".into(),
        Err(e) => e,
    };
    let err = format!("{:?}", e.err);
    let Some(code) = code(&Err(err.clone())) else {
        // InstructionError(1, Variant) or Variant.
        let name = err.trim_end_matches(')').rsplit(", ").next().unwrap();
        return format!("runtime:{}", name.split('(').next().unwrap());
    };
    // The innermost program that failed logs it first.
    let failed = e.meta.logs.iter().find(|l| l.contains(" failed: ")).expect("a program failed");
    let program = failed.split(' ').nth(1).unwrap();
    let name = |c: u32| ERROR_NAMES.iter().find(|n| n.0 == c).map_or(c.to_string(), |n| n.1.to_string());
    match Address::from_str(program).unwrap() {
        p if p == ix.program_id => name(code),
        p if p == pool_id() => format!("pool:{}", name(code)),
        p if p == token_program() => format!("token:{code}"),
        p if p == system_program() => format!("system:{code}"),
        _ => format!("other:{code}"),
    }
}

/// `ix` goes through as it is, and is NOT_SIGNER when account `i` of it
/// hasn't signed (someone else pays the transaction's fee).
fn refused_unsigned(env: &mut Env, ix: &Instruction, i: usize) {
    let payer = env.user().pubkey();
    let mut bad = ix.clone();
    bad.accounts[i].is_signer = false;
    unsigned(env, |env| {
        assert_eq!(outcome(env, ix, &payer), "ok");
        assert_eq!(outcome(env, &bad, &payer), "NOT_SIGNER");
    });
}

/// Which check refuses each way of tampering with `ix`, one account a line.
/// A stranger pays, so every signer of `ix` can be left out in turn.
///   as_is, longer, shorter, extra, missing: the call untouched, with a byte
///     of data more or less, with an account more or less
///   new, copy, foreign, other: the account replaced (see `substitutes`)
///   stranger, unsigned: another signer in its place, or no signature
///   owner, short, blank: the account itself, in place, with another owner,
///     a byte less data, or its type or state byte changed
///   readonly: not passed as writable
///   twice: the account before it, given again
fn refusals(env: &mut Env, ix: &Instruction, alt: &Instruction) -> String {
    let payer = env.user().pubkey();
    let stranger = env.user().pubkey();
    unsigned(env, |env| {
        let edit = |f: &dyn Fn(&mut Instruction)| {
            let mut bad = ix.clone();
            f(&mut bad);
            bad
        };
        let extra = AccountMeta::new_readonly(Address::new_unique(), false);
        let calls = [
            ("as_is", ix.clone()),
            ("longer", edit(&|b| b.data.push(0))),
            ("shorter", edit(&|b| b.data.truncate(b.data.len() - 1))),
            ("extra", edit(&|b| b.accounts.push(extra.clone()))),
            ("missing", edit(&|b| b.accounts.truncate(b.accounts.len() - 1))),
        ];
        let mut out = String::from("call:");
        for (name, bad) in calls {
            out += &format!(" {name}={}", outcome(env, &bad, &payer));
        }
        out.push('\n');
        for (i, meta) in ix.accounts.iter().enumerate() {
            let mut row = format!("{i}:");
            let original = env.svm.get_account(&meta.pubkey).filter(|a| !a.executable);
            let mut changed = Vec::new();
            if meta.is_signer {
                changed.push(("stranger", edit(&|b| b.accounts[i].pubkey = stranger)));
                changed.push(("unsigned", edit(&|b| b.accounts[i].is_signer = false)));
            } else {
                let names: &[&str] = if original.is_some() { &["new", "copy", "foreign", "other"] } else { &["new", "other"] };
                for (name, sub) in names.iter().zip(substitutes(env, &meta.pubkey, &alt.accounts[i].pubkey)) {
                    changed.push((name, edit(&|b| b.accounts[i].pubkey = sub)));
                }
            }
            if meta.is_writable {
                changed.push(("readonly", edit(&|b| b.accounts[i].is_writable = false)));
            }
            if i > 0 {
                changed.push(("twice", edit(&|b| b.accounts[i] = b.accounts[i - 1].clone())));
            }
            for (name, bad) in changed {
                row += &format!(" {name}={}", outcome(env, &bad, &payer));
            }
            if let Some(a) = original.filter(|a| !a.data.is_empty()) {
                let mut short = a.clone();
                short.data.pop();
                let mut blank = a.clone();
                // A token account's state, a mint's, or the type in front.
                let at = match a.data.len() {
                    165 => 108,
                    82 => 45,
                    _ => 0,
                };
                blank.data[at] ^= 0xff;
                let owner = Account { owner: Address::new_unique(), ..a.clone() };
                for (name, bad) in [("owner", owner), ("short", short), ("blank", blank)] {
                    env.svm.set_account(meta.pubkey, bad).unwrap();
                    row += &format!(" {name}={}", outcome(env, ix, &payer));
                }
                env.svm.set_account(meta.pubkey, a).unwrap();
            }
            out += &row;
            out.push('\n');
        }
        out
    })
}

/// `refusals` must match tests/refusals.txt, so a check can't go missing
/// behind another that refuses the same input later. After a reviewed
/// change, write the new table with
/// `REFUSALS_OUT=/tmp/new.txt cargo test --release --test v3_vm -- --test-threads=1 --skip mainnet`
/// and read the difference before replacing the file.
fn check_refusals(env: &mut Env, ix: &Instruction, alt: &Instruction, what: &str) {
    let got = refusals(env, ix, alt);
    if let Ok(path) = std::env::var("REFUSALS_OUT") {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        write!(f, "[{what}]\n{got}\n").unwrap();
        return;
    }
    let table = include_str!("refusals.txt");
    let head = format!("[{what}]\n");
    let want = table.split("\n\n").find_map(|b| b.strip_prefix(&head)).unwrap_or_else(|| panic!("no [{what}] in refusals.txt"));
    for (g, w) in got.trim().lines().zip(want.trim().lines()) {
        assert_eq!(g, w, "{what}: a different check refused it");
    }
    assert_eq!(got.trim().lines().count(), want.trim().lines().count(), "{what}: accounts");
}

/// Every account of `ix` but the signers and `free` (accounts the caller
/// may choose, such as their own token accounts) replaced by each
/// substitute must fail, as must every signer or writable flag removed;
/// then the instruction itself succeeds.
fn matrix(env: &mut Env, ix: &Instruction, alt: &Instruction, signers: &[&Keypair], free: &[usize], what: &str) {
    check_refusals(env, ix, alt, what);
    let payer = signers[0].pubkey();
    for i in 0..ix.accounts.len() {
        let meta = ix.accounts[i].clone();
        if meta.is_signer || free.contains(&i) {
            continue;
        }
        for sub in substitutes(env, &meta.pubkey, &alt.accounts[i].pubkey) {
            let mut bad = ix.clone();
            bad.accounts[i].pubkey = sub;
            let r = env.send(&[bad], signers);
            assert!(r.is_err(), "{what}: account {i} replaced by a substitute succeeded");
        }
        if meta.is_writable {
            let mut bad = ix.clone();
            bad.accounts[i].is_writable = false;
            assert!(env.send(&[bad], signers).is_err(), "{what}: account {i} not writable succeeded");
        }
    }
    for i in 0..ix.accounts.len() {
        let meta = &ix.accounts[i];
        if meta.is_signer && meta.pubkey != payer {
            let mut bad = ix.clone();
            bad.accounts[i].is_signer = false;
            let rest: Vec<&Keypair> = signers.iter().copied().filter(|k| k.pubkey() != meta.pubkey).collect();
            expect_code(env.send(&[bad], &rest), NOT_SIGNER, &format!("{what}: account {i} unsigned"));
        }
    }
    // Duplicates: each account given twice in place of another.
    for i in 1..ix.accounts.len() {
        let mut bad = ix.clone();
        bad.accounts[i] = AccountMeta { pubkey: ix.accounts[i - 1].pubkey, ..ix.accounts[i - 1].clone() };
        if bad.accounts[i].pubkey == ix.accounts[i].pubkey {
            continue;
        }
        assert!(env.send(&[bad], signers).is_err(), "{what}: account {i} duplicated");
    }
    env.send(std::slice::from_ref(ix), signers).unwrap_or_else(|e| panic!("{what}: the real instruction: {e}"));
}

/// Two launches on the same config, with fees to claim on both.
fn two_launches(env: &mut Env) -> (Launch, Launch, Keypair, Trader, Trader) {
    let config = env.config(&simple_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let l2 = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    let t2 = env.trader(&l2, 1 << 62);
    for (l, t) in [(&l, &t), (&l2, &t2)] {
        env.trade(l, Kind::BuyExactIn, t, 1_000_000_000, 0, None).unwrap();
    }
    (l, l2, creator, t, t2)
}

#[test]
fn trades_refuse_every_substitution() {
    let mut env = Env::new();
    let (l, l2, _, t, t2) = two_launches(&mut env);
    let q = env.quote_mint;
    let referrer = env.token_account(&q, &Address::new_unique(), 0);
    let referrer2 = env.token_account(&q, &Address::new_unique(), 0);
    for kind in [Kind::BuyExactIn, Kind::BuyExactOut, Kind::SellExactIn, Kind::SellExactOut] {
        let (a, b) = match kind {
            Kind::BuyExactIn => (1_000_000_000, 0),
            Kind::BuyExactOut => (1_000_000, u64::MAX),
            Kind::SellExactIn => (1_000_000, 0),
            Kind::SellExactOut => (1_000, u64::MAX),
        };
        let ix = env.trade_ix(&l, kind, &t, a, b, Some(referrer));
        let alt = env.trade_ix(&l2, kind, &t2, a, b, Some(referrer2));
        let kp = t.kp.insecure_clone();
        // The trader's own token accounts and the referrer are theirs to choose.
        matrix(&mut env, &ix, &alt, &[&kp], &[3, 4, 9], &format!("{kind:?}"));
        // ...but must be of the right mints.
        let other_quote = env.token_account(&q, &kp.pubkey(), 1 << 40);
        let other_base = env.token_account(&l2.mint, &kp.pubkey(), 1 << 40);
        for (i, wrong) in [(3usize, t2.base), (4, other_quote), (4, other_base), (9, other_base)] {
            let mut bad = ix.clone();
            bad.accounts[i].pubkey = wrong;
            assert_eq!(code(&env.send(&[bad], &[&kp])), Some(22), "{kind:?}: account {i} of the wrong mint");
        }
    }
}

#[test]
fn claims_and_vesting_refuse_every_substitution() {
    let mut env = Env::new();
    let (l, l2, creator, _, _) = two_launches(&mut env);
    let q = env.quote_mint;
    let to = env.token_account(&q, &creator.pubkey(), 0);
    let ix = env.claim_ix(&l, 6, &creator.pubkey(), &to);
    let alt = env.claim_ix(&l2, 6, &creator.pubkey(), &to);
    matrix(&mut env, &ix, &alt, &[&creator], &[3], "claim_creator_fees");
    // Only the creator.
    let mallory = env.user();
    let mto = env.token_account(&q, &mallory.pubkey(), 0);
    expect_code(env.send(&[env.claim_ix(&l2, 6, &mallory.pubkey(), &mto)], &[&mallory]), WRONG_OWNER, "someone else claiming creator fees");
    expect_code(env.send(&[env.claim_ix(&l2, 7, &mallory.pubkey(), &mto)], &[&mallory]), WRONG_OWNER, "someone else claiming platform fees");
    let recipient = env.recipient.insecure_clone();
    let rto = env.token_account(&q, &recipient.pubkey(), 0);
    let ix = env.claim_ix(&l, 7, &recipient.pubkey(), &rto);
    let alt = env.claim_ix(&l2, 7, &recipient.pubkey(), &rto);
    matrix(&mut env, &ix, &alt, &[&recipient], &[3], "claim_platform_fees");
}

/// The trader's own limit is exact: a trade at the limit goes through, and
/// one unit past it is refused with nothing moved. The random launches
/// trade with the loosest limits, so they never reach these checks.
#[test]
fn trades_stop_exactly_at_the_traders_limit() {
    for p in [simple_params(), base_fee_params()] {
        let c = Config::new(p.clone()).unwrap();
        let mut env = Env::new();
        let config = env.config(&p);
        let creator = env.user();
        let l = env.launch(&config, &creator, 0);
        let t = env.trader(&l, 1 << 62);
        env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
        for kind in [Kind::BuyExactIn, Kind::BuyExactOut, Kind::SellExactIn, Kind::SellExactOut] {
            let (a, loosest) = match kind {
                Kind::BuyExactIn => (1_000_000_000, 0),
                Kind::BuyExactOut => (1_000_000_000, u64::MAX),
                Kind::SellExactIn => (1_000_000_000, 0),
                Kind::SellExactOut => (1_000_000, u64::MAX),
            };
            let what = format!("{kind:?}, base fees {}", p.base_fees);
            let tr = env.curve(&l).trade(&c, kind, a, loosest, env.slot(), false).unwrap();
            // The least the trader takes, or the most they give.
            let (limit, past) = match kind {
                Kind::BuyExactIn => (tr.trader_buy_gets(), tr.trader_buy_gets() + 1),
                Kind::BuyExactOut => (tr.trader_buy_pays(), tr.trader_buy_pays() - 1),
                Kind::SellExactIn => (tr.trader_sell_gets(), tr.trader_sell_gets() + 1),
                Kind::SellExactOut => (tr.tokens, tr.tokens - 1),
            };
            let accounts = [t.quote, t.base, l.quote_vault, l.base_vault];
            let before = accounts.map(|k| env.amount(&k));
            let books = env.data(&l.curve);
            expect_code(env.trade(&l, kind, &t, a, past, None), SLIPPAGE, &format!("{what}: one past the limit"));
            assert_eq!(accounts.map(|k| env.amount(&k)), before, "{what}: balances after a refusal");
            assert_eq!(env.data(&l.curve), books, "{what}: the books after a refusal");
            env.trade(&l, kind, &t, a, limit, None).unwrap_or_else(|e| panic!("{what}: at the limit: {e}"));
        }
    }
}

/// An exact-out buy can't name more tokens than the sale has left, counting
/// the fee when it is taken in tokens.
#[test]
fn a_buy_cannot_take_more_than_the_sale_has_left() {
    for p in [simple_params(), base_fee_params()] {
        let c = Config::new(p.clone()).unwrap();
        let mut env = Env::new();
        let config = env.config(&p);
        let creator = env.user();
        let l = env.launch(&config, &creator, 0);
        let t = env.trader(&l, 1 << 62);
        env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
        let m = env.curve(&l);
        let left = c.sale_amount - m.sold;
        let most = if p.base_fees {
            let kept = 10_000 - m.rate(&c, env.slot());
            (left as u128 * kept as u128 / 10_000) as u64
        } else {
            left
        };
        for a in [most + 1, u64::MAX] {
            expect_code(env.trade(&l, Kind::BuyExactOut, &t, a, u64::MAX, None), SOLD_OUT, &format!("{a} tokens of {left}, base fees {}", p.base_fees));
        }
        assert_eq!(env.curve(&l), m, "the books after a refusal");
        env.trade(&l, Kind::BuyExactOut, &t, most, u64::MAX, None).unwrap();
    }
}

/// Claims pay into any token account of the right mint, so the claimer's
/// signature is all that stops a stranger from naming the real owner and
/// taking the money. Mallory names `owner` without their signature, pays
/// for the transaction and asks for the money in their own account. The
/// same claim then succeeds once the owner signs, so nothing else about it
/// was wrong.
fn claim_needs_its_owners_signature(env: &mut Env, claim: &Instruction, owner: &Keypair, mint: &Address, what: &str) {
    let mallory = env.user();
    let loot = env.token_account(mint, &mallory.pubkey(), 0);
    let mut theft = claim.clone();
    assert_eq!(theft.accounts[2].pubkey, owner.pubkey(), "{what}: the claimer");
    theft.accounts[2].is_signer = false;
    theft.accounts[3].pubkey = loot;
    let (curve, vault) = (claim.accounts[0].pubkey, claim.accounts[4].pubkey);
    let (books, held) = (env.data(&curve), env.amount(&vault));
    expect_code(env.send(&[theft.clone()], &[&mallory]), NOT_SIGNER, &format!("{what}: the owner didn't sign"));
    assert_eq!(env.amount(&vault), held, "{what}: the vault");
    assert_eq!(env.amount(&loot), 0, "{what}: the attacker's account");
    assert_eq!(env.data(&curve), books, "{what}: the books");
    theft.accounts[2].is_signer = true;
    env.send(&[theft], &[&mallory, owner]).unwrap_or_else(|e| panic!("{what}: signed by the owner: {e}"));
    let paid = env.amount(&loot);
    assert!(paid > 0, "{what}: there was something to take");
    assert_eq!(env.amount(&vault), held - paid, "{what}: paid from the vault");
}

#[test]
fn quote_fee_claims_need_the_owners_signature() {
    let mut env = Env::new();
    let (l, _, creator, _, _) = two_launches(&mut env);
    let (q, recipient) = (env.quote_mint, env.recipient.insecure_clone());
    for (tag, owner, what) in [(6, &creator, "claim_creator_fees"), (7, &recipient, "claim_platform_fees")] {
        let to = env.token_account(&q, &owner.pubkey(), 0);
        let claim = env.claim_ix(&l, tag, &owner.pubkey(), &to);
        claim_needs_its_owners_signature(&mut env, &claim, owner, &q, what);
    }
}

#[test]
fn base_fee_claims_need_the_owners_signature() {
    let mut env = Env::new();
    let (l, _, creator, _, _) = two_base_fee_launches(&mut env);
    let recipient = env.recipient.insecure_clone();
    for (tag, owner, what) in [(10, &creator, "claim_creator_base_fees"), (11, &recipient, "claim_platform_base_fees")] {
        let to = env.token_account(&l.mint, &owner.pubkey(), 0);
        let claim = env.base_claim_ix(&l, tag, &owner.pubkey(), &to);
        claim_needs_its_owners_signature(&mut env, &claim, owner, &l.mint, what);
    }
}

/// Both programs compare whole addresses: one that differs from the right
/// one in a single byte, any of the 32, is refused.
#[test]
fn addresses_are_compared_whole() {
    let mut env = Env::new();
    let (l, _, creator, _, _) = two_launches(&mut env);
    let to = env.token_account(&env.quote_mint.clone(), &creator.pubkey(), 0);
    let claim = env.claim_ix(&l, 6, &creator.pubkey(), &to);
    let (g, _, pool_creator, t, _) = graduated(&mut env);
    env.send(&[env.swap_ix(&g, &t, 0, 1 << 33, 0)], &[&t.kp]).unwrap();
    let pool_claim = env.pool_claim_ix(&g, &g.pool().creator_position, &pool_creator.pubkey(), &to);
    let payer = env.user().pubkey();
    unsigned(&mut env, |env| {
        for (ix, what) in [(claim, "the curve's creator"), (pool_claim, "a position's owner")] {
            assert_eq!(outcome(env, &ix, &payer), "ok", "{what}");
            for byte in 0..32 {
                let mut near = ix.accounts[2].pubkey.to_bytes();
                near[byte] ^= 1;
                let mut bad = ix.clone();
                bad.accounts[2].pubkey = Address::from(near);
                assert_eq!(outcome(env, &bad, &payer), "WRONG_OWNER", "{what}, byte {byte} changed");
            }
        }
    });
}

#[test]
fn vesting_claims_need_the_creators_signature() {
    let mut env = Env::new();
    let (l, _, creator, t, _) = two_launches(&mut env);
    sell_out(&mut env, &l, &t);
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    env.send(&[env.graduate_ix(&l, &payer.pubkey(), &left)], &[&payer]).unwrap();
    env.warp(10_000);
    let to = env.token_account(&l.mint, &creator.pubkey(), 0);
    let claim = env.vest_ix(&l, &creator.pubkey(), &to);
    claim_needs_its_owners_signature(&mut env, &claim, &creator, &l.mint, "claim_vesting");
    expect_code(env.send(&[claim], &[&creator]), NOTHING_TO_CLAIM, "claiming all the vesting twice");
}

#[test]
fn creator_transfer_refuses_every_substitution() {
    let mut env = Env::new();
    let config = env.config(&simple_params());
    let (creator, other, next) = (env.user(), env.user(), env.user());
    let l = env.launch(&config, &creator, 0);
    let l2 = env.launch(&config, &other, 0);
    let ix = env.transfer_ix(&l, &creator.pubkey(), &next.pubkey());
    let alt = env.transfer_ix(&l2, &creator.pubkey(), &next.pubkey());
    // An exact copy of the curve passes, but only this program could write
    // one, and it would change the copy alone.
    check_refusals(&mut env, &ix, &alt, "transfer_creator");
}

/// The creator's 32 bytes, and nothing else in the curve, change; `from`
/// can't do it again.
fn hand_over(env: &mut Env, l: &Launch, from: &Keypair, to: &Keypair) {
    let mut want = env.data(&l.curve);
    assert_eq!(&want[40..72], from.pubkey().as_ref());
    let ix = env.transfer_ix(l, &from.pubkey(), &to.pubkey());
    env.send(std::slice::from_ref(&ix), &[from, to]).unwrap();
    want[40..72].copy_from_slice(to.pubkey().as_ref());
    assert_eq!(env.data(&l.curve), want);
    expect_code(env.send(&[ix], &[from, to]), WRONG_OWNER, "the old creator transferring again");
}

/// `claim` (the creator's, to their account) is refused for `old` and pays
/// `new` what was owed.
fn only_the_new_creator_claims(env: &mut Env, claim: &dyn Fn(&Env, &Address, &Address) -> Instruction, mint: &Address, old: &Keypair, new: &Keypair, what: &str) {
    let to = env.token_account(mint, &old.pubkey(), 0);
    expect_code(env.send(&[claim(env, &old.pubkey(), &to)], &[old]), WRONG_OWNER, what);
    let to = env.token_account(mint, &new.pubkey(), 0);
    env.send(&[claim(env, &new.pubkey(), &to)], &[new]).unwrap_or_else(|e| panic!("{what}: {e}"));
    assert!(env.amount(&to) > 0, "{what}: paid");
}

/// Handed over while trading, when sold out, and after graduation: fees and
/// vesting, accrued before or after, are the new creator's alone, and the
/// curve still sells out, graduates and balances.
#[test]
fn a_transferred_creator_claims_everything() {
    let mut env = Env::new();
    let (l, _, first, t, _) = two_launches(&mut env);
    let q = env.quote_mint;
    let (second, third, fourth) = (env.user(), env.user(), env.user());
    let fees = |env: &Env, who: &Address, to: &Address| env.claim_ix(&l, 6, who, to);
    let vesting = |env: &Env, who: &Address, to: &Address| env.vest_ix(&l, who, to);
    // Trading, with fees accrued before.
    let owed = env.curve(&l).creator_fees;
    assert!(owed > 0);
    hand_over(&mut env, &l, &first, &second);
    assert_eq!(env.curve(&l).creator_fees, owed);
    only_the_new_creator_claims(&mut env, &fees, &q, &first, &second, "fees while trading");
    // Sold out.
    sell_out(&mut env, &l, &t);
    hand_over(&mut env, &l, &second, &third);
    only_the_new_creator_claims(&mut env, &fees, &q, &second, &third, "fees when sold out");
    // Graduated: the pool and its locked position name the creator then.
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    env.send(&[env.graduate_ix(&l, &payer.pubkey(), &left)], &[&payer]).unwrap();
    let pool = env.data(&l.pool().pool);
    assert_eq!(&pool[104..136], third.pubkey().as_ref(), "the pool's creator");
    env.warp(10_000);
    hand_over(&mut env, &l, &third, &fourth);
    assert_eq!(env.data(&l.pool().pool), pool, "an open pool keeps its creator");
    only_the_new_creator_claims(&mut env, &vesting, &l.mint, &third, &fourth, "vesting");
    expect_code(env.send(&[env.transfer_ix(&l, &first.pubkey(), &second.pubkey())], &[&first, &second]), WRONG_OWNER, "the first creator");
}

/// Claims a locked position's fees after a swap has earned some.
fn claim_position(env: &mut Env, l: &Launch, position: &Address, who: &Keypair) -> Result<u64, String> {
    let to = env.token_account(&env.quote_mint.clone(), &who.pubkey(), 0);
    env.send(&[env.pool_claim_ix(l, position, &who.pubkey(), &to)], &[who])?;
    Ok(env.amount(&to))
}

/// Graduates into pool v3 and swaps, so that both locked positions earn.
fn open_and_swap(env: &mut Env, l: &Launch, t: &Trader) {
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    env.send(&[env.graduate_ix(l, &payer.pubkey(), &left)], &[&payer]).unwrap();
    env.send(&[env.swap_ix(l, t, 0, 1_000_000_000, 0)], &[&t.kp]).unwrap();
}

/// Whoever is the creator when the pool opens owns its locked position.
#[test]
fn an_open_pools_position_does_not_move_with_the_creator() {
    let mut env = Env::new();
    let (l, l2, old, t, t2) = two_launches(&mut env);
    let new = env.user();
    sell_out(&mut env, &l, &t);
    open_and_swap(&mut env, &l, &t);
    hand_over(&mut env, &l, &old, &new);
    let position = l.pool().creator_position;
    expect_code(claim_position(&mut env, &l, &position, &new).map(|_| vec![]), WRONG_OWNER, "a creator after the pool opened");
    assert!(claim_position(&mut env, &l, &position, &old).unwrap() > 0);
    sell_out(&mut env, &l2, &t2);
    hand_over(&mut env, &l2, &old, &new);
    open_and_swap(&mut env, &l2, &t2);
    let position = l2.pool().creator_position;
    expect_code(claim_position(&mut env, &l2, &position, &old).map(|_| vec![]), WRONG_OWNER, "a creator before the pool opened");
    assert!(claim_position(&mut env, &l2, &position, &new).unwrap() > 0);
}

/// One key can end up with both roles, and still claims both sides.
#[test]
fn the_fee_recipient_can_become_the_creator() {
    let mut env = Env::new();
    let (l, _, old, t, _) = two_launches(&mut env);
    let recipient = env.recipient.insecure_clone();
    sell_out(&mut env, &l, &t);
    hand_over(&mut env, &l, &old, &recipient);
    open_and_swap(&mut env, &l, &t);
    let p = l.pool();
    for position in [p.creator_position, p.platform_position] {
        assert!(claim_position(&mut env, &l, &position, &recipient).unwrap() > 0);
    }
    for tag in [6, 7] {
        let to = env.token_account(&env.quote_mint.clone(), &recipient.pubkey(), 0);
        env.send(&[env.claim_ix(&l, tag, &recipient.pubkey(), &to)], &[&recipient]).unwrap();
        assert!(env.amount(&to) > 0, "claim {tag}");
    }
}

/// Raydium launches: handed over when sold out, and again after graduation
/// with fees still in the pool and then booked.
#[test]
fn a_transferred_creator_claims_cpmm_fees() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let first = env.user();
    let l = env.launch(&config, &first, 0);
    let (l, k, left) = env.sell_out_cpmm_launch(l, 0);
    let (second, third, fourth, payer) = (env.user(), env.user(), env.user(), env.user());
    hand_over(&mut env, &l, &first, &second);
    env.send(&[env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k)], &[&payer]).unwrap();
    let mut clock = env.svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp += 10;
    env.svm.set_sysvar(&clock);
    env.cpmm_trade_both_ways(&l, &k, 4_000_000_000);
    let q = env.quote_mint;
    for m in [l.mint, q] {
        env.set_token(&ata(&l.authority, &m), &m, &l.authority, 0);
    }
    hand_over(&mut env, &l, &second, &third);
    env.send(&[env.claim_cpmm_fees_ix(&l, &k)], &[&payer]).unwrap();
    assert!(env.curve(&l).creator_base_fees > 0);
    hand_over(&mut env, &l, &third, &fourth);
    let quote = |env: &Env, who: &Address, to: &Address| env.claim_ix(&l, 6, who, to);
    let base = |env: &Env, who: &Address, to: &Address| env.base_claim_ix(&l, 10, who, to);
    let vesting = |env: &Env, who: &Address, to: &Address| env.vest_ix(&l, who, to);
    only_the_new_creator_claims(&mut env, &quote, &q, &third, &fourth, "quote fees");
    only_the_new_creator_claims(&mut env, &base, &l.mint, &third, &fourth, "base fees");
    env.warp(10_000);
    only_the_new_creator_claims(&mut env, &vesting, &l.mint, &third, &fourth, "vesting");
}

#[test]
fn a_transferred_creator_claims_with_holders_staked() {
    let mut env = Env::new();
    let config = env.config(&ConfigParams { holder_share_bps: 2_500, ..simple_params() });
    let (old, new) = (env.user(), env.user());
    let l = env.launch(&config, &old, 0);
    let t = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
    let me = t.kp.pubkey();
    env.send(&[env.holder_stake_ix(&l, &me, &t.base, 1 << 40)], &[&t.kp]).unwrap();
    hand_over(&mut env, &l, &old, &new);
    let fees = |env: &Env, who: &Address, to: &Address| env.claim_ix(&l, 6, who, to);
    let q = env.quote_mint;
    only_the_new_creator_claims(&mut env, &fees, &q, &old, &new, "fees with stakers");
}

#[test]
fn a_transferred_creator_claims_base_fees() {
    let mut env = Env::new();
    let (l, _, old, _, _) = two_base_fee_launches(&mut env);
    let new = env.user();
    hand_over(&mut env, &l, &old, &new);
    let claim = |env: &Env, who: &Address, to: &Address| env.base_claim_ix(&l, 10, who, to);
    only_the_new_creator_claims(&mut env, &claim, &l.mint, &old, &new, "base fees");
}

#[test]
fn vesting_with_only_a_cliff_unlocks_at_that_slot() {
    let mut env = Env::new();
    let p = ConfigParams { vest_cliff: 100, vest_duration: 0, ..simple_params() };
    let config = env.config(&p);
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    sell_out(&mut env, &l, &t);
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    env.send(&[env.graduate_ix(&l, &payer.pubkey(), &left)], &[&payer]).unwrap();
    let to = env.token_account(&l.mint, &creator.pubkey(), 0);
    let claim = env.vest_ix(&l, &creator.pubkey(), &to);
    env.warp(99);
    expect_code(env.send(std::slice::from_ref(&claim), &[&creator]), NOTHING_TO_CLAIM, "a slot before the cliff");
    env.warp(1);
    env.send(&[claim], &[&creator]).unwrap();
    assert_eq!(env.amount(&to), p.vest_amount, "all of it at the cliff");
}

/// Stakers earn from exactly 0.1% of the sale staked, not from a token less.
#[test]
fn the_smallest_stake_that_earns_is_exact() {
    let least = Config::new(holder_params()).unwrap().sale_amount / 1_000;
    for (stake, earns) in [(least - 1, false), (least, true)] {
        let mut env = Env::new();
        let config = env.config(&holder_params());
        let creator = env.user();
        let l = env.launch(&config, &creator, 0);
        let s = env.trader(&l, 1 << 62);
        env.trade(&l, Kind::BuyExactIn, &s, 1_000_000_000, 0, None).unwrap();
        let me = s.kp.pubkey();
        env.send(&[env.holder_stake_ix(&l, &me, &s.base, stake)], &[&s.kp]).unwrap();
        env.warp(model::HOLDER_LOCK_SLOTS);
        // Staking again counts the first stake as active.
        env.send(&[env.holder_stake_ix(&l, &me, &s.base, 1)], &[&s.kp]).unwrap();
        assert_eq!(env.curve(&l).holder_staked, stake);
        env.trade(&l, Kind::BuyExactIn, &s, 1_000_000_000, 0, None).unwrap();
        assert_eq!(env.curve(&l).holder_fees > 0, earns, "{stake} staked");
    }
}

/// Fees a launch could get stuck on. Configs made before create_config
/// refused it may have steps too small to reach the end: an exponential fee falling by 0.01% a
/// slot rounds up to itself above its end, so only the cap on steps ends the
/// loop. And a config without a dynamic fee may have a half-life of 0.
#[test]
fn old_launches_with_edge_case_fees_still_trade() {
    let slow = ConfigParams { fee_mode: FeeMode::Exponential, fee_period: 1, fee_reduction_bps: 5_000, ..simple_params() };
    let off = ConfigParams { dyn_max_bps: 0, dyn_half_life: 0, ..simple_params() };
    for p in [slow, off] {
        let mut env = Env::new();
        let config = env.config(&p);
        let mut c = Config::new(p).unwrap();
        if c.p.fee_mode == FeeMode::Exponential {
            c.p.fee_reduction_bps = 1;
            let mut account = env.svm.get_account(&config).unwrap();
            account.data[288..296].copy_from_slice(&1u64.to_le_bytes());
            env.svm.set_account(config, account).unwrap();
        }
        let creator = env.user();
        let l = env.launch(&config, &creator, 0);
        let t = env.trader(&l, 1 << 62);
        for wait in [0, 1, 64, 65, 10_000_000] {
            env.warp(wait);
            for (kind, a) in [(Kind::BuyExactIn, 1_000_000_000), (Kind::SellExactIn, 1_000_000)] {
                let mut want = env.curve(&l);
                want.trade(&c, kind, a, 0, env.slot(), false).unwrap();
                env.trade(&l, kind, &t, a, 0, None).unwrap();
                let got = env.curve(&l);
                assert_eq!((got.sold, got.reserve, got.creator_fees, got.platform_fees), (want.sold, want.reserve, want.creator_fees, want.platform_fees), "{kind:?} after {wait} slots");
            }
        }
    }
}

/// A few expensive tokens, so that one share earns more than one unit of
/// the quote: the upper halves of the fee sums count. Each step must match
/// the model, for stakers, positions and LP. And withdrawn liquidity is gone.
#[test]
fn large_fees_per_share_match_the_model() {
    let mut env = Env::new();
    let p = ConfigParams {
        total_supply: 1 << 24,
        vest_amount: 0,
        vest_cliff: 0,
        vest_duration: 0,
        fee_mode: FeeMode::Fixed,
        fee_start_bps: 1_000,
        fee_end_bps: 1_000,
        segments: vec![(1 << 22, 1 << 40, 1 << 23)],
        ..holder_params()
    };
    let config = env.config(&p);
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let (s, t) = (env.trader(&l, 1 << 50), env.trader(&l, 1 << 50));
    let me = s.kp.pubkey();
    let q = env.quote_mint;
    let to = env.token_account(&q, &me, 0);

    env.trade(&l, Kind::BuyExactOut, &s, 1 << 21, u64::MAX, None).unwrap();
    env.send(&[env.holder_stake_ix(&l, &me, &s.base, 1 << 21)], &[&s.kp]).unwrap();
    env.warp(model::HOLDER_ACTIVATION_SLOTS);
    env.send(&[env.holder_claim_ix(&l, &me, &to)], &[&s.kp]).unwrap();
    let position = holder_position(&l, &me);
    for _ in 0..3 {
        env.trade(&l, Kind::BuyExactOut, &t, 1 << 19, u64::MAX, None).unwrap();
        let (mut m, mut h) = (env.curve(&l), read_holder(&env.data(&position)));
        let had = env.amount(&to);
        let paid = m.holder_claim(&mut h, env.slot()).unwrap();
        assert!(paid > h.staked && h.snapshot >> 64 > 0, "more than a unit each: {paid}");
        env.send(&[env.holder_claim_ix(&l, &me, &to)], &[&s.kp]).unwrap();
        assert_eq!((env.amount(&to) - had, env.curve(&l), read_holder(&env.data(&position))), (paid, m, h));
    }

    let rest = (1 << 22) - env.curve(&l).sold;
    env.trade(&l, Kind::BuyExactOut, &t, rest, u64::MAX, None).unwrap();
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    env.send(&[env.graduate_ix(&l, &payer.pubkey(), &left)], &[&payer]).unwrap();
    let k = l.pool();
    assert_eq!(&env.data(&l.curve)[248..280], k.pool.as_ref(), "the curve records its pool");
    let d = env.data(&k.pool);
    assert_eq!(&d[8..40], l.curve.as_ref(), "the pool records its curve");
    assert_eq!(&d[136..168], env.recipient.pubkey().as_ref(), "and the platform's recipient");
    assert_eq!(Address::create_program_address(&[b"pool", l.mint.as_ref(), &[u64_at(&d, 248) as u8]], &pool_id()), Ok(k.pool), "and its bump");

    // Positions: add twice around the fees, claim, withdraw, and no more.
    let mut pool = read_pool(&d);
    let mut pos = model::Position::default();
    let at = position_address(&k.pool, &t.kp.pubkey());
    let mine = env.token_account(&q, &t.kp.pubkey(), 0);
    let same = |env: &Env, pool: &model::Pool, pos: &model::Position| {
        assert_eq!((&read_pool(&env.data(&k.pool)), &read_position(&env.data(&at))), (pool, pos));
    };
    for _ in 0..2 {
        pool.buy(1 << 40, 0).unwrap();
        env.send(&[env.swap_ix(&l, &t, 0, 1 << 40, 0)], &[&t.kp]).unwrap();
        pool.add(&mut pos, 1 << 45, 1 << 18, 0).unwrap();
        env.send(&[env.add_ix(&l, &t, 1 << 45, 1 << 18, 0)], &[&t.kp]).unwrap();
        same(&env, &pool, &pos);
    }
    assert!(pos.snapshot >> 64 > 0 && pos.pending > 0);
    let half = pos.shares / 2;
    for shares in [half, pos.shares - half] {
        pool.buy(1 << 40, 0).unwrap();
        env.send(&[env.swap_ix(&l, &t, 0, 1 << 40, 0)], &[&t.kp]).unwrap();
        pool.remove(&mut pos, shares, 0, 0).unwrap();
        env.send(&[env.remove_ix(&l, &at, &t, shares, 0, 0)], &[&t.kp]).unwrap();
        same(&env, &pool, &pos);
    }
    expect_code(env.send(&[env.remove_ix(&l, &at, &t, 1, 0, 0)], &[&t.kp]), ZERO_AMOUNT, "withdrawing what is gone");
    let paid = pool.claim(&mut pos).unwrap();
    env.send(&[env.pool_claim_ix(&l, &at, &t.kp.pubkey(), &mine)], &[&t.kp]).unwrap();
    assert_eq!(env.amount(&mine), paid);
    same(&env, &pool, &pos);

    // LP tokens: the mark of the fees already swept.
    env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
    let state = lp_keys(&l).state;
    let mut lp = read_lp(&env.data(&state));
    assert_eq!(lp, pool.enable_lp());
    assert!(lp.mark >> 64 > 0);
    let h = env.holder(&l, &t, 1 << 18);
    for _ in 0..2 {
        pool.add_lp(&mut lp, 1 << 45, 1 << 17, 0).unwrap();
        env.send(&[env.add_lp_ix(&l, &h, 1 << 45, 1 << 17, 0)], &[&h.t.kp]).unwrap();
        pool.buy_lp(&mut lp, 1 << 40, 0).unwrap();
        env.send(&[env.swap_ix(&l, &t, 0, 1 << 40, 0)], &[&t.kp]).unwrap();
        assert_eq!((read_pool(&env.data(&k.pool)), read_lp(&env.data(&state))), (pool.clone(), lp));
    }
}

/// With base fees, an exact-out buy can take exactly the last tokens: at
/// 50%, half of what is left. One token more is refused.
#[test]
fn an_exact_base_fee_buy_can_complete_the_sale() {
    let mut env = Env::new();
    let p = ConfigParams { fee_mode: FeeMode::Fixed, fee_start_bps: 5_000, fee_end_bps: 5_000, dyn_max_bps: 0, ..base_fee_params() };
    let config = env.config(&p);
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    let sale = Config::new(p).unwrap().sale_amount;
    expect_code(env.trade(&l, Kind::BuyExactOut, &t, sale / 2 + 1, u64::MAX, None), SOLD_OUT, "a token more");
    env.trade(&l, Kind::BuyExactOut, &t, sale / 2, u64::MAX, None).unwrap();
    let m = env.curve(&l);
    assert_eq!((m.sold, m.state), (sale, 1), "every token sold");
}

/// If a vault ever held less than the books say it owes, every instruction
/// that reads it stops. No instruction can cause that, so the test edits
/// the accounts.
#[test]
fn a_vault_short_of_its_books_stops_everything() {
    // Runs `ix` with the u64 at `at` in `key` set to `v`: its result and logs.
    fn with(env: &mut Env, ix: &Instruction, payer: &Address, key: &Address, at: usize, v: u64) -> (String, String) {
        unsigned(env, |env| {
            let mut a = env.svm.get_account(key).unwrap();
            a.data[at..at + 8].copy_from_slice(&v.to_le_bytes());
            env.svm.set_account(*key, a).unwrap();
            let all = [compute_limit(1_400_000), ix.clone()];
            let tx = Transaction::new_unsigned(Message::new_with_blockhash(&all, Some(payer), &env.svm.latest_blockhash()));
            let logs = env.svm.simulate_transaction(tx).map_or_else(|e| e.meta.logs, |_| vec![]).join("\n");
            (outcome(env, ix, payer), logs)
        })
    }
    const AMOUNT: usize = 64;
    const SUPPLY: usize = 36;
    let stops = |env: &mut Env, ix: &Instruction, payer: &Address, vault: &Address, owed: u64, says: &str| {
        assert_eq!(with(env, ix, payer, vault, AMOUNT, owed).0, "ok", "exactly what is owed");
        let (result, logs) = with(env, ix, payer, vault, AMOUNT, owed - 1);
        assert_ne!(result, "ok");
        assert!(logs.contains(says), "{says}: {result} {logs}");
    };
    // The curve's vaults, and the stakers'.
    let mut env = Env::new();
    let (l, _, s, _, _, _) = two_holder_launches(&mut env);
    let me = s.kp.pubkey();
    let m = env.curve(&l);
    let c = Config::new(holder_params()).unwrap();
    let buy = env.trade_ix(&l, Kind::BuyExactIn, &s, 1_000_000, 0, None);
    stops(&mut env, &buy, &me, &l.quote_vault, m.quote_owed() as u64, "the quote vault holds less than the curve owes");
    stops(&mut env, &buy, &me, &l.base_vault, c.p.total_supply - m.sold, "the base vault holds less than the curve owes");
    let stake = env.holder_stake_ix(&l, &me, &s.base, 1_000);
    stops(&mut env, &stake, &me, &holder_vault(&l), m.holder_staked + m.holder_inactive, "the holder vault holds less than is staked");
    // The pool's.
    let (l, _, creator, t, _) = graduated(&mut env);
    let p = l.pool();
    let me = t.kp.pubkey();
    env.send(&[env.swap_ix(&l, &t, 0, 1 << 33, 0)], &[&t.kp]).unwrap();
    let b = read_pool(&env.data(&p.pool));
    let owed = b.quote + b.fees_owed;
    let swap = env.swap_ix(&l, &t, 0, 1_000_000, 0);
    let says = "a pool vault holds less than the pool owes";
    stops(&mut env, &swap, &me, &p.quote_vault, owed, says);
    stops(&mut env, &swap, &me, &p.base_vault, b.base, says);
    let to = env.token_account(&env.quote_mint.clone(), &creator.pubkey(), 0);
    let claim = env.pool_claim_ix(&l, &p.creator_position, &creator.pubkey(), &to);
    assert_eq!(with(&mut env, &claim, &creator.pubkey(), &p.quote_vault, AMOUNT, owed).0, "ok");
    assert_eq!(with(&mut env, &claim, &creator.pubkey(), &p.quote_vault, AMOUNT, owed - 1).0, "ACCOUNTING", "pool claim_fees");
    // LP: no more in circulation than there are shares, and all that is staked in the vault.
    let payer = env.user();
    env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
    let k = lp_keys(&l);
    let h = env.holder(&l, &t, 1 << 45);
    let me = h.t.kp.pubkey();
    let shares = read_pool(&env.data(&p.pool)).shares;
    let add = env.add_lp_ix(&l, &h, 1 << 34, 1 << 45, 0);
    assert_eq!(with(&mut env, &add, &me, &k.mint, SUPPLY, shares).0, "ok");
    assert_eq!(with(&mut env, &add, &me, &k.mint, SUPPLY, shares + 1).0, "ACCOUNTING", "more LP than shares");
    env.send(&[add], &[&h.t.kp]).unwrap();
    let position = position_address(&p.pool, &me);
    env.send(&[env.stake_ix(&l, &position, &h, 1 << 20)], &[&h.t.kp]).unwrap();
    let staked = env.amount(&k.vault);
    let unstake = env.unstake_ix(&l, &position, &me, &h.lp, 1 << 10);
    assert_eq!(with(&mut env, &unstake, &me, &k.vault, AMOUNT, staked).0, "ok");
    assert_eq!(with(&mut env, &unstake, &me, &k.vault, AMOUNT, staked - 1).0, "ACCOUNTING", "staked LP missing");
}

#[test]
fn config_creation_refuses_every_substitution() {
    let mut env = Env::new();
    let (partner, q) = (env.partner.pubkey(), env.quote_mint);
    let other_quote = Address::new_unique();
    env.set_mint(&other_quote, 6, token_program());
    let ix = env.config_ix(&partner, 1, &simple_params(), &q);
    let alt = env.config_ix(&partner, 2, &simple_params(), &other_quote);
    check_refusals(&mut env, &ix, &alt, "create_config");
}

#[test]
fn a_launch_naming_the_partner_refuses_every_substitution() {
    let mut env = Env::new();
    let config = env.config(&ConfigParams { metadata_policy: 2, ..simple_params() });
    let creator = env.user();
    let (curve, curve2) = (env.blank_curve(), env.blank_curve());
    let ix = env.launch_ix(&Launch::new(curve.pubkey(), config, creator.pubkey()), 2);
    let alt = env.launch_ix(&Launch::new(curve2.pubkey(), config, creator.pubkey()), 2);
    check_refusals(&mut env, &ix, &alt, "launch, policy 2");
}

/// Only a curve's own authority can open its pool, and it signs only inside
/// graduate. Here the test signs for it, to reach the checks after that.
#[test]
fn opening_a_pool_refuses_every_substitution() {
    let mut env = Env::new();
    let (l, l2, _, t, t2) = two_launches(&mut env);
    sell_out(&mut env, &l, &t);
    sell_out(&mut env, &l2, &t2);
    let payer = env.user().pubkey();
    let q = env.quote_mint;
    let open = |l: &Launch, quote: u64, base: u64| {
        let mut ix = ix_open(l, &l.pool(), &payer);
        ix.accounts[7].pubkey = q;
        ix.accounts[10].is_signer = true;
        ix.data = words(0, &[quote, base]);
        ix
    };
    check_refusals(&mut env, &open(&l, 1 << 30, 1 << 40), &open(&l2, 1 << 30, 1 << 40), "open");
    unsigned(&mut env, |env| {
        for (quote, base) in [(0, 1 << 40), (1 << 30, 0)] {
            assert_eq!(outcome(env, &open(&l, quote, base), &payer), "ZERO_AMOUNT", "opening with {quote} and {base}");
        }
    });
}

/// Every number of a config at its limit, and one past it. `numbers` are
/// the config's 20 numbers in the instruction's order, `segments` its
/// segments, each (end, virtual quote, virtual base).
#[test]
fn config_limits_are_exact() {
    let mut env = Env::new();
    let p = simple_params();
    let c = Config::new(p.clone()).unwrap();
    let needed = c.sale_amount + c.pool_tokens + p.vest_amount;
    let ix = env.config_ix(&env.partner.pubkey(), 0, &p, &env.quote_mint);
    let payer = env.partner.pubkey();
    let with = |numbers: &[(usize, u64)], segments: Option<&[u64]>| {
        let mut ix = ix.clone();
        for &(n, v) in numbers {
            ix.data[80 + 8 * n..88 + 8 * n].copy_from_slice(&v.to_le_bytes());
        }
        if let Some(s) = segments {
            ix.data.truncate(240);
            ix.data.extend_from_slice(&(s.len() as u64 / 3).to_le_bytes());
            ix.data.extend(s.iter().flat_map(|w| w.to_le_bytes()));
        }
        ix
    };
    const FIXED: [(usize, u64); 4] = [(10, 0), (11, 100), (12, 100), (13, 0)];
    const EXPONENTIAL: (usize, u64) = (10, 2);
    const TERM: u64 = model::MAX_TERM_SLOTS;
    const HALF_LIFE: u64 = model::MAX_HALF_LIFE_SLOTS;
    let ok: &[&[(usize, u64)]] = &[
        &[(0, 6)], &[(0, 9)], &[(1, (1 << 63) - 1)], &[(1, needed)],
        &[(5, 1_000)], &[(6, 10_000)], &[(7, 10_000)], &[(8, 1)], &[(8, 1_000)], &[(9, 2)],
        &FIXED, &[(11, 5_000)], &[(12, 2_000)], &[(13, 1)],
        &[EXPONENTIAL, (14, 473)], &[EXPONENTIAL, (14, 9_999)],
        &[EXPONENTIAL, (12, 1), (14, 9_999)], &[EXPONENTIAL, (11, 0), (12, 0), (14, 1)], &[EXPONENTIAL, (13, TERM), (14, 9_999)],
        &[(15, 2_000)], &[(16, 100_000)], &[(15, 0), (17, 0)], &[(17, 1)],
        &[(18, 10_000)], &[(19, 5_000)], &[(2, 0), (3, 0), (4, 0)],
        &[(3, TERM)], &[(4, TERM)], &[(3, TERM), (4, TERM)], &[(13, TERM)], &[(17, HALF_LIFE)], &[(15, 0), (17, HALF_LIFE)],
    ];
    let bad: &[&[(usize, u64)]] = &[
        &[(0, 5)], &[(0, 10)], &[(1, 1 << 63)], &[(1, needed - 1)],
        &[(5, 1_001)], &[(6, 10_001)], &[(7, 10_001)], &[(8, 0)], &[(8, 1_001)], &[(9, 3)],
        &[FIXED[0], FIXED[1], (12, 99), FIXED[3]], &[(11, 5_001)], &[(12, 2_001)], &[(13, 0)],
        &[EXPONENTIAL, (14, 0)], &[EXPONENTIAL, (14, 10_000)],
        // Steps too small to reach the end, or an end of 0, which rounding up never reaches.
        &[EXPONENTIAL, (14, 472)], &[EXPONENTIAL, (14, 1)], &[EXPONENTIAL, (12, 0), (14, 9_999)],
        &[(15, 2_001)], &[(16, 100_001)], &[(17, 0)],
        &[(18, 10_001)], &[(19, 5_001)], &[(2, 0), (3, 1), (4, 0)], &[(2, 0), (3, 0), (4, 1)],
        &[(3, TERM + 1)], &[(4, TERM + 1)], &[(13, TERM + 1)], &[(17, HALF_LIFE + 1)],
        &[(3, u64::MAX)], &[(4, u64::MAX)], &[(13, u64::MAX)], &[(17, u64::MAX)],
        &[(15, 0), (17, HALF_LIFE + 1)], &[FIXED[0], FIXED[1], FIXED[2], (13, TERM + 1)],
    ];
    // Segments: a quote total just inside and outside 2^63, a second segment
    // ending where the first did, and a raise too small to open a pool with.
    let (rest, len) = (1u64 << 21, 1u64 << 36);
    let steep = |vq: u64| vec![len, vq, len + rest];
    let flat = vec![400_000_000_000_000, 20_000_000_000, 1_000_000_000_000_000];
    let twice = [flat.clone(), flat.clone()].concat();
    let dust = vec![400_000_000_000_000, 1_000, 1_000_000_000_000_000];
    unsigned(&mut env, |env| {
        for n in ok {
            assert_eq!(outcome(env, &with(n, None), &payer), "ok", "numbers {n:?}");
        }
        for n in bad {
            assert_eq!(outcome(env, &with(n, None), &payer), "BAD_PARAMS", "numbers {n:?}");
        }
        for (s, want) in [
            (&flat, "ok"),
            (&steep((1 << 48) - 1), "ok"),
            (&steep(1 << 48), "BAD_PARAMS"),
            (&twice, "BAD_PARAMS"),
            (&dust, "BAD_PARAMS"),
        ] {
            assert_eq!(outcome(env, &with(&[], Some(s)), &payer), want, "segments {s:?}");
        }
        // Each limit where nothing else refuses the config: a virtual quote
        // of 0 (tokens for free) or over 2^48, virtual tokens over 2^60, a
        // pool of under 2^20 tokens.
        let free = |vq: u64| vec![400_000_000_000_000, vq, 1_000_000_000_000_000, 700_000_000_000_000, 60_000_000_000, 1_200_000_000_000_000];
        let wide = |vt: u64| vec![400_000_000_000_000, 2_000_000_000_000, vt];
        let small = |half: u64| vec![half, 1 << 22, 2 * half];
        let (supply, no_fee) = ((1, 1 << 62), (5, 0));
        for (s, want) in [
            (free(1), "ok"),
            (free(0), "BAD_PARAMS"),
            (free(1 << 48), "ok"),
            (free((1 << 48) + 1), "BAD_PARAMS"),
            (wide(1 << 60), "ok"),
            (wide((1 << 60) + 1), "BAD_PARAMS"),
            (small(1 << 21), "ok"),
            (small((1 << 21) - 2), "BAD_PARAMS"),
            // The product before the last division: 2^20, and one less.
            (vec![1 << 22, 1 << 21, 1 << 23], "ok"),
            (vec![1 << 22, (1 << 21) - 2, 1 << 23], "BAD_PARAMS"),
        ] {
            assert_eq!(outcome(env, &with(&[supply, no_fee], Some(&s)), &payer), want, "segments {s:?}");
        }
        // Unknown bits of the fee mode, beside bits that allow the rest.
        const CPMM: u64 = 64;
        for (mode, pool_fee, want) in [
            (1, 30, "ok"),
            (1 | 1 << 8, 30, "BAD_PARAMS"),
            (1 | 1 << 15, 30, "BAD_PARAMS"),
            (1 | CPMM, 0, "ok"),
            (1 | CPMM | 1 << 48, 0, "BAD_PARAMS"),
            (1 | CPMM | 1 << 63, 0, "BAD_PARAMS"),
        ] {
            assert_eq!(outcome(env, &with(&[(10, mode), (8, pool_fee)], None), &payer), want, "fee mode {mode:#x}");
        }
        // No segments, or more than 16.
        let many: Vec<u64> = (1..=17u64).flat_map(|i| [i << 40, 20_000_000_000 * i, 1 << 50]).collect();
        assert_eq!(outcome(env, &with(&[], Some(&[])), &payer), "BAD_DATA", "no segments");
        assert_eq!(outcome(env, &with(&[], Some(&many)), &payer), "BAD_DATA", "17 segments");
    });
}

/// Fees or leftover sent to the zero address could never be claimed. One
/// set byte anywhere makes it another address.
#[test]
fn a_config_refuses_zero_payees() {
    let mut env = Env::new();
    let payer = env.partner.pubkey();
    let ix = env.config_ix(&payer, 0, &simple_params(), &env.quote_mint);
    unsigned(&mut env, |env| {
        for (at, what) in [(16, "fee recipient"), (48, "leftover receiver")] {
            let mut bad = ix.clone();
            bad.data[at..at + 32].fill(0);
            assert_eq!(outcome(env, &bad, &payer), "BAD_PARAMS", "no {what}");
            for i in 0..32 {
                bad.data[at + i] = 1;
                assert_eq!(outcome(env, &bad, &payer), "ok", "{what} with only byte {i} set");
                bad.data[at + i] = 0;
            }
        }
    });
}

#[test]
fn launch_names_have_exact_limits() {
    let mut env = Env::new();
    let config = env.config(&simple_params());
    let (creator, curve) = (env.user().pubkey(), env.blank_curve().pubkey());
    let ix = env.launch_ix(&Launch::new(curve, config, creator), 0);
    unsigned(&mut env, |env| {
        for (name, symbol, uri, want) in [
            (1, 1, 0, "ok"),
            (32, 10, 200, "ok"),
            (0, 1, 0, "BAD_PARAMS"),
            (33, 1, 0, "BAD_PARAMS"),
            (1, 0, 0, "BAD_PARAMS"),
            (1, 11, 0, "BAD_PARAMS"),
            (1, 1, 201, "BAD_PARAMS"),
        ] {
            let mut ix = ix.clone();
            ix.data = words(1, &[name, symbol, uri]);
            ix.data.resize(280, b'a');
            assert_eq!(outcome(env, &ix, &creator), want, "lengths {name}, {symbol}, {uri}");
        }
    });
}

#[test]
fn both_programs_refuse_no_accounts_and_too_many() {
    let mut env = Env::new();
    let payer = env.user().pubkey();
    unsigned(&mut env, |env| {
        for (program, most) in [(launchpad_id(), 22), (pool_id(), 16)] {
            for n in [0, most + 1] {
                let accounts = (0..n).map(|_| AccountMeta::new_readonly(Address::new_unique(), false)).collect();
                // An unknown instruction, so only the count is wrong with it.
                assert_eq!(outcome(env, &ix(program, words(99, &[]), accounts), &payer), "WRONG_ACCOUNT_COUNT", "{n} accounts");
            }
        }
    });
}

/// A launch and a trade each check the count before reading any account:
/// the sizes the table of refusals (one account more or less) doesn't try.
#[test]
fn a_launch_or_trade_with_far_too_few_or_many_accounts_is_refused() {
    let mut env = Env::new();
    let (l, _, _, t, _) = two_launches(&mut env);
    let payer = env.user().pubkey();
    let referrer = env.token_account(&env.quote_mint.clone(), &Address::new_unique(), 0);
    let trade = env.trade_ix(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, Some(referrer));
    let launch = ix(launchpad_id(), launch_data("A", "B", "C"), trade.accounts[..1].to_vec());
    unsigned(&mut env, |env| {
        assert_eq!(outcome(env, &launch, &payer), "WRONG_ACCOUNT_COUNT", "a launch with one account");
        assert_eq!(outcome(env, &trade, &payer), "ok");
        let mut bad = trade.clone();
        for _ in 0..2 {
            bad.accounts.push(AccountMeta::new_readonly(Address::new_unique(), false));
        }
        assert_eq!(outcome(env, &bad, &payer), "WRONG_ACCOUNT_COUNT", "a trade with twelve accounts");
    });
}

/// The pool's own limits: at each the instruction goes through, and one
/// unit past it is refused by the check that says so.
#[test]
fn pool_limits_are_exact() {
    let mut env = Env::new();
    let (l, _, _, t, _) = graduated(&mut env);
    let me = t.kp.pubkey();
    let key = l.pool().pool;
    let pool = read_pool(&env.data(&key));
    let amount = 1_000_000_000;
    let bought = pool.clone().buy(amount, 0).unwrap();
    let sold = pool.clone().sell(amount, 0).unwrap();
    let mut held = model::Position::default();
    let (shares, _, _) = pool.clone().add(&mut held, amount, 1 << 50, 0).unwrap();
    unsigned(&mut env, |env| {
        for (ix, want, what) in [
            (env.swap_ix(&l, &t, 0, amount, bought), "ok", "a buy at its limit"),
            (env.swap_ix(&l, &t, 0, amount, bought + 1), "SLIPPAGE", "a buy past its limit"),
            (env.swap_ix(&l, &t, 1, amount, sold), "ok", "a sell at its limit"),
            (env.swap_ix(&l, &t, 1, amount, sold + 1), "SLIPPAGE", "a sell past its limit"),
            (env.swap_ix(&l, &t, 2, amount, 0), "BAD_PARAMS", "a third side"),
            (env.add_ix(&l, &t, amount, 1 << 50, shares), "ok", "adding at the limit"),
            (env.add_ix(&l, &t, amount, 1 << 50, shares + 1), "SLIPPAGE", "adding past the limit"),
        ] {
            assert_eq!(outcome(env, &ix, &me), want, "{what}");
        }
    });
    env.send(&[env.add_ix(&l, &t, amount, 1 << 50, 0)], &[&t.kp]).unwrap();
    let position = position_address(&key, &me);
    let pool = read_pool(&env.data(&key));
    let (quote, base) = pool.clone().remove(&mut held.clone(), shares, 0, 0).unwrap();
    unsigned(&mut env, |env| {
        for (n, q, b, want) in [
            (shares, quote, base, "ok"),
            (shares, quote + 1, base, "SLIPPAGE"),
            (shares, quote, base + 1, "SLIPPAGE"),
            (shares + 1, 0, 0, "ZERO_AMOUNT"),
            (0, 0, 0, "ZERO_AMOUNT"),
        ] {
            assert_eq!(outcome(env, &env.remove_ix(&l, &position, &t, n, q, b), &me), want, "removing {n} for {q} and {b}");
        }
    });
    // The same with liquidity tokens.
    let payer = env.user();
    env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
    let h = env.holder(&l, &t, 1 << 45);
    let me = h.t.kp.pubkey();
    let pool = read_pool(&env.data(&key));
    let mut lp = pool.enable_lp();
    let (minted, _, _) = pool.clone().add_lp(&mut lp.clone(), amount, 1 << 45, 0).unwrap();
    unsigned(&mut env, |env| {
        for (quote, min, want) in [(amount, minted, "ok"), (amount, minted + 1, "SLIPPAGE"), (0, 0, "ZERO_AMOUNT")] {
            assert_eq!(outcome(env, &env.add_lp_ix(&l, &h, quote, 1 << 45, min), &me), want, "LP for {quote}, at least {min}");
        }
    });
    env.send(&[env.add_lp_ix(&l, &h, amount, 1 << 45, 0)], &[&h.t.kp]).unwrap();
    let pool = read_pool(&env.data(&key));
    let (quote, base) = pool.clone().remove_lp(&mut lp, minted, 0, 0).unwrap();
    let position = position_address(&key, &me);
    unsigned(&mut env, |env| {
        for (n, q, b, want) in [
            (minted, quote, base, "ok"),
            (minted, quote + 1, base, "SLIPPAGE"),
            (minted, quote, base + 1, "SLIPPAGE"),
            (minted + 1, 0, 0, "ZERO_AMOUNT"),
            (0, 0, 0, "ZERO_AMOUNT"),
        ] {
            assert_eq!(outcome(env, &env.remove_lp_ix(&l, &h, n, q, b), &me), want, "burning {n} for {q} and {b}");
        }
        assert_eq!(outcome(env, &env.stake_ix(&l, &position, &h, 0), &me), "ZERO_AMOUNT", "staking nothing");
    });
    env.send(&[env.stake_ix(&l, &position, &h, minted)], &[&h.t.kp]).unwrap();
    unsigned(&mut env, |env| {
        for (n, want) in [(minted, "ok"), (minted + 1, "ZERO_AMOUNT"), (0, "ZERO_AMOUNT")] {
            assert_eq!(outcome(env, &env.unstake_ix(&l, &position, &me, &h.lp, n), &me), want, "unstaking {n}");
        }
    });
}

/// The token program with one fault: the balance or supply of `frozen`
/// never changes (src/faulty_token.rt).
fn faulty_token(frozen: &Address) -> Vec<u8> {
    let key: String = frozen.as_ref().iter().map(|b| format!("\\x{b:02x}")).collect();
    compile_stand_in("faulty_token.rt", &include_str!("../src/faulty_token.rt").replace("FROZEN_KEY", &key))
}

/// Compiles a stand-in program from tests/src.
fn compile_stand_in(name: &str, src: &str) -> Vec<u8> {
    let mut read = |name: &str| match name {
        "cpi.rt" => Some(include_str!("../../programs/v3/cpi.rt").to_string()),
        "curve.rt" => Some(include_str!("../../programs/v3/curve.rt").to_string()),
        "state.rt" => Some(include_str!("../../programs/v3/state.rt").to_string()),
        _ => None,
    };
    let out = rattlec::compile_files(name, src, &mut read, rattlec::Options::default()).unwrap_or_else(|e| panic!("{}", e.render()));
    rattlec::elf::write(&out)
}

/// `ix` goes through, and is refused with `want` when the token program
/// leaves any one of `accounts` unmoved. Each holds some extra, as anyone
/// can send tokens to a vault, so a missing payment isn't simply short.
fn books_catch(env: &mut Env, ix: &Instruction, payer: &Address, accounts: &[Address], want: &str, what: &str) {
    unsigned(env, |env| {
        env.svm.add_program(token_program(), &faulty_token(&Address::new_unique())).unwrap();
        assert_eq!(outcome(env, ix, payer), "ok", "{what}: with every balance right");
        for (i, key) in accounts.iter().enumerate() {
            let before = env.svm.get_account(key);
            if let Some(mut a) = before.clone().filter(|a| a.data.len() == 165) {
                let more = u64_at(&a.data, 64) + (1 << 61);
                a.data[64..72].copy_from_slice(&more.to_le_bytes());
                env.svm.set_account(*key, a).unwrap();
            }
            env.svm.add_program(token_program(), &faulty_token(key)).unwrap();
            assert_eq!(outcome(env, ix, payer), want, "{what}: account {i} unmoved");
            if let Some(a) = before {
                env.svm.set_account(*key, a).unwrap();
            }
        }
    });
}

/// The checks after each transfer: whatever the token program does, a vault
/// that didn't move as the books did stops the instruction.
#[test]
fn the_books_catch_a_transfer_that_did_not_happen() {
    let mut env = Env::new();
    let (l, _, creator, t, _) = two_launches(&mut env);
    let (q, me, recipient) = (env.quote_mint, t.kp.pubkey(), env.recipient.pubkey());
    let vaults = [l.quote_vault, l.base_vault];
    for (kind, a, b) in [(Kind::BuyExactIn, 1_000_000_000, 0), (Kind::SellExactIn, 1_000_000, 0)] {
        let ix = env.trade_ix(&l, kind, &t, a, b, None);
        books_catch(&mut env, &ix, &me, &vaults, "ACCOUNTING", &format!("{kind:?}"));
    }
    for (tag, who) in [(6, creator.pubkey()), (7, recipient)] {
        let to = env.token_account(&q, &who, 0);
        let ix = env.claim_ix(&l, tag, &who, &to);
        books_catch(&mut env, &ix, &who, &vaults[..1], "ACCOUNTING", "claim_fees");
    }
    sell_out(&mut env, &l, &t);
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    let ix = env.graduate_ix(&l, &payer.pubkey(), &left);
    let p = l.pool();
    books_catch(&mut env, &ix, &payer.pubkey(), &vaults, "ACCOUNTING", "graduate");
    books_catch(&mut env, &ix, &payer.pubkey(), &[p.quote_vault, p.base_vault], "pool:ACCOUNTING", "graduate, the pool's vaults");
    env.send(&[ix], &[&payer]).unwrap();
    env.warp(10_000);
    let to = env.token_account(&l.mint, &creator.pubkey(), 0);
    let ix = env.vest_ix(&l, &creator.pubkey(), &to);
    books_catch(&mut env, &ix, &creator.pubkey(), &vaults[1..], "ACCOUNTING", "claim_vesting");

    // The pool.
    let vaults = [p.quote_vault, p.base_vault];
    for side in [0, 1] {
        let ix = env.swap_ix(&l, &t, side, 1_000_000_000, 0);
        books_catch(&mut env, &ix, &me, &vaults, "ACCOUNTING", "swap");
    }
    let ix = env.add_ix(&l, &t, 1_000_000_000, 1 << 50, 0);
    books_catch(&mut env, &ix, &me, &vaults, "ACCOUNTING", "add_liquidity");
    env.send(&[ix], &[&t.kp]).unwrap();
    let ix = env.remove_ix(&l, &position_address(&p.pool, &me), &t, 1_000_000, 0, 0);
    books_catch(&mut env, &ix, &me, &vaults, "ACCOUNTING", "remove_liquidity");
    env.send(&[env.swap_ix(&l, &t, 0, 1_000_000_000_000, 0)], &[&t.kp]).unwrap();
    let to = env.token_account(&q, &creator.pubkey(), 0);
    let ix = env.pool_claim_ix(&l, &p.creator_position, &creator.pubkey(), &to);
    books_catch(&mut env, &ix, &creator.pubkey(), &vaults[..1], "ACCOUNTING", "pool claim_fees");

    // Liquidity tokens: the supply and the stake vault too.
    let k = lp_keys(&l);
    let ix = env.enable_lp_ix(&l, &payer.pubkey());
    books_catch(&mut env, &ix, &payer.pubkey(), &[k.mint, k.vault], "ACCOUNTING", "enable_lp");
    env.send(&[ix], &[&payer]).unwrap();
    let h = env.holder(&l, &t, 1 << 45);
    let me = h.t.kp.pubkey();
    let books = [p.quote_vault, p.base_vault, k.mint];
    let ix = env.add_lp_ix(&l, &h, 1 << 34, 1 << 45, 0);
    books_catch(&mut env, &ix, &me, &books, "ACCOUNTING", "add_liquidity_lp");
    env.send(&[ix], &[&h.t.kp]).unwrap();
    let ix = env.remove_lp_ix(&l, &h, 1 << 20, 0, 0);
    books_catch(&mut env, &ix, &me, &books, "ACCOUNTING", "remove_liquidity_lp");
    let position = position_address(&p.pool, &me);
    let ix = env.stake_ix(&l, &position, &h, 1 << 20);
    books_catch(&mut env, &ix, &me, &[k.vault], "ACCOUNTING", "stake");
    env.send(&[ix], &[&h.t.kp]).unwrap();
    let ix = env.unstake_ix(&l, &position, &me, &h.lp, 1 << 10);
    books_catch(&mut env, &ix, &me, &[k.vault], "ACCOUNTING", "unstake");
}

#[test]
fn the_books_catch_a_base_fee_or_reward_that_was_not_paid() {
    let mut env = Env::new();
    let (l, _, creator, _, _) = two_base_fee_launches(&mut env);
    for (tag, who) in [(10, creator.pubkey()), (11, env.recipient.pubkey())] {
        let to = env.token_account(&l.mint, &who, 0);
        let ix = env.base_claim_ix(&l, tag, &who, &to);
        books_catch(&mut env, &ix, &who, &[l.base_vault], "ACCOUNTING", "claim_base_fees");
    }
    let (l, _, s, _, to, _) = two_holder_launches(&mut env);
    let me = s.kp.pubkey();
    let ix = env.holder_stake_ix(&l, &me, &s.base, 1_000);
    books_catch(&mut env, &ix, &me, &[holder_vault(&l)], "ACCOUNTING", "holder_stake");
    let ix = env.holder_claim_ix(&l, &me, &to);
    books_catch(&mut env, &ix, &me, &[l.quote_vault], "ACCOUNTING", "holder_claim");
    env.warp(model::HOLDER_LOCK_SLOTS);
    let ix = env.holder_unstake_ix(&l, &me, &s.base, 1_000);
    books_catch(&mut env, &ix, &me, &[holder_vault(&l)], "ACCOUNTING", "holder_unstake");
}

/// Sells out `l` with trader `t`.
fn sell_out(env: &mut Env, l: &Launch, t: &Trader) {
    let rest = Config::new(simple_params()).unwrap().sale_amount - env.curve(l).sold;
    env.trade(l, Kind::BuyExactOut, t, rest, u64::MAX, None).unwrap();
}

#[test]
fn graduation_refuses_every_substitution() {
    let mut env = Env::new();
    let (l, l2, creator, t, t2) = two_launches(&mut env);
    sell_out(&mut env, &l, &t);
    sell_out(&mut env, &l2, &t2);
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    let left2 = env.token_account(&l2.mint, &env.leftover.pubkey(), 0);
    // Pre-fund the pool's addresses: graduation still works.
    let p = l.pool();
    let ixs: Vec<_> = [p.pool, p.base_vault, p.quote_vault, p.creator_position, p.platform_position].iter().map(|k| transfer(&payer.pubkey(), k, 1_000_000)).collect();
    env.send(&ixs, &[&payer]).unwrap();
    let ix = env.graduate_ix(&l, &payer.pubkey(), &left);
    let alt = env.graduate_ix(&l2, &payer.pubkey(), &left2);
    // Any token account of the leftover receiver's for the mint will do.
    matrix(&mut env, &ix, &alt, &[&payer], &[8], "graduate");
    // The leftover goes only to the configured receiver.
    let _ = creator;
    // Vesting.
    let creator_base = env.token_account(&l.mint, &creator.pubkey(), 0);
    let creator_base2 = env.token_account(&l2.mint, &creator.pubkey(), 0);
    env.warp(10_000);
    let ix = env.vest_ix(&l, &creator.pubkey(), &creator_base);
    let alt = env.vest_ix(&l2, &creator.pubkey(), &creator_base2);
    matrix(&mut env, &ix, &alt, &[&creator], &[3], "claim_vesting");
    let mallory = env.user();
    let mb = env.token_account(&l.mint, &mallory.pubkey(), 0);
    expect_code(env.send(&[env.vest_ix(&l, &mallory.pubkey(), &mb)], &[&mallory]), WRONG_OWNER, "someone else's vesting");
}

#[test]
fn the_leftover_goes_only_to_the_receiver() {
    let mut env = Env::new();
    let (l, _, _, t, _) = two_launches(&mut env);
    sell_out(&mut env, &l, &t);
    let payer = env.user();
    let mine = env.token_account(&l.mint, &payer.pubkey(), 0);
    let ix = env.graduate_ix(&l, &payer.pubkey(), &mine);
    expect_code(env.send(&[ix], &[&payer]), WRONG_OWNER, "the leftover to someone else");
}

fn spl_transfer(from: &Address, to: &Address, owner: &Address, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    ix(token_program(), data, vec![AccountMeta::new(*from, false), AccountMeta::new(*to, false), AccountMeta::new_readonly(*owner, true)])
}

/// Base tokens sent straight to a curve's base vault sit outside its books:
/// trading, sell-out, graduation and vesting all still work, and the
/// donation stays where it is. (Second review, F1: the vault's balance had
/// to equal the books exactly, so one donated token stopped the launch for
/// good, and after sell-out stranded everything it raised.)
#[test]
fn base_tokens_donated_to_the_curve_do_not_block_trading() {
    let mut env = Env::new();
    let (l, _, _, t, _) = two_launches(&mut env);
    env.send(&[spl_transfer(&t.base, &l.base_vault, &t.kp.pubkey(), 1)], &[&t.kp]).unwrap();
    env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
    env.trade(&l, Kind::SellExactIn, &t, 1_000_000_000, 0, None).unwrap();
    let c = Config::new(simple_params()).unwrap();
    assert_eq!(env.amount(&l.base_vault), c.p.total_supply - env.curve(&l).sold + 1, "the donated token stays, outside the books");
    sell_out(&mut env, &l, &t);
}

#[test]
fn base_tokens_donated_to_the_curve_do_not_block_graduation_or_vesting() {
    let mut env = Env::new();
    let (l, _, creator, t, _) = two_launches(&mut env);
    sell_out(&mut env, &l, &t);
    env.send(&[spl_transfer(&t.base, &l.base_vault, &t.kp.pubkey(), 7)], &[&t.kp]).unwrap();
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    let ix = env.graduate_ix(&l, &payer.pubkey(), &left);
    env.send(&[ix], &[&payer]).unwrap();
    // More after graduation; vesting still pays out, in full.
    env.send(&[spl_transfer(&t.base, &l.base_vault, &t.kp.pubkey(), 3)], &[&t.kp]).unwrap();
    env.warp(10_000_000);
    let cb = env.token_account(&l.mint, &creator.pubkey(), 0);
    env.send(&[env.vest_ix(&l, &creator.pubkey(), &cb)], &[&creator]).unwrap();
    let c = Config::new(simple_params()).unwrap();
    assert_eq!(env.amount(&cb), c.p.vest_amount);
    assert_eq!(env.amount(&l.base_vault), 10, "only the donations are left");
}

/// A platform that doesn't want referrals (which a trader can always name
/// themself for) turns them off with `referral_share_bps = 0`: a named
/// referrer is then paid nothing, and the platform keeps its whole share.
/// (Second review, F3.)
#[test]
fn referrals_can_be_turned_off() {
    let mut env = Env::new();
    let mut p = simple_params();
    p.referral_share_bps = 0;
    let config = env.config(&p);
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    let q = env.quote_mint;
    let mine = env.token_account(&q, &t.kp.pubkey(), 0);
    env.warp(100);
    env.trade(&l, Kind::BuyExactIn, &t, 10_000_000_000, 0, Some(mine)).unwrap();
    assert_eq!(env.amount(&mine), 0, "no referral share");
    assert!(env.curve(&l).platform_fees > 0);
}

/// Metadata policy 2 (the partner may update): a partner can launch on its
/// own config, and then holds the update authority as the creator.
/// (Second review, F4: it had to name itself twice and was refused as a
/// duplicate account.)
#[test]
fn a_partner_can_launch_on_its_own_policy_2_config() {
    let mut env = Env::new();
    let mut p = simple_params();
    p.metadata_policy = 2;
    let config = env.config(&p);
    let partner = env.partner.insecure_clone();
    let (l, r) = env.try_launch(&config, &partner, 0);
    r.unwrap();
    let meta = env.data(&metadata_address(&l.mint));
    assert_eq!(&meta[1..33], partner.pubkey().as_ref(), "the partner is the update authority");
    // Someone else still has to name the partner.
    let creator = env.user();
    let (_, r) = env.try_launch(&config, &creator, 0);
    expect_code(r, WRONG_ACCOUNT_COUNT, "policy 2 without the partner");
}

/// Every account the programs create holds exactly the runtime's rent
/// minimum, read from the rent sysvar, at whatever rent the cluster
/// charges: a wrapped-SOL vault starts at a zero balance. Tried at today's
/// rent and at the older, higher one.
#[test]
fn new_accounts_hold_exactly_the_rent_minimum() {
    for per_byte in [None, Some(6_960)] {
        let mut env = Env::native();
        if let Some(b) = per_byte {
            let mut r: solana_rent::Rent = env.svm.get_sysvar();
            r.lamports_per_byte = b;
            env.svm.set_sysvar(&r);
        }
        let config = env.config(&simple_params());
        let creator = env.user();
        let l = env.launch(&config, &creator, 0);
        let t = env.trader(&l, 1 << 62);
        sell_out(&mut env, &l, &t);
        let payer = env.user();
        let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
        let ix = env.graduate_ix(&l, &payer.pubkey(), &left);
        env.send(&[ix], &[&payer]).unwrap();
        let p = l.pool();
        for key in [l.mint, l.base_vault, l.quote_vault, p.pool, p.base_vault, p.quote_vault, config] {
            let a = env.svm.get_account(&key).unwrap();
            // A wrapped-SOL account's lamports include the SOL it holds.
            let held = if a.data.len() == 165 && a.data[0..32] == *native_mint().as_ref() { env.amount(&key) } else { 0 };
            assert_eq!(a.lamports - held, env.svm.minimum_balance_for_rent_exemption(a.data.len()), "{key} at {per_byte:?}");
        }
    }
}

/// Wrapped SOL: SOL sent to the pool's quote-vault address before
/// graduation becomes part of the vault's balance when it's initialized (a
/// native account's balance is its lamports above the rent reserve). That
/// donation must not stop the pool from opening, and the pool's books count
/// only what the curve moved in.
#[test]
fn wrapped_sol_donated_to_the_pool_vault_does_not_block_graduation() {
    let mut env = Env::native();
    let config = env.config(&simple_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    sell_out(&mut env, &l, &t);
    let c = Config::new(simple_params()).unwrap();
    let g = env.curve(&l).graduate(&c, env.slot()).unwrap();
    let p = l.pool();
    let payer = env.user();
    let donation = 5 * SOL;
    env.send(&[transfer(&payer.pubkey(), &p.quote_vault, donation)], &[&payer]).unwrap();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    let ix = env.graduate_ix(&l, &payer.pubkey(), &left);
    env.send(&[ix], &[&payer]).unwrap();
    let pool = read_pool(&env.data(&p.pool));
    assert_eq!(pool.quote, g.pool_quote, "the pool's books hold what the curve moved in");
    let rent = env.svm.minimum_balance_for_rent_exemption(165);
    assert_eq!(env.amount(&p.quote_vault), g.pool_quote + donation - rent, "the donation sits in the vault, outside the books");
    // And the pool trades normally.
    let ix = env.swap_ix(&l, &t, 0, SOL, 1);
    env.send(&[ix], &[&t.kp]).unwrap();
}

#[test]
fn the_pool_refuses_every_substitution() {
    let mut env = Env::new();
    let (l, l2, creator, t, t2) = two_launches(&mut env);
    sell_out(&mut env, &l, &t);
    sell_out(&mut env, &l2, &t2);
    let payer = env.user();
    for (l, t) in [(&l, &t), (&l2, &t2)] {
        let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
        let ix = env.graduate_ix(l, &payer.pubkey(), &left);
        env.send(&[ix], &[&payer]).unwrap();
        let _ = t;
    }
    let ix = env.swap_ix(&l, &t, 0, 1_000_000_000, 0);
    let alt = env.swap_ix(&l2, &t2, 0, 1_000_000_000, 0);
    matrix(&mut env, &ix, &alt, &[&t.kp], &[5, 6], "swap buy");
    let ix = env.swap_ix(&l, &t, 1, 1_000_000_000, 0);
    let alt = env.swap_ix(&l2, &t2, 1, 1_000_000_000, 0);
    matrix(&mut env, &ix, &alt, &[&t.kp], &[5, 6], "swap sell");
    // Before the position exists, its owner must sign too: refused by the
    // pool itself, not by the runtime when the owner's rent is taken.
    let add = env.add_ix(&l, &t, 1_000_000_000, 1 << 50, 0);
    refused_unsigned(&mut env, &add, 2);
    // Someone pre-funds the trader's position address: adding still works.
    let pos = position_address(&l.pool().pool, &t.kp.pubkey());
    env.send(&[transfer(&payer.pubkey(), &pos, 1_000_000)], &[&payer]).unwrap();
    let ix = env.add_ix(&l, &t, 1_000_000_000, 1 << 50, 0);
    let alt = env.add_ix(&l2, &t2, 1_000_000_000, 1 << 50, 0);
    matrix(&mut env, &ix, &alt, &[&t.kp], &[3, 4], "add_liquidity");
    let pos = position_address(&l.pool().pool, &t.kp.pubkey());
    let pos2 = position_address(&l2.pool().pool, &t2.kp.pubkey());
    env.send(&[env.add_ix(&l2, &t2, 1_000_000_000, 1 << 50, 0)], &[&t2.kp]).unwrap();
    // Again, now that the positions exist: only the position check stands
    // between the caller and any other account of the pool program.
    let ix = env.add_ix(&l, &t, 1_000_000_000, 1 << 50, 0);
    let alt = env.add_ix(&l2, &t2, 1_000_000_000, 1 << 50, 0);
    // Nothing is created now, so the system program (7) goes unused.
    matrix(&mut env, &ix, &alt, &[&t.kp], &[3, 4, 7], "add_liquidity (to a position)");
    let payer_key = t.kp.pubkey();
    let locked = l.pool().creator_position;
    unsigned(&mut env, |env| {
        let mut bad = env.add_ix(&l, &t, 1_000_000_000, 1 << 50, 0);
        bad.accounts[1].pubkey = locked;
        assert_eq!(outcome(env, &bad, &payer_key), "WRONG_OWNER", "adding to the creator's position");
    });
    let ix = env.remove_ix(&l, &pos, &t, 1_000, 0, 0);
    let alt = env.remove_ix(&l2, &pos2, &t2, 1_000, 0, 0);
    matrix(&mut env, &ix, &alt, &[&t.kp], &[3, 4], "remove_liquidity");
    // Someone else's position.
    let r = env.send(&[env.remove_ix(&l, &pos, &t2, 1, 0, 0)], &[&t2.kp]);
    assert!(r.is_err(), "removing someone else's liquidity");
    // Locked fees, by their owner only.
    env.send(&[env.swap_ix(&l, &t, 0, 1_000_000_000_000, 0)], &[&t.kp]).unwrap();
    env.send(&[env.swap_ix(&l2, &t2, 0, 1_000_000_000_000, 0)], &[&t2.kp]).unwrap();
    let q = env.quote_mint;
    let to = env.token_account(&q, &creator.pubkey(), 0);
    let ix = env.pool_claim_ix(&l, &l.pool().creator_position, &creator.pubkey(), &to);
    let alt = env.pool_claim_ix(&l2, &l2.pool().creator_position, &creator.pubkey(), &to);
    matrix(&mut env, &ix, &alt, &[&creator], &[3], "pool claim_fees");
    let mto = env.token_account(&q, &t.kp.pubkey(), 0);
    let ix = env.pool_claim_ix(&l, &l.pool().platform_position, &t.kp.pubkey(), &mto);
    expect_code(env.send(&[ix], &[&t.kp]), WRONG_OWNER, "someone else's locked fees");
    // Nobody can open a pool directly.
    let p = Launch::new(Address::new_unique(), l.config, creator.pubkey()).pool();
    let fake = ix_open(&l, &p, &payer.pubkey());
    assert!(env.send(&[fake], &[&payer]).is_err(), "opening a pool without the curve's authority");
}

/// A pool open that tries to take a graduated curve's vaults without its authority signing.
fn ix_open(l: &Launch, p: &PoolKeys, payer: &Address) -> Instruction {
    ix(pool_id(), words(0, &[1_000, 1_000]), vec![
        AccountMeta::new(p.pool, false),
        AccountMeta::new_readonly(p.authority, false),
        AccountMeta::new(p.base_vault, false),
        AccountMeta::new(p.quote_vault, false),
        AccountMeta::new(p.creator_position, false),
        AccountMeta::new(p.platform_position, false),
        AccountMeta::new_readonly(l.mint, false),
        AccountMeta::new_readonly(Address::new_unique(), false),
        AccountMeta::new_readonly(l.curve, false),
        AccountMeta::new_readonly(l.config, false),
        AccountMeta::new_readonly(l.authority, false),
        AccountMeta::new(l.base_vault, false),
        AccountMeta::new(l.quote_vault, false),
        AccountMeta::new(*payer, true),
        AccountMeta::new_readonly(system_program(), false),
        AccountMeta::new_readonly(token_program(), false),
    ])
}

#[test]
fn round_trips_extract_nothing() {
    let mut env = Env::new();
    let mut p = simple_params();
    // No fees at all: the most a rounding could leak.
    p.fee_mode = FeeMode::Fixed;
    p.fee_start_bps = 0;
    p.fee_end_bps = 0;
    p.fee_period = 0;
    p.dyn_max_bps = 0;
    let config = env.config(&p);
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 40);
    env.trade(&l, Kind::BuyExactIn, &t, 1 << 30, 0, None).unwrap();
    let start = env.amount(&t.quote);
    let mut rng = Rng(0x7633_0003);
    for _ in 0..60 {
        let k = rng.range(1, 1_000);
        let _ = env.trade(&l, Kind::BuyExactOut, &t, k, u64::MAX, None);
        let _ = env.trade(&l, Kind::SellExactIn, &t, k, 0, None);
    }
    let sold = env.curve(&l).sold;
    let c = Config::new(p).unwrap();
    // Whatever the trader holds now is worth at most what they paid.
    let tokens = env.amount(&t.base);
    let value = c.q(sold) - c.q(sold - tokens);
    assert!(env.amount(&t.quote) + value <= start + c.q(sold), "no profit from round trips");
    assert_eq!(env.amount(&l.quote_vault), c.q(sold));
}

#[test]
fn unknown_and_malformed_instructions_fail() {
    let mut env = Env::new();
    let (l, _, _, t, _) = two_launches(&mut env);
    let mut ix = env.trade_ix(&l, Kind::BuyExactIn, &t, 1_000, 0, None);
    ix.data = words(99, &[]);
    assert_eq!(code(&env.send(&[ix.clone()], &[&t.kp])), Some(1));
    ix.data = vec![2, 0, 0];
    assert_eq!(code(&env.send(&[ix.clone()], &[&t.kp])), Some(7));
    ix.data = words(2, &[1_000]);
    assert_eq!(code(&env.send(&[ix], &[&t.kp])), Some(7));
}

/// The heaviest instructions fit Solana's limits with room to spare (the
/// client asks for these budgets).
#[test]
fn compute_budgets() {
    let mut env = Env::new();
    let config = env.config(&simple_params());
    let creator = env.user();
    let curve = env.blank_curve();
    let l = Launch::new(curve.pubkey(), config, creator.pubkey());
    let units = |env: &mut Env, ixs: &[Instruction], signers: &[&Keypair]| {
        env.svm.expire_blockhash();
        let tx = Transaction::new(signers, Message::new(&[&[compute_limit(1_400_000)], ixs].concat(), Some(&signers[0].pubkey())), env.svm.latest_blockhash());
        env.svm.send_transaction(tx).unwrap().compute_units_consumed
    };
    let launch = { let ix = env.launch_ix(&l, 0); units(&mut env, &[ix], &[&creator, &curve]) };
    let t = env.trader(&l, 1 << 62);
    let buy = { let ix = env.trade_ix(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None); units(&mut env, &[ix], &[&t.kp]) };
    let rest = Config::new(simple_params()).unwrap().sale_amount - env.curve(&l).sold;
    { let ix = env.trade_ix(&l, Kind::BuyExactOut, &t, rest, u64::MAX, None); units(&mut env, &[ix], &[&t.kp]) };
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    let graduate = { let ix = env.graduate_ix(&l, &payer.pubkey(), &left); units(&mut env, &[ix], &[&payer]) };
    let swap = { let ix = env.swap_ix(&l, &t, 0, 1_000_000, 0); units(&mut env, &[ix], &[&t.kp]) };
    let enable = { let ix = env.enable_lp_ix(&l, &payer.pubkey()); units(&mut env, &[ix], &[&payer]) };
    let h = env.holder(&l, &t, 1 << 40);
    let add = { let ix = env.add_lp_ix(&l, &h, 1 << 30, 1 << 40, 0); units(&mut env, &[ix], &[&h.t.kp]) };
    let pos = position_address(&l.pool().pool, &h.t.kp.pubkey());
    let stake = { let ix = env.stake_ix(&l, &pos, &h, 1 << 10); units(&mut env, &[ix], &[&h.t.kp]) };
    let remove = { let ix = env.remove_lp_ix(&l, &h, 1 << 10, 0, 0); units(&mut env, &[ix], &[&h.t.kp]) };
    let lp_swap = { let ix = env.swap_ix(&l, &t, 0, 1_000_000, 0); units(&mut env, &[ix], &[&t.kp]) };
    eprintln!("pool swap with LP enabled (sweeping): {lp_swap}, {} more than without", lp_swap as i64 - swap as i64);
    assert!(lp_swap < swap + 5_000, "sweeping costs a swap little");
    eprintln!("compute units: launch {launch}, buy {buy}, graduate {graduate}, pool swap {swap}, enable_lp {enable}, add_lp {add}, stake {stake}, remove_lp {remove}");
    assert!(launch < 400_000 && buy < 200_000 && graduate < 1_000_000 && swap < 200_000);
    assert!(enable < 200_000 && add < 200_000 && stake < 200_000 && remove < 200_000);
}

// ------------------------------------------------------------- base fees

fn base_fee_params() -> ConfigParams {
    ConfigParams { base_fees: true, ..simple_params() }
}

/// Two launches on a base-fee config, with base fees owed on both.
fn two_base_fee_launches(env: &mut Env) -> (Launch, Launch, Keypair, Trader, Trader) {
    let config = env.config(&base_fee_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let l2 = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    let t2 = env.trader(&l2, 1 << 62);
    for (l, t) in [(&l, &t), (&l2, &t2)] {
        env.trade(l, Kind::BuyExactIn, t, 1_000_000_000, 0, None).unwrap();
        let m = env.curve(l);
        assert!(m.creator_base_fees > 0 && m.platform_base_fees > 0 && (m.creator_fees, m.platform_fees) == (0, 0));
    }
    (l, l2, creator, t, t2)
}

#[test]
fn the_fee_mode_takes_only_its_known_bits() {
    let mut env = Env::new();
    let partner = env.partner.insecure_clone();
    let p = simple_params();
    // fee_mode is the 11th number, after the tag, id and two addresses.
    for (id, raw) in [(40u64, 64u64), (41, 3), (42, 19), (43, 1 << 63), (44, 17), (45, 49), (46, 80)] {
        let mut ix = env.config_ix(&partner.pubkey(), id, &p, &env.quote_mint.clone());
        ix.data[160..168].copy_from_slice(&raw.to_le_bytes());
        let r = env.send(&[ix], &[&partner]);
        if raw == 17 || raw == 49 {
            r.unwrap_or_else(|e| panic!("fee mode {raw}: {e}"));
        } else {
            expect_code(r, BAD_PARAMS, &format!("fee mode {raw}"));
        }
    }
}

#[test]
fn base_fee_trades_refuse_every_substitution() {
    let mut env = Env::new();
    let (l, l2, _, t, t2) = two_base_fee_launches(&mut env);
    let q = env.quote_mint;
    let base_ref = env.token_account(&l.mint, &Address::new_unique(), 0);
    let base_ref2 = env.token_account(&l2.mint, &Address::new_unique(), 0);
    let quote_ref = env.token_account(&q, &Address::new_unique(), 0);
    let kp = t.kp.insecure_clone();
    for kind in [Kind::BuyExactIn, Kind::BuyExactOut, Kind::SellExactIn, Kind::SellExactOut] {
        let buy = matches!(kind, Kind::BuyExactIn | Kind::BuyExactOut);
        let (a, b) = match kind {
            Kind::BuyExactIn => (1_000_000_000, 0),
            Kind::BuyExactOut => (1_000_000, u64::MAX),
            Kind::SellExactIn => (1_000_000, 0),
            Kind::SellExactOut => (1_000, u64::MAX),
        };
        // A buy's referral share is in tokens, a sell's in the quote.
        let (referrer, referrer2, wrong) = if buy { (base_ref, base_ref2, quote_ref) } else { (quote_ref, quote_ref, base_ref) };
        let ix = env.trade_ix(&l, kind, &t, a, b, Some(referrer));
        let alt = env.trade_ix(&l2, kind, &t2, a, b, Some(referrer2));
        matrix(&mut env, &ix, &alt, &[&kp], &[3, 4, 9], &format!("base fees {kind:?}"));
        let mut bad = ix.clone();
        bad.accounts[9].pubkey = wrong;
        assert_eq!(code(&env.send(&[bad], &[&kp])), Some(22), "{kind:?}: a referrer of the wrong mint");
        // Another launch's tokens don't do either.
        let mut bad = ix.clone();
        bad.accounts[9].pubkey = base_ref2;
        assert_eq!(code(&env.send(&[bad], &[&kp])), Some(22), "{kind:?}: a referrer of another launch's mint");
    }
    // The base vault itself as the referrer: the share would never leave it.
    let mut bad = env.trade_ix(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None);
    bad.accounts.push(AccountMeta::new(l.base_vault, false));
    assert!(env.send(&[bad], &[&kp]).is_err(), "the base vault as the referrer");
}

#[test]
fn base_fee_claims_refuse_every_substitution() {
    let mut env = Env::new();
    let (l, l2, creator, _, _) = two_base_fee_launches(&mut env);
    let q = env.quote_mint;
    let to = env.token_account(&l.mint, &creator.pubkey(), 0);
    let to2 = env.token_account(&l2.mint, &creator.pubkey(), 0);
    let owed = env.curve(&l).creator_base_fees;
    let ix = env.base_claim_ix(&l, 10, &creator.pubkey(), &to);
    let alt = env.base_claim_ix(&l2, 10, &creator.pubkey(), &to2);
    matrix(&mut env, &ix, &alt, &[&creator], &[3], "claim_creator_base_fees");
    assert_eq!(env.amount(&to), owed);
    expect_code(env.send(&[ix], &[&creator]), NOTHING_TO_CLAIM, "claiming base fees twice");
    // Into an account of the wrong mint.
    let quote_acc = env.token_account(&q, &creator.pubkey(), 0);
    expect_code(env.send(&[env.base_claim_ix(&l2, 10, &creator.pubkey(), &quote_acc)], &[&creator]), 22, "base fees into a quote account");
    // Only the creator, and only the platform.
    let mallory = env.user();
    let mb = env.token_account(&l2.mint, &mallory.pubkey(), 0);
    expect_code(env.send(&[env.base_claim_ix(&l2, 10, &mallory.pubkey(), &mb)], &[&mallory]), WRONG_OWNER, "someone else's creator base fees");
    expect_code(env.send(&[env.base_claim_ix(&l2, 11, &mallory.pubkey(), &mb)], &[&mallory]), WRONG_OWNER, "someone else's platform base fees");
    expect_code(env.send(&[env.base_claim_ix(&l2, 11, &creator.pubkey(), &to2)], &[&creator]), WRONG_OWNER, "the creator taking the platform's base fees");
    let recipient = env.recipient.insecure_clone();
    let rto = env.token_account(&l.mint, &recipient.pubkey(), 0);
    let rto2 = env.token_account(&l2.mint, &recipient.pubkey(), 0);
    let owed = env.curve(&l).platform_base_fees;
    let ix = env.base_claim_ix(&l, 11, &recipient.pubkey(), &rto);
    let alt = env.base_claim_ix(&l2, 11, &recipient.pubkey(), &rto2);
    matrix(&mut env, &ix, &alt, &[&recipient], &[3], "claim_platform_base_fees");
    assert_eq!(env.amount(&rto), owed);
    // The quote claims have nothing: buys paid no quote fees.
    let rq = env.token_account(&q, &recipient.pubkey(), 0);
    expect_code(env.send(&[env.claim_ix(&l, 7, &recipient.pubkey(), &rq)], &[&recipient]), NOTHING_TO_CLAIM, "quote fees from base-fee buys");
}

#[test]
fn base_fees_survive_graduation_and_donations() {
    let mut env = Env::new();
    let (l, _, creator, t, _) = two_base_fee_launches(&mut env);
    // Someone sends tokens to the base vault: outside the books.
    let donor = env.token_account(&l.mint, &t.kp.pubkey(), 0);
    let have = env.amount(&t.base);
    env.send(&[spl_transfer(&t.base, &l.base_vault, &t.kp.pubkey(), have / 2)], &[&t.kp]).unwrap();
    let _ = donor;
    // Sell out with an exact-in buy (an exact-out one can't name the last
    // tokens after the fee); graduate; then everyone claims.
    env.set_token(&t.quote, &env.quote_mint.clone(), &t.kp.pubkey(), 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &t, 1 << 61, 0, None).unwrap();
    let m = env.curve(&l);
    assert_eq!(m.state, 1);
    let payer = env.user();
    let leftover = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    env.send(&[env.graduate_ix(&l, &payer.pubkey(), &leftover)], &[&payer]).unwrap();
    let m = env.curve(&l);
    let donated = have / 2;
    let c = Config::new(base_fee_params()).unwrap();
    assert_eq!(env.amount(&l.base_vault), c.p.vest_amount + m.creator_base_fees + m.platform_base_fees + donated);
    let to = env.token_account(&l.mint, &creator.pubkey(), 0);
    env.send(&[env.base_claim_ix(&l, 10, &creator.pubkey(), &to)], &[&creator]).unwrap();
    assert_eq!(env.amount(&to), m.creator_base_fees);
    let r = env.recipient.insecure_clone();
    let rto = env.token_account(&l.mint, &r.pubkey(), 0);
    env.send(&[env.base_claim_ix(&l, 11, &r.pubkey(), &rto)], &[&r]).unwrap();
    assert_eq!(env.amount(&rto), m.platform_base_fees);
    // Vesting still pays in full, and the donation stays where it was sent.
    env.warp(c.p.vest_cliff + c.p.vest_duration + 1);
    let vb = env.token_account(&l.mint, &creator.pubkey(), 0);
    env.send(&[env.vest_ix(&l, &creator.pubkey(), &to)], &[&creator]).unwrap();
    let _ = vb;
    assert_eq!(env.amount(&to), m.creator_base_fees + c.p.vest_amount);
    assert_eq!(env.amount(&l.base_vault), donated);
}

#[test]
fn the_completing_base_fee_buy_may_leave_the_buyer_nothing() {
    let mut env = Env::new();
    let config = env.config(&base_fee_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    let c = Config::new(base_fee_params()).unwrap();
    // Buy until exactly one token unit is left: find an exact-out amount
    // whose gross (net plus fee) is everything but one.
    let mut m = env.curve(&l);
    let now = env.slot();
    let rate = m.rate(&c, now);
    assert!(rate > 0);
    let want = c.sale_amount - m.sold - 1;
    let net = (0..20_000u64)
        .map(|k| (want as u128 * (model::BPS - rate) as u128 / model::BPS as u128) as u64 - k)
        .find(|&a| model::ceil_div(a as u128 * model::BPS as u128, (model::BPS - rate) as u128) as u64 == want)
        .expect("an amount that leaves one unit");
    m.trade(&c, Kind::BuyExactOut, net, u64::MAX, now, false).unwrap();
    env.trade(&l, Kind::BuyExactOut, &t, net, u64::MAX, None).unwrap();
    assert_eq!(env.curve(&l), m);
    assert_eq!(c.sale_amount - m.sold, 1);
    // The last unit: its fee rounds up to all of it, and the buy still completes the sale.
    let before = env.amount(&t.base);
    let tr = m.trade(&c, Kind::BuyExactIn, 1 << 40, 0, env.slot(), false).unwrap();
    assert_eq!((tr.tokens, tr.fee, tr.trader_buy_gets()), (1, 1, 0));
    env.trade(&l, Kind::BuyExactIn, &t, 1 << 40, 0, None).unwrap();
    assert_eq!(env.curve(&l), m);
    assert_eq!(m.state, 1, "sold out");
    assert_eq!(env.amount(&t.base), before);
}

// -------------------------------------------------------------- LP tokens

const WRONG_ADDRESS: u32 = 21;
const LP_ENABLED: u32 = 31;
const LP_NOT_ENABLED: u32 = 32;

struct LpKeys {
    state: Address,
    mint: Address,
    vault: Address,
}

fn lp_keys(l: &Launch) -> LpKeys {
    let pool = l.pool().pool;
    let p = pool_id();
    LpKeys {
        state: pda(&[b"lp-state", pool.as_ref()], &p),
        mint: pda(&[b"lp", pool.as_ref()], &p),
        vault: pda(&[b"staked", pool.as_ref()], &p),
    }
}

/// An LP holder: a trader with an LP token account.
struct Holder {
    t: Trader,
    lp: Address,
}

fn read_lp(d: &[u8]) -> model::Lp {
    model::Lp { staked: u64_at(d, 40), mark: (u64_at(d, 56) as u128) << 64 | u64_at(d, 48) as u128 }
}

fn spl_burn(from: &Address, mint: &Address, owner: &Address, amount: u64) -> Instruction {
    let mut data = vec![8u8];
    data.extend_from_slice(&amount.to_le_bytes());
    ix(token_program(), data, vec![AccountMeta::new(*from, false), AccountMeta::new(*mint, false), AccountMeta::new_readonly(*owner, true)])
}

impl Env {
    fn enable_lp_ix(&self, l: &Launch, payer: &Address) -> Instruction {
        let (p, k) = (l.pool(), lp_keys(l));
        ix(pool_id(), words(5, &[]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(k.state, false),
            AccountMeta::new(k.mint, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new(*payer, true),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn add_lp_ix(&self, l: &Launch, h: &Holder, max_quote: u64, max_base: u64, min_lp: u64) -> Instruction {
        let (p, k) = (l.pool(), lp_keys(l));
        ix(pool_id(), words(6, &[max_quote, max_base, min_lp]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(k.state, false),
            AccountMeta::new(k.mint, false),
            AccountMeta::new_readonly(h.t.kp.pubkey(), true),
            AccountMeta::new(h.t.quote, false),
            AccountMeta::new(h.t.base, false),
            AccountMeta::new(h.lp, false),
            AccountMeta::new(p.base_vault, false),
            AccountMeta::new(p.quote_vault, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn remove_lp_ix(&self, l: &Launch, h: &Holder, lp: u64, min_quote: u64, min_base: u64) -> Instruction {
        let (p, k) = (l.pool(), lp_keys(l));
        ix(pool_id(), words(7, &[lp, min_quote, min_base]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(k.state, false),
            AccountMeta::new(k.mint, false),
            AccountMeta::new_readonly(h.t.kp.pubkey(), true),
            AccountMeta::new(h.lp, false),
            AccountMeta::new(h.t.quote, false),
            AccountMeta::new(h.t.base, false),
            AccountMeta::new(p.base_vault, false),
            AccountMeta::new(p.quote_vault, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn stake_ix(&self, l: &Launch, position: &Address, h: &Holder, lp: u64) -> Instruction {
        let (p, k) = (l.pool(), lp_keys(l));
        ix(pool_id(), words(8, &[lp]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(k.state, false),
            AccountMeta::new(*position, false),
            AccountMeta::new(h.t.kp.pubkey(), true),
            AccountMeta::new(h.lp, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn unstake_ix(&self, l: &Launch, position: &Address, owner: &Address, to: &Address, lp: u64) -> Instruction {
        let (p, k) = (l.pool(), lp_keys(l));
        ix(pool_id(), words(9, &[lp]), vec![
            AccountMeta::new(p.pool, false),
            AccountMeta::new(k.state, false),
            AccountMeta::new(*position, false),
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(*to, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new_readonly(p.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    /// A holder with `quote`, some of `from`'s base tokens and an empty LP account.
    fn holder(&mut self, l: &Launch, from: &Trader, base: u64) -> Holder {
        let t = self.trader(l, 1 << 50);
        let kp = from.kp.insecure_clone();
        self.send(&[spl_transfer(&from.base, &t.base, &from.kp.pubkey(), base)], &[&kp]).unwrap();
        let lp = self.token_account(&lp_keys(l).mint, &t.kp.pubkey(), 0);
        Holder { t, lp }
    }
}

/// A graduated launch with its pool, and the trader who bought it out.
fn graduated(env: &mut Env) -> (Launch, Launch, Keypair, Trader, Trader) {
    let (l, l2, creator, t, t2) = two_launches(env);
    sell_out(env, &l, &t);
    sell_out(env, &l2, &t2);
    let payer = env.user();
    for l in [&l, &l2] {
        let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
        let ix = env.graduate_ix(l, &payer.pubkey(), &left);
        env.send(&[ix], &[&payer]).unwrap();
    }
    (l, l2, creator, t, t2)
}

#[test]
fn lp_tokens_match_the_model() {
    let mut rng = Rng(0x7633_00a1);
    let mut ran = [0u32; 6];
    for case in 0..cases().min(6) {
        let mut env = Env::new();
        let (l, _, creator, t, _) = graduated(&mut env);
        let p = l.pool();
        let k = lp_keys(&l);
        // A pre-LP position, added the old way, and some fees.
        let early = env.holder(&l, &t, 1 << 45);
        env.send(&[env.add_ix(&l, &early.t, 1 << 34, 1 << 45, 0)], &[&early.t.kp]).unwrap();
        env.send(&[env.swap_ix(&l, &t, 0, 1 << 33, 0)], &[&t.kp]).unwrap();
        let payer = env.user();
        env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
        let mut pool = read_pool(&env.data(&p.pool));
        let mut lp = read_lp(&env.data(&k.state));
        assert_eq!(lp, pool.enable_lp(), "enable_lp stakes every share at the current fee index");
        assert_eq!(env.amount(&k.vault), pool.shares);
        let early_lp = env.token_account(&k.mint, &early.t.kp.pubkey(), 0);
        let early = Holder { lp: early_lp, ..early };
        let holders: Vec<Holder> = (0..3).map(|_| env.holder(&l, &t, 1 << 45)).collect();
        let holders: Vec<&Holder> = holders.iter().chain([&early]).collect();
        let positions: Vec<Address> = holders.iter().map(|h| position_address(&p.pool, &h.t.kp.pubkey())).collect();
        let mut pos: Vec<model::Position> = positions.iter().map(|a| env.svm.get_account(a).map(|x| read_position(&x.data)).unwrap_or_default()).collect();
        let mut locked = [read_position(&env.data(&p.creator_position)), read_position(&env.data(&p.platform_position))];
        let mut held = vec![0u64; holders.len()];
        for step in 0..80 {
            let i = rng.below(holders.len() as u64) as usize;
            let h = holders[i];
            let what = format!("case {case} step {step}");
            let (want, r): (Result<(), model::Error>, _) = match rng.below(7) {
                0 => {
                    let amt = rng.wide(1 << 33) + 1;
                    let want = pool.buy_lp(&mut lp, amt, 0).map(|_| ());
                    (want, env.send(&[env.swap_ix(&l, &h.t, 0, amt, 0)], &[&h.t.kp]))
                }
                1 => {
                    let amt = rng.range(1, env.amount(&h.t.base).max(1));
                    let want = pool.sell_lp(&mut lp, amt, 0).map(|_| ());
                    (want, env.send(&[env.swap_ix(&l, &h.t, 1, amt, 0)], &[&h.t.kp]))
                }
                2 => {
                    let (mq, mb) = (rng.wide(1 << 34) + 1, rng.range(1, env.amount(&h.t.base).max(1)));
                    let want = pool.add_lp(&mut lp, mq, mb, 0).map(|(n, _, _)| held[i] += n);
                    ran[0] += want.is_ok() as u32;
                    (want, env.send(&[env.add_lp_ix(&l, h, mq, mb, 0)], &[&h.t.kp]))
                }
                3 => {
                    let n = rng.range(1, held[i].max(1));
                    if held[i] == 0 {
                        continue;
                    }
                    let want = pool.remove_lp(&mut lp, n, 0, 0).map(|_| held[i] -= n);
                    ran[1] += want.is_ok() as u32;
                    (want, env.send(&[env.remove_lp_ix(&l, h, n, 0, 0)], &[&h.t.kp]))
                }
                4 => {
                    if held[i] == 0 {
                        continue;
                    }
                    let n = rng.range(1, held[i]);
                    let want = pool.stake(&mut lp, &mut pos[i], n).map(|_| held[i] -= n);
                    ran[2] += want.is_ok() as u32;
                    (want, env.send(&[env.stake_ix(&l, &positions[i], h, n)], &[&h.t.kp]))
                }
                5 => {
                    if pos[i].shares == 0 {
                        continue;
                    }
                    let n = rng.range(1, pos[i].shares);
                    let want = pool.unstake(&mut lp, &mut pos[i], n).map(|_| held[i] += n);
                    ran[3] += want.is_ok() as u32;
                    (want, env.send(&[env.unstake_ix(&l, &positions[i], &h.t.kp.pubkey(), &h.lp, n)], &[&h.t.kp]))
                }
                _ => {
                    // Fees: the creator's locked position, or a holder's.
                    if rng.below(2) == 0 {
                        let want = pool.claim(&mut locked[0]).map(|_| ());
                        ran[4] += want.is_ok() as u32;
                        let to = env.token_account(&env.quote_mint.clone(), &creator.pubkey(), 0);
                        (want, env.send(&[env.pool_claim_ix(&l, &p.creator_position, &creator.pubkey(), &to)], &[&creator]))
                    } else {
                        if env.svm.get_account(&positions[i]).is_none_or(|a| a.data.is_empty()) {
                            continue;
                        }
                        let want = pool.claim(&mut pos[i]).map(|_| ());
                        ran[5] += want.is_ok() as u32;
                        (want, env.send(&[env.pool_claim_ix(&l, &positions[i], &h.t.kp.pubkey(), &h.t.quote)], &[&h.t.kp]))
                    }
                }
            };
            match want {
                Ok(()) => assert!(r.is_ok(), "{what}: the model succeeded, the VM: {r:?}"),
                Err(e) => assert_eq!(code(&r), Some(e as u32), "{what}: the model refused with {e:?}"),
            }
            assert_eq!(read_pool(&env.data(&p.pool)), pool, "{what}: pool");
            assert_eq!(read_lp(&env.data(&k.state)), lp, "{what}: LP state");
            for (j, h) in holders.iter().enumerate() {
                assert_eq!(env.amount(&h.lp), held[j], "{what}: holder {j}'s LP");
                if let Some(a) = env.svm.get_account(&positions[j]).filter(|a| !a.data.is_empty()) {
                    assert_eq!(read_position(&a.data), pos[j], "{what}: holder {j}'s position");
                }
            }
            assert_eq!(read_position(&env.data(&p.creator_position)), locked[0]);
            assert_eq!(env.amount(&k.vault), lp.staked);
            assert_eq!(u64_at(&env.data(&k.mint), 36), pool.shares, "LP supply is the pool's shares");
            assert!(env.amount(&p.quote_vault) >= pool.quote + pool.fees_owed);
        }
    }
    assert!(ran.iter().all(|&n| n > 0), "every LP operation ran: {ran:?}");
}

#[test]
fn lp_rules_hold() {
    let mut env = Env::new();
    let (l, l2, creator, t, _) = graduated(&mut env);
    let p = l.pool();
    let k = lp_keys(&l);
    let payer = env.user();
    // An old-style position, from before LP.
    let early = env.trader(&l, 1 << 50);
    env.send(&[spl_transfer(&t.base, &early.base, &t.kp.pubkey(), 1 << 45)], &[&t.kp]).unwrap();
    env.send(&[env.add_ix(&l, &early, 1 << 34, 1 << 45, 0)], &[&early.kp]).unwrap();
    // Before enable_lp, the LP instructions refuse.
    let mint_stub = Address::new_unique();
    let fake = Holder { t: env.trader(&l, 1 << 50), lp: env.token_account(&mint_stub, &Address::new_unique(), 0) };
    expect_code(env.send(&[env.add_lp_ix(&l, &fake, 1_000, 1_000, 0)], &[&fake.t.kp]), LP_NOT_ENABLED, "LP before enable_lp");
    env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
    env.svm.expire_blockhash();
    expect_code(env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]), ALREADY_INITIALIZED, "enable_lp twice");
    // The position instructions refuse now: liquidity moves as LP.
    expect_code(env.send(&[env.add_ix(&l, &early, 1 << 30, 1 << 40, 0)], &[&early.kp]), LP_ENABLED, "add_liquidity after LP");
    let early_pos = position_address(&p.pool, &early.kp.pubkey());
    expect_code(env.send(&[env.remove_ix(&l, &early_pos, &early, 1, 0, 0)], &[&early.kp]), LP_ENABLED, "remove_liquidity after LP");
    // The old position unstakes into LP and burns it for its share.
    let early_lp = env.token_account(&k.mint, &early.kp.pubkey(), 0);
    let shares = read_position(&env.data(&early_pos)).shares;
    env.send(&[env.unstake_ix(&l, &early_pos, &early.kp.pubkey(), &early_lp, shares)], &[&early.kp]).unwrap();
    assert_eq!(env.amount(&early_lp), shares);
    // LP is a token: it can change hands, and the new holder redeems it.
    let h = env.holder(&l, &t, 1 << 40);
    env.send(&[spl_transfer(&early_lp, &h.lp, &early.kp.pubkey(), shares / 2)], &[&early.kp]).unwrap();
    let q0 = env.amount(&h.t.quote);
    env.send(&[env.remove_lp_ix(&l, &h, shares / 2, 1, 1)], &[&h.t.kp]).unwrap();
    assert!(env.amount(&h.t.quote) > q0, "the new holder redeems what they were sent");
    // Locked positions stay: no unstaking, no staking into them; their fees still pay.
    let to = env.token_account(&k.mint, &creator.pubkey(), 0);
    expect_code(env.send(&[env.unstake_ix(&l, &p.creator_position, &creator.pubkey(), &to, 1)], &[&creator]), LOCKED, "unstaking locked LP");
    let ch = Holder { t: Trader { kp: creator.insecure_clone(), quote: env.token_account(&env.quote_mint.clone(), &creator.pubkey(), 0), base: env.token_account(&l.mint, &creator.pubkey(), 0) }, lp: to };
    env.send(&[env.add_lp_ix(&l, &h, 1 << 30, 1 << 40, 0)], &[&h.t.kp]).unwrap();
    env.send(&[spl_transfer(&h.lp, &ch.lp, &h.t.kp.pubkey(), 10)], &[&h.t.kp]).unwrap();
    expect_code(env.send(&[env.stake_ix(&l, &p.creator_position, &ch, 10)], &[&creator]), LOCKED, "staking into a locked position");
    env.send(&[env.swap_ix(&l, &t, 0, 1 << 33, 0)], &[&t.kp]).unwrap();
    env.send(&[env.pool_claim_ix(&l, &p.creator_position, &creator.pubkey(), &ch.t.quote)], &[&creator]).unwrap();
    assert!(env.amount(&ch.t.quote) > 0, "locked fees still pay after LP");
    // Nobody burns the stake vault's LP.
    let thief = Holder { t: env.trader(&l, 0), lp: k.vault };
    expect_code(env.send(&[env.remove_lp_ix(&l, &thief, 1, 0, 0)], &[&thief.t.kp]), WRONG_ADDRESS, "burning staked LP");
    // LP burned outside the pool, or sent to the stake vault, blocks nothing.
    env.send(&[spl_burn(&h.lp, &k.mint, &h.t.kp.pubkey(), 7)], &[&h.t.kp]).unwrap();
    env.send(&[spl_transfer(&h.lp, &k.vault, &h.t.kp.pubkey(), 5)], &[&h.t.kp]).unwrap();
    let hp = position_address(&p.pool, &h.t.kp.pubkey());
    env.send(&[env.stake_ix(&l, &hp, &h, 100)], &[&h.t.kp]).unwrap();
    env.send(&[env.unstake_ix(&l, &hp, &h.t.kp.pubkey(), &h.lp, 40)], &[&h.t.kp]).unwrap();
    env.send(&[env.add_lp_ix(&l, &h, 1 << 20, 1 << 30, 0)], &[&h.t.kp]).unwrap();
    env.send(&[env.remove_lp_ix(&l, &h, 1_000, 0, 0)], &[&h.t.kp]).unwrap();
    // Someone else's position.
    let other = env.holder(&l, &t, 1 << 40);
    expect_code(env.send(&[env.unstake_ix(&l, &hp, &other.t.kp.pubkey(), &other.lp, 1)], &[&other.t.kp]), WRONG_ADDRESS, "unstaking someone else's LP");
    // Another pool's LP accounts.
    env.send(&[env.enable_lp_ix(&l2, &payer.pubkey())], &[&payer]).unwrap();
    let wrong = Holder { lp: env.token_account(&lp_keys(&l2).mint, &h.t.kp.pubkey(), 0), t: Trader { kp: h.t.kp.insecure_clone(), quote: h.t.quote, base: h.t.base } };
    assert!(env.send(&[env.add_lp_ix(&l, &wrong, 1 << 20, 1 << 30, 0)], &[&h.t.kp]).is_err(), "minting into another pool's LP account");
}

#[test]
fn lp_instructions_refuse_every_substitution() {
    let mut env = Env::new();
    let (l, l2, _, t, t2) = graduated(&mut env);
    let payer = env.user();
    let ix = env.enable_lp_ix(&l, &payer.pubkey());
    let alt = env.enable_lp_ix(&l2, &payer.pubkey());
    matrix(&mut env, &ix, &alt, &[&payer], &[], "enable_lp");
    env.send(&[alt], &[&payer]).unwrap();
    let h = env.holder(&l, &t, 1 << 45);
    let h2 = env.holder(&l2, &t2, 1 << 45);
    let ix = env.add_lp_ix(&l, &h, 1 << 34, 1 << 45, 0);
    let alt = env.add_lp_ix(&l2, &h2, 1 << 34, 1 << 45, 0);
    matrix(&mut env, &ix, &alt, &[&h.t.kp], &[4, 5, 6], "add_liquidity_lp");
    env.send(&[alt], &[&h2.t.kp]).unwrap();
    let ix = env.remove_lp_ix(&l, &h, 1 << 20, 0, 0);
    let alt = env.remove_lp_ix(&l2, &h2, 1 << 20, 0, 0);
    // The owner's own accounts (4, 5, 6) are theirs to choose.
    matrix(&mut env, &ix, &alt, &[&h.t.kp], &[4, 5, 6], "remove_liquidity_lp");
    let (pos, pos2) = (position_address(&l.pool().pool, &h.t.kp.pubkey()), position_address(&l2.pool().pool, &h2.t.kp.pubkey()));
    let ix = env.stake_ix(&l, &pos, &h, 1 << 20);
    let alt = env.stake_ix(&l2, &pos2, &h2, 1 << 20);
    matrix(&mut env, &ix, &alt, &[&h.t.kp], &[4], "stake (creating the position)");
    env.send(&[alt], &[&h2.t.kp]).unwrap();
    let ix = env.stake_ix(&l, &pos, &h, 1 << 10);
    let alt = env.stake_ix(&l2, &pos2, &h2, 1 << 10);
    matrix(&mut env, &ix, &alt, &[&h.t.kp], &[4], "stake");
    let ix = env.unstake_ix(&l, &pos, &h.t.kp.pubkey(), &h.lp, 1 << 10);
    let alt = env.unstake_ix(&l2, &pos2, &h2.t.kp.pubkey(), &h2.lp, 1 << 10);
    matrix(&mut env, &ix, &alt, &[&h.t.kp], &[4], "unstake");
    // A swap takes the LP state too, whose mark it moves.
    for (side, what) in [(0, "swap buy (with LP)"), (1, "swap sell (with LP)")] {
        let ix = env.swap_ix(&l, &t, side, 1_000_000_000, 0);
        let alt = env.swap_ix(&l2, &t2, side, 1_000_000_000, 0);
        matrix(&mut env, &ix, &alt, &[&t.kp], &[5, 6], what);
    }
}

/// The client computes the source sha256 (backend/source_hash.js) exactly as the
/// build does (src/lib.rs): run it in Node over the same files.
#[test]
fn the_client_hashes_the_sources_as_the_build_does() {
    let backend = concat!(env!("CARGO_MANIFEST_DIR"), "/../backend");
    let script = r#"
import { readFileSync } from "node:fs";
import { sourceSha256, HASHED } from "./source_hash.js";
const files = Object.fromEntries(HASHED.map((f) => [f, readFileSync(`../programs/v3/${f}`, "utf8")]));
console.log(await sourceSha256(files));
"#;
    let out = match std::process::Command::new("node").args(["--no-deprecation", "--input-type=module", "-e", script]).current_dir(backend).output() {
        Ok(o) => o,
        Err(_) => return eprintln!("node not found: skipped"),
    };
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let client = String::from_utf8(out.stdout).unwrap().trim().to_string();
    let build: String = rattle_launchpad_tests::source_sha256().iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(client, build);
    assert_eq!(rattle_launchpad_tests::V3_FILES, ["cpi.rt", "curve.rt", "ids.rt", "launchpad.rt", "pool.rt", "state.rt"]);
}

// ---------------------------------------------------- referrer allow-list

const REFERRER_NOT_ALLOWED: u32 = 33;

fn referrer_entry(config: &Address, owner: &Address) -> Address {
    pda(&[b"referrer", config.as_ref(), owner.as_ref()], &launchpad_id())
}

fn allow_ix(config: &Address, partner: &Address, owner: &Address) -> Instruction {
    let mut data = 12u64.to_le_bytes().to_vec();
    data.extend_from_slice(owner.as_ref());
    ix(launchpad_id(), data, vec![
        AccountMeta::new_readonly(*config, false),
        AccountMeta::new(*partner, true),
        AccountMeta::new(referrer_entry(config, owner), false),
        AccountMeta::new_readonly(system_program(), false),
    ])
}

fn revoke_ix(config: &Address, partner: &Address, owner: &Address) -> Instruction {
    ix(launchpad_id(), words(13, &[]), vec![
        AccountMeta::new_readonly(*config, false),
        AccountMeta::new(*partner, true),
        AccountMeta::new(referrer_entry(config, owner), false),
    ])
}

/// A trade naming `referrer` with the allow-list entry `entry`.
fn with_entry(mut ix: Instruction, entry: &Address) -> Instruction {
    ix.accounts.push(AccountMeta::new_readonly(*entry, false));
    ix
}

#[test]
fn only_allowed_referrers_are_paid() {
    let mut env = Env::new();
    let partner = env.partner.insecure_clone();
    let p = ConfigParams { referrer_allowlist: true, ..simple_params() };
    let config = env.config(&p);
    let open_config = env.config(&simple_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 50);
    let q = env.quote_mint;
    let friend = env.user();
    let friend_quote = env.token_account(&q, &friend.pubkey(), 0);
    let stranger = env.user();
    let stranger_quote = env.token_account(&q, &stranger.pubkey(), 0);
    let entry = referrer_entry(&config, &friend.pubkey());
    // Before the partner allows anyone: a named referrer is refused, with or without an entry.
    let buy = |env: &Env, r: Option<Address>| env.trade_ix(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, r);
    expect_code(env.send(&[buy(&env, Some(friend_quote))], &[&t.kp]), REFERRER_NOT_ALLOWED, "a referrer without an entry");
    expect_code(env.send(&[with_entry(buy(&env, Some(friend_quote)), &entry)], &[&t.kp]), REFERRER_NOT_ALLOWED, "an entry that doesn't exist");
    // Only the partner allows.
    expect_code(env.send(&[allow_ix(&config, &stranger.pubkey(), &stranger.pubkey())], &[&stranger]), WRONG_OWNER, "allowing by someone else");
    let mut fake = allow_ix(&config, &stranger.pubkey(), &friend.pubkey());
    fake.accounts[2].pubkey = referrer_entry(&config, &stranger.pubkey());
    assert!(env.send(&[fake], &[&stranger]).is_err());
    expect_code(env.send(&[allow_ix(&open_config, &partner.pubkey(), &friend.pubkey())], &[&partner]), BAD_PARAMS, "an allow-list on a config without one");
    // The allow instruction against substitutions, then for real.
    let alt_config = env.config(&p);
    let ix = allow_ix(&config, &partner.pubkey(), &friend.pubkey());
    let alt = allow_ix(&alt_config, &partner.pubkey(), &friend.pubkey());
    matrix(&mut env, &ix, &alt, &[&partner], &[], "allow_referrer");
    expect_code(env.send(&[ix], &[&partner]), ALREADY_INITIALIZED, "allowing twice");
    // Allowed: paid, on buys and sells, from any of the referrer's quote accounts.
    let before = env.amount(&friend_quote);
    env.send(&[with_entry(buy(&env, Some(friend_quote)), &entry)], &[&t.kp]).unwrap();
    assert!(env.amount(&friend_quote) > before, "the allowed referrer is paid");
    let sell = with_entry(env.trade_ix(&l, Kind::SellExactIn, &t, 1_000_000, 0, Some(friend_quote)), &entry);
    env.send(&[sell], &[&t.kp]).unwrap();
    let second = Address::new_unique();
    env.set_token(&second, &q, &friend.pubkey(), 0);
    env.send(&[with_entry(buy(&env, Some(second)), &entry)], &[&t.kp]).unwrap();
    assert!(env.amount(&second) > 0);
    // Someone else's account with the friend's entry; the entry missing; another config's entry.
    expect_code(env.send(&[with_entry(buy(&env, Some(stranger_quote)), &entry)], &[&t.kp]), REFERRER_NOT_ALLOWED, "a stranger with the friend's entry");
    expect_code(env.send(&[buy(&env, Some(friend_quote))], &[&t.kp]), REFERRER_NOT_ALLOWED, "the entry left out");
    env.send(&[allow_ix(&alt_config, &partner.pubkey(), &stranger.pubkey())], &[&partner]).unwrap();
    expect_code(env.send(&[with_entry(buy(&env, Some(stranger_quote)), &referrer_entry(&alt_config, &stranger.pubkey()))], &[&t.kp]),
        REFERRER_NOT_ALLOWED, "another config's entry");
    // A copy of the entry at another address.
    let copy = Address::new_unique();
    let acct = env.svm.get_account(&entry).unwrap();
    env.svm.set_account(copy, acct).unwrap();
    expect_code(env.send(&[with_entry(buy(&env, Some(friend_quote)), &copy)], &[&t.kp]), REFERRER_NOT_ALLOWED, "a copy of the entry");
    // No referrer: trading needs no entry; an entry without a referrer is refused.
    env.send(&[buy(&env, None)], &[&t.kp]).unwrap();
    let mut extra = buy(&env, None);
    extra.accounts.push(AccountMeta::new(friend_quote, false));
    extra.accounts.push(AccountMeta::new_readonly(entry, false));
    // (that is a referrer and its entry: fine) — but an entry on a config without the list is not.
    env.send(&[extra], &[&t.kp]).unwrap();
    let l2 = env.launch(&open_config, &creator, 0);
    let t2 = env.trader(&l2, 1 << 50);
    let r = with_entry(env.trade_ix(&l2, Kind::BuyExactIn, &t2, 1_000_000_000, 0, Some(friend_quote)), &entry);
    expect_code(env.send(&[r], &[&t2.kp]), 2, "an entry on a config without an allow-list");
    // Revoking: by the partner only; the rent goes back; the referrer is refused again.
    expect_code(env.send(&[revoke_ix(&config, &stranger.pubkey(), &friend.pubkey())], &[&stranger]), WRONG_OWNER, "revoking by someone else");
    let mut cross = revoke_ix(&alt_config, &partner.pubkey(), &friend.pubkey());
    cross.accounts[2].pubkey = entry;
    expect_code(env.send(&[cross], &[&partner]), 19, "revoking another config's entry");
    let alt = revoke_ix(&alt_config, &partner.pubkey(), &stranger.pubkey());
    check_refusals(&mut env, &revoke_ix(&config, &partner.pubkey(), &friend.pubkey()), &alt, "revoke_referrer");
    // In one transaction the closed entry is still there, but no longer counts.
    let trade = with_entry(buy(&env, Some(friend_quote)), &entry);
    expect_code(env.send(&[revoke_ix(&config, &partner.pubkey(), &friend.pubkey()), trade], &[&partner, &t.kp]), REFERRER_NOT_ALLOWED, "a referrer revoked a moment ago");
    let rent = env.svm.get_account(&entry).unwrap().lamports;
    let had = env.svm.get_account(&partner.pubkey()).unwrap().lamports;
    env.send(&[revoke_ix(&config, &partner.pubkey(), &friend.pubkey())], &[&partner]).unwrap();
    assert!(env.svm.get_account(&entry).is_none_or(|a| a.lamports == 0), "the entry is closed");
    assert!(env.svm.get_account(&partner.pubkey()).unwrap().lamports >= had + rent - 10_000, "its rent goes back to the partner");
    env.svm.expire_blockhash();
    expect_code(env.send(&[with_entry(buy(&env, Some(friend_quote)), &entry)], &[&t.kp]), REFERRER_NOT_ALLOWED, "a revoked referrer");
    // And allowed again.
    env.send(&[allow_ix(&config, &partner.pubkey(), &friend.pubkey())], &[&partner]).unwrap();
    env.send(&[with_entry(buy(&env, Some(friend_quote)), &entry)], &[&t.kp]).unwrap();
}

/// Third review, L-1: with LP enabled, a swap sweeps unstaked LP's share of
/// its fee at once, so no LP instruction finds fees waiting and moves the
/// price with them; a swap without the LP state is refused. Before LP is
/// enabled the ninth account is optional (review U, L/I-1): a client that
/// always passes the LP state's address works before and after enable_lp.
#[test]
fn swaps_sweep_so_lp_instructions_move_no_price() {
    let mut env = Env::new();
    let (l, _, _, t, _) = graduated(&mut env);
    let p = l.pool();
    let k = lp_keys(&l);
    let always_nine = |env: &Env| {
        let mut i = env.swap_ix_without_lp(&l, &t, 0, 1 << 30, 0);
        i.accounts.push(AccountMeta::new(k.state, false));
        i
    };
    env.send(&[always_nine(&env)], &[&t.kp]).unwrap(); // before LP: the ninth is ignored
    env.send(&[env.swap_ix_without_lp(&l, &t, 1, 1 << 40, 0)], &[&t.kp]).unwrap(); // and eight still work
    let mut ten = always_nine(&env);
    ten.accounts.push(AccountMeta::new_readonly(Address::new_unique(), false));
    expect_code(env.send(&[ten], &[&t.kp]), 2, "ten accounts");
    let payer = env.user();
    env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
    env.svm.expire_blockhash();
    env.send(&[always_nine(&env)], &[&t.kp]).unwrap(); // the same nine accounts after LP
    let h = env.holder(&l, &t, 1 << 45);
    env.send(&[env.add_lp_ix(&l, &h, 1 << 34, 1 << 45, 0)], &[&h.t.kp]).unwrap(); // unstaked LP
    expect_code(env.send(&[env.swap_ix_without_lp(&l, &t, 0, 1 << 30, 0)], &[&t.kp]), 2, "a swap without the LP state");
    let mut wrong = env.swap_ix(&l, &t, 0, 1 << 30, 0);
    *wrong.accounts.last_mut().unwrap() = AccountMeta::new(Address::new_unique(), false);
    assert!(env.send(&[wrong], &[&t.kp]).is_err(), "a swap with a stand-in LP state");
    for i in 0..6 {
        let before_q = read_pool(&env.data(&p.pool)).quote;
        env.send(&[env.swap_ix(&l, &t, i % 2, if i % 2 == 0 { 1 << 34 } else { 1 << 44 }, 0)], &[&t.kp]).unwrap();
        let pool = read_pool(&env.data(&p.pool));
        let lp = read_lp(&env.data(&k.state));
        assert_eq!(lp.mark, pool.acc, "the swap swept");
        assert_eq!(pool.unstaked_fees(&lp), 0);
        let _ = before_q;
        // An LP instruction now: the quote per base is what the swap left.
        let (q0, b0) = (pool.quote as u128, pool.base as u128);
        env.send(&[env.remove_lp_ix(&l, &h, 1 << 10, 0, 0)], &[&h.t.kp]).unwrap();
        let after = read_pool(&env.data(&p.pool));
        // Removing takes ⌊lp·Q/S⌋ and ⌊lp·B/S⌋: the price moves by rounding only.
        let (q1, b1) = (after.quote as u128, after.base as u128);
        let moved = (q1 * b0).abs_diff(q0 * b1);
        assert!(moved * 1_000_000 <= q0 * b1, "an LP instruction moved the price by more than rounding");
    }
}

// -------------------------------------------------------- holder rewards

const ZERO_AMOUNT: u32 = 12;

fn holder_params() -> ConfigParams {
    ConfigParams { holder_share_bps: 2_000, ..simple_params() }
}

fn holder_position(l: &Launch, owner: &Address) -> Address {
    pda(&[b"holder", l.curve.as_ref(), owner.as_ref()], &launchpad_id())
}

fn holder_vault(l: &Launch) -> Address {
    pda(&[b"holder-vault", l.curve.as_ref()], &launchpad_id())
}

fn read_holder(d: &[u8]) -> model::Holder {
    let (inactive, activate_slot) = if d.len() >= 136 { (u64_at(d, 120), u64_at(d, 128)) } else { (0, 0) };
    model::Holder { staked: u64_at(d, 72), snapshot: (u64_at(d, 88) as u128) << 64 | u64_at(d, 80) as u128, pending: u64_at(d, 96), unlock_slot: u64_at(d, 104), inactive, activate_slot }
}

impl Env {
    fn holder_stake_ix(&self, l: &Launch, owner: &Address, from: &Address, amount: u64) -> Instruction {
        ix(launchpad_id(), words(14, &[amount]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new(*owner, true),
            AccountMeta::new(holder_position(l, owner), false),
            AccountMeta::new(*from, false),
            AccountMeta::new(holder_vault(l), false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new_readonly(l.mint, false),
            AccountMeta::new_readonly(token_program(), false),
            AccountMeta::new_readonly(system_program(), false),
        ])
    }

    fn holder_unstake_ix(&self, l: &Launch, owner: &Address, to: &Address, amount: u64) -> Instruction {
        ix(launchpad_id(), words(15, &[amount]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(holder_position(l, owner), false),
            AccountMeta::new(*to, false),
            AccountMeta::new(holder_vault(l), false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn holder_claim_ix(&self, l: &Launch, owner: &Address, to: &Address) -> Instruction {
        ix(launchpad_id(), words(16, &[]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(holder_position(l, owner), false),
            AccountMeta::new(*to, false),
            AccountMeta::new(l.quote_vault, false),
            AccountMeta::new_readonly(l.authority, false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }
}

/// The model's verdict and the program's agree: both succeed, or both
/// fail with the model's error code.
fn agree<T: std::fmt::Debug>(m: &model::Result<T>, r: &Result<Vec<String>, String>, what: &str) {
    match m {
        Ok(_) => assert!(r.is_ok(), "{what}: the model succeeded, the program failed: {r:?}"),
        Err(e) => assert_eq!(code(r), Some(*e as u32), "{what}: the model refused with {e:?}, the program: {r:?}"),
    }
}

/// Random trades, stakes, unstakes, claims and waits by three holders and
/// an outsider, on configs with random holder shares: after every step the
/// curve, every position, the holder vault and the quote vault are exactly
/// the model's, and every refusal is the model's.
#[test]
fn holder_rewards_match_the_model() {
    let mut rng = Rng(0x7633_4801);
    let mut ops = [0u64; 5];
    for _ in 0..cases() {
        let mut env = Env::new();
        let p = ConfigParams { holder_share_bps: rng.range(1, 5_000), ..simple_params() };
        let c = Config::new(p.clone()).unwrap();
        let config = env.config(&p);
        let creator = env.user();
        let l = env.launch(&config, &creator, 0);
        let mut m = env.curve(&l);
        let q = env.quote_mint;
        let ts: Vec<Trader> = (0..4).map(|_| env.trader(&l, 1 << 60)).collect();
        let tos: Vec<Address> = ts.iter().map(|t| env.token_account(&q, &t.kp.pubkey(), 0)).collect();
        let mut hs = [model::Holder::default(); 3];
        for step in 0..50 {
            if rng.below(3) == 0 {
                env.warp(if rng.below(2) == 0 { 1 } else { rng.range(1, 120) });
            }
            let now = env.slot();
            let i = rng.below(3) as usize;
            let kp = ts[i].kp.insecure_clone();
            let owner = kp.pubkey();
            let what = format!("step {step}");
            match rng.below(6) {
                0 | 1 => {
                    let who = if rng.below(3) == 0 { 3 } else { i };
                    let held = env.amount(&ts[who].base);
                    let (kind, a) = if rng.below(3) == 0 && held > 0 { (Kind::SellExactIn, rng.wide(held)) } else { (Kind::BuyExactIn, rng.wide(c.threshold / 20 + 1)) };
                    let mm = m.trade(&c, kind, a, 0, now, false);
                    let t = &ts[who];
                    let r = env.trade(&l, kind, t, a, 0, None);
                    assert_eq!(mm.is_ok(), r.is_ok(), "{what}: trade {kind:?} {a}: {mm:?} {r:?}");
                    if let Ok(t) = mm {
                        assert!(t.holder == 0 || m.holder_staked >= model::min_staked(&c));
                        ops[0] += (t.holder > 0) as u64;
                    }
                }
                2 => {
                    let wallet = env.amount(&ts[i].base);
                    let a = rng.wide(wallet.max(1)).min(wallet);
                    let mm = m.holder_stake(&c, &mut hs[i], a, now);
                    let r = env.send(&[env.holder_stake_ix(&l, &owner, &ts[i].base, a)], &[&kp]);
                    agree(&mm, &r, &format!("{what}: stake {a}"));
                    ops[1] += mm.is_ok() as u64;
                }
                3 => {
                    let all = (hs[i].staked + hs[i].inactive).max(1);
                    let a = rng.wide(all).min(all);
                    if hs[i] == model::Holder::default() {
                        continue; // no position yet
                    }
                    let mm = m.holder_unstake(&mut hs[i], a, now);
                    let r = env.send(&[env.holder_unstake_ix(&l, &owner, &ts[i].base, a)], &[&kp]);
                    agree(&mm, &r, &format!("{what}: unstake {a}"));
                    ops[2] += mm.is_ok() as u64;
                }
                _ => {
                    if hs[i] == model::Holder::default() {
                        continue;
                    }
                    let before = env.amount(&tos[i]);
                    let mm = m.holder_claim(&mut hs[i], now);
                    let r = env.send(&[env.holder_claim_ix(&l, &owner, &tos[i])], &[&kp]);
                    agree(&mm, &r, &format!("{what}: claim"));
                    if let Ok(paid) = mm {
                        assert_eq!(env.amount(&tos[i]) - before, paid, "{what}: the claim paid the model's amount");
                        ops[3] += 1;
                    } else {
                        ops[4] += 1;
                    }
                }
            }
            assert_eq!(env.curve(&l), m, "{what}: the curve");
            for (j, h) in hs.iter().enumerate() {
                if *h != model::Holder::default() {
                    assert_eq!(read_holder(&env.data(&holder_position(&l, &ts[j].kp.pubkey()))), *h, "{what}: position {j}");
                }
            }
            if m.holder_staked > 0 || env.svm.get_account(&holder_vault(&l)).is_some() {
                assert_eq!(env.amount(&holder_vault(&l)), m.holder_staked + m.holder_inactive, "{what}: the holder vault holds the stake");
            }
            assert_eq!(env.amount(&l.quote_vault) as u128, m.quote_owed(), "{what}: the quote vault holds the reserve and every fee owed");
        }
    }
    assert!(ops.iter().all(|&n| n > 0), "every kind of step ran: {ops:?}");
}

/// Two launches on a holder config, the same staker on both, fees owed on both.
fn two_holder_launches(env: &mut Env) -> (Launch, Launch, Trader, Trader, Address, Address) {
    let config = env.config(&holder_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let l2 = env.launch(&config, &creator, 0);
    let s = env.trader(&l, 1 << 62);
    let base2 = env.token_account(&l2.mint, &s.kp.pubkey(), 0);
    let s2 = Trader { kp: s.kp.insecure_clone(), quote: s.quote, base: base2 };
    let t = env.trader(&l, 1 << 62);
    let t2 = env.trader(&l2, 1 << 62);
    let q = env.quote_mint;
    let to = env.token_account(&q, &s.kp.pubkey(), 0);
    let kp = s.kp.insecure_clone();
    for (l, s, t) in [(&l, &s, &t), (&l2, &s2, &t2)] {
        env.trade(l, Kind::BuyExactIn, s, 1_000_000_000, 0, None).unwrap();
        let half = env.amount(&s.base) / 2;
        env.send(&[env.holder_stake_ix(l, &kp.pubkey(), &s.base, half)], &[&kp]).unwrap();
        // Active after the wait, by a claim of nothing.
        env.warp(model::HOLDER_ACTIVATION_SLOTS);
        env.send(&[env.holder_claim_ix(l, &kp.pubkey(), &to)], &[&kp]).unwrap();
        env.trade(l, Kind::BuyExactIn, t, 1_000_000_000, 0, None).unwrap();
        assert!(env.curve(l).holder_fees > 0, "a holder share was taken");
    }
    (l, l2, s, s2, to, to)
}

/// A first stake creates the holder vault and the position at the owner's
/// cost, so the owner must sign before anything is created.
#[test]
fn a_first_stake_needs_its_owners_signature() {
    let mut env = Env::new();
    let config = env.config(&holder_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let s = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &s, 1_000_000_000, 0, None).unwrap();
    let ix = env.holder_stake_ix(&l, &s.kp.pubkey(), &s.base, 1_000);
    refused_unsigned(&mut env, &ix, 2);
    env.send(&[ix], &[&s.kp]).unwrap();
}

#[test]
fn holder_rules_hold() {
    let mut env = Env::new();
    // Configs: at most 50%, not with fees in tokens; carried in fee_mode bits 16–31.
    let partner = env.partner.insecure_clone();
    for (id, share, base, ok) in [(60u64, 5_000u64, false, true), (61, 5_001, false, false), (62, 100, true, false), (63, 1 << 40, false, false)] {
        let p = ConfigParams { base_fees: base, ..simple_params() };
        let mut ix = env.config_ix(&partner.pubkey(), id, &p, &env.quote_mint.clone());
        let raw = u64::from_le_bytes(ix.data[160..168].try_into().unwrap()) | share << 16;
        ix.data[160..168].copy_from_slice(&raw.to_le_bytes());
        let r = env.send(&[ix], &[&partner]);
        if ok { r.unwrap(); } else { expect_code(r, BAD_PARAMS, &format!("holder share {share}, base fees {base}")); }
    }
    // A config without a share: no staking.
    let plain = env.config(&simple_params());
    let creator = env.user();
    let lp = env.launch(&plain, &creator, 0);
    let tp = env.trader(&lp, 1 << 62);
    env.trade(&lp, Kind::BuyExactIn, &tp, 1_000_000_000, 0, None).unwrap();
    let kp = tp.kp.insecure_clone();
    expect_code(env.send(&[env.holder_stake_ix(&lp, &kp.pubkey(), &tp.base, 1 << 20)], &[&kp]), BAD_PARAMS, "staking without a share");

    let (l, l2, s, _, to, _) = two_holder_launches(&mut env);
    let kp = s.kp.insecure_clone();
    let me = kp.pubkey();
    // The lock, then too much, then nothing.
    expect_code(env.send(&[env.holder_unstake_ix(&l, &me, &s.base, 1)], &[&kp]), LOCKED, "unstaking inside the lock");
    env.warp(model::HOLDER_LOCK_SLOTS);
    let staked = read_holder(&env.data(&holder_position(&l, &me))).staked;
    expect_code(env.send(&[env.holder_unstake_ix(&l, &me, &s.base, staked + 1)], &[&kp]), BAD_PARAMS, "unstaking more than staked");
    expect_code(env.send(&[env.holder_unstake_ix(&l, &me, &s.base, 0)], &[&kp]), ZERO_AMOUNT, "unstaking nothing");
    expect_code(env.send(&[env.holder_stake_ix(&l, &me, &s.base, 0)], &[&kp]), ZERO_AMOUNT, "staking nothing");
    // Claims: once, then nothing.
    env.send(&[env.holder_claim_ix(&l, &me, &to)], &[&kp]).unwrap();
    assert!(env.amount(&to) > 0);
    expect_code(env.send(&[env.holder_claim_ix(&l, &me, &to)], &[&kp]), NOTHING_TO_CLAIM, "claiming twice");
    // Nobody else's position: someone else signing for it, or naming it as theirs.
    let mallory = env.user();
    let mto = env.token_account(&env.quote_mint.clone(), &mallory.pubkey(), 0);
    let mbase = env.token_account(&l.mint, &mallory.pubkey(), 0);
    let mut steal = env.holder_claim_ix(&l2, &mallory.pubkey(), &mto);
    steal.accounts[3].pubkey = holder_position(&l2, &me);
    expect_code(env.send(&[steal], &[&mallory]), WRONG_OWNER, "claiming someone else's position");
    let mut steal = env.holder_unstake_ix(&l, &mallory.pubkey(), &mbase, 1);
    steal.accounts[2].pubkey = holder_position(&l, &me);
    expect_code(env.send(&[steal], &[&mallory]), WRONG_OWNER, "unstaking someone else's position");
    // A position of another launch.
    let mut other = env.holder_claim_ix(&l, &me, &to);
    other.accounts[3].pubkey = holder_position(&l2, &me);
    expect_code(env.send(&[other], &[&kp]), WRONG_ADDRESS, "a position of another launch");
    // Paying a vault into itself (a self-transfer the token program would
    // allow): the entrypoint refuses any account given twice (3).
    let t = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
    expect_code(env.send(&[env.holder_unstake_ix(&l, &me, &holder_vault(&l), 1)], &[&kp]), 3, "unstaking into the holder vault");
    expect_code(env.send(&[env.holder_claim_ix(&l, &me, &l.quote_vault)], &[&kp]), 3, "claiming into the quote vault");
    // Graduation: no more staking, but unstaking and claiming go on, and the stakers' fees stay.
    let t = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
    sell_out(&mut env, &l, &t);
    let payer = env.user();
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    let gix = env.graduate_ix(&l, &payer.pubkey(), &left);
    env.send(&[gix], &[&payer]).unwrap();
    let m = env.curve(&l);
    assert_eq!(m.state, 2);
    assert!(m.holder_fees > 0 && env.amount(&l.quote_vault) as u128 == m.quote_owed(), "graduation leaves the stakers' fees in the vault");
    let had = env.amount(&s.base);
    expect_code(env.send(&[env.holder_stake_ix(&l, &me, &s.base, 1)], &[&kp]), BAD_PARAMS, "staking after graduation");
    env.send(&[env.holder_claim_ix(&l, &me, &to)], &[&kp]).unwrap();
    env.warp(model::HOLDER_LOCK_SLOTS);
    let staked = read_holder(&env.data(&holder_position(&l, &me))).staked;
    env.send(&[env.holder_unstake_ix(&l, &me, &s.base, staked)], &[&kp]).unwrap();
    assert_eq!(env.amount(&s.base), had + staked, "every staked token back after graduation");
    assert_eq!(env.curve(&l).holder_staked, 0);
}

#[test]
fn holder_instructions_refuse_every_substitution() {
    let mut env = Env::new();
    let (l, l2, s, s2, to, _) = two_holder_launches(&mut env);
    let kp = s.kp.insecure_clone();
    let me = kp.pubkey();
    // Stake (position and vault exist): the owner's token account is theirs to choose.
    let ix = env.holder_stake_ix(&l, &me, &s.base, 1_000);
    let alt = env.holder_stake_ix(&l2, &me, &s2.base, 1_000);
    matrix(&mut env, &ix, &alt, &[&kp], &[4], "holder_stake");
    // Claim: fees owed on both.
    let ix = env.holder_claim_ix(&l, &me, &to);
    let alt = env.holder_claim_ix(&l2, &me, &to);
    matrix(&mut env, &ix, &alt, &[&kp], &[4], "holder_claim");
    // Unstake, after the lock.
    env.warp(model::HOLDER_LOCK_SLOTS);
    let ix = env.holder_unstake_ix(&l, &me, &s.base, 1_000);
    let alt = env.holder_unstake_ix(&l2, &me, &s2.base, 1_000);
    matrix(&mut env, &ix, &alt, &[&kp], &[3], "holder_unstake");
    // A first stake must create the position and the vault at their own addresses.
    let config = env.config(&holder_params());
    let creator = env.user();
    let l3 = env.launch(&config, &creator, 0);
    let t3 = env.trader(&l3, 1 << 62);
    env.trade(&l3, Kind::BuyExactIn, &t3, 1_000_000_000, 0, None).unwrap();
    let k3 = t3.kp.insecure_clone();
    for (i, wrong) in [(3usize, Address::new_unique()), (5, Address::new_unique()), (3, holder_position(&l, &k3.pubkey())), (5, holder_vault(&l))] {
        let mut bad = env.holder_stake_ix(&l3, &k3.pubkey(), &t3.base, 1 << 20);
        bad.accounts[i].pubkey = wrong;
        assert!(env.send(&[bad], &[&k3]).is_err(), "a first stake with account {i} elsewhere");
    }
    env.send(&[env.holder_stake_ix(&l3, &k3.pubkey(), &t3.base, 1 << 20)], &[&k3]).unwrap();
}

#[test]
fn holder_compute_budgets() {
    let mut env = Env::new();
    let (l, _, s, _, to, _) = two_holder_launches(&mut env);
    let kp = s.kp.insecure_clone();
    let me = kp.pubkey();
    let units = |env: &mut Env, ixs: &[Instruction], signers: &[&Keypair]| {
        env.svm.expire_blockhash();
        let tx = Transaction::new(signers, Message::new(&[&[compute_limit(1_400_000)], ixs].concat(), Some(&signers[0].pubkey())), env.svm.latest_blockhash());
        env.svm.send_transaction(tx).unwrap().compute_units_consumed
    };
    let t = env.trader(&l, 1 << 62);
    let buy = { let ix = env.trade_ix(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None); units(&mut env, &[ix], &[&t.kp]) };
    let stake = { let ix = env.holder_stake_ix(&l, &me, &s.base, 1_000); units(&mut env, &[ix], &[&kp]) };
    let claim = { let ix = env.holder_claim_ix(&l, &me, &to); units(&mut env, &[ix], &[&kp]) };
    env.warp(model::HOLDER_LOCK_SLOTS);
    let unstake = { let ix = env.holder_unstake_ix(&l, &me, &s.base, 1_000); units(&mut env, &[ix], &[&kp]) };
    eprintln!("compute units with holder rewards: buy {buy}, holder_stake {stake}, holder_claim {claim}, holder_unstake {unstake}");
    assert!(buy < 200_000 && stake < 200_000 && claim < 200_000 && unstake < 200_000);
}

/// Review H-1 (M-1): staking just before a large trade and claiming right
/// after, in one transaction, must earn nothing from that trade: a new
/// stake earns only once active, HOLDER_ACTIVATION_SLOTS later, from its
/// first settle then. The passive staker gets the whole holder share.
#[test]
fn a_stake_in_the_same_transaction_as_a_trade_earns_nothing_from_it() {
    let mut env = Env::new();
    let config = env.config(&holder_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let c = Config::new(holder_params()).unwrap();
    let q = env.quote_mint;
    // A passive staker, staked and active.
    let p = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &p, c.threshold / 10, 0, None).unwrap();
    let pk = p.kp.insecure_clone();
    let pto = env.token_account(&q, &pk.pubkey(), 0);
    let staked = env.amount(&p.base);
    env.send(&[env.holder_stake_ix(&l, &pk.pubkey(), &p.base, staked)], &[&pk]).unwrap();
    env.warp(10);
    let _ = env.send(&[env.holder_claim_ix(&l, &pk.pubkey(), &pto)], &[&pk]);
    // The attacker holds tokens but hasn't staked; a victim's large buy is visible.
    let a = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &a, c.threshold / 10, 0, None).unwrap();
    let ak = a.kp.insecure_clone();
    let ato = env.token_account(&q, &ak.pubkey(), 0);
    let theirs = env.amount(&a.base);
    let v = env.trader(&l, 1 << 62);
    let vk = v.kp.insecure_clone();
    let big = c.threshold / 3;
    // Stake, the large buy, claim: one transaction.
    let before = env.curve(&l);
    let r = env.send(&[
        env.holder_stake_ix(&l, &ak.pubkey(), &a.base, theirs),
        env.trade_ix(&l, Kind::BuyExactIn, &v, big, 0, None),
        env.holder_claim_ix(&l, &ak.pubkey(), &ato),
    ], &[&ak, &vk]);
    let took = env.amount(&ato);
    assert_eq!(took, 0, "the attacker took {took} of the large buy's holder share");
    expect_code(r, NOTHING_TO_CLAIM, "a claim in the stake's transaction");
    assert_eq!(env.curve(&l), before, "the whole transaction was refused");
    // Without the claim it goes through; the stake waits, and earns nothing
    // from the buy in its transaction, then or later.
    env.send(&[
        env.holder_stake_ix(&l, &ak.pubkey(), &a.base, theirs),
        env.trade_ix(&l, Kind::BuyExactIn, &v, big, 0, None),
    ], &[&ak, &vk]).unwrap();
    let after = env.curve(&l);
    let share = after.holder_fees - before.holder_fees;
    assert!(share > 0, "the large buy paid a holder share");
    let ap = read_holder(&env.data(&holder_position(&l, &ak.pubkey())));
    assert_eq!((ap.staked, ap.inactive), (0, theirs), "the new stake is inactive");
    assert_eq!(after.holder_claimable(&ap), 0);
    let pp = read_holder(&env.data(&holder_position(&l, &pk.pubkey())));
    let earned = after.holder_claimable(&pp) - before.holder_claimable(&pp);
    assert!(share - earned <= 1, "the passive staker earned the whole share: {earned} of {share}");
    env.warp(1);
    expect_code(env.send(&[env.holder_claim_ix(&l, &ak.pubkey(), &ato)], &[&ak]), NOTHING_TO_CLAIM, "a slot later, still inactive");
    env.warp(model::HOLDER_ACTIVATION_SLOTS);
    env.send(&[env.holder_claim_ix(&l, &ak.pubkey(), &ato)], &[&ak]).unwrap();
    assert_eq!(env.amount(&ato), 0, "activated, having earned nothing");
    let ap = read_holder(&env.data(&holder_position(&l, &ak.pubkey())));
    assert_eq!((ap.staked, ap.inactive), (theirs, 0), "now active");
    assert_eq!(env.curve(&l).holder_staked, staked + theirs);
}

/// Review H-2 (L-1): a trader who stakes a sliver (below the minimum, a
/// share of the sale) gets no rebate of their own fee: no holder share is
/// taken until enough is staked.
#[test]
fn a_sliver_of_stake_takes_no_share() {
    let mut env = Env::new();
    let config = env.config(&holder_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let c = Config::new(holder_params()).unwrap();
    let min = model::min_staked(&c);
    assert!(min > model::MIN_STAKED, "the minimum scales with the sale");
    let t = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &t, c.threshold / 10, 0, None).unwrap();
    let k = t.kp.insecure_clone();
    let to = env.token_account(&env.quote_mint.clone(), &k.pubkey(), 0);
    env.send(&[env.holder_stake_ix(&l, &k.pubkey(), &t.base, min - 1)], &[&k]).unwrap();
    env.warp(model::HOLDER_ACTIVATION_SLOTS);
    let _ = env.send(&[env.holder_claim_ix(&l, &k.pubkey(), &to)], &[&k]); // activates
    assert_eq!(env.curve(&l).holder_staked, min - 1, "active");
    env.trade(&l, Kind::BuyExactIn, &t, c.threshold / 10, 0, None).unwrap();
    assert_eq!(env.curve(&l).holder_fees, 0, "under the minimum, no share is taken");
}

/// Review H-3 (I-1): the accumulator's u128 addition aborts on overflow
/// rather than wrap (Rattle checks u128 arithmetic), so a position's
/// `acc − snapshot` can never underflow.
#[test]
fn the_accumulator_aborts_rather_than_wraps() {
    let mut env = Env::new();
    let config = env.config(&holder_params());
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let c = Config::new(holder_params()).unwrap();
    let t = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &t, c.threshold / 5, 0, None).unwrap();
    let k = t.kp.insecure_clone();
    let all = env.amount(&t.base);
    let to = env.token_account(&env.quote_mint.clone(), &k.pubkey(), 0);
    env.send(&[env.holder_stake_ix(&l, &k.pubkey(), &t.base, all)], &[&k]).unwrap();
    env.warp(model::HOLDER_ACTIVATION_SLOTS);
    env.send(&[env.holder_claim_ix(&l, &k.pubkey(), &to)], &[&k]).unwrap();
    // Push the accumulator to the top of u128.
    let mut acc = env.svm.get_account(&l.curve).unwrap();
    acc.data[328..336].copy_from_slice(&u64::MAX.to_le_bytes());
    acc.data[336..344].copy_from_slice(&u64::MAX.to_le_bytes());
    env.svm.set_account(l.curve, acc).unwrap();
    let r = env.trade(&l, Kind::BuyExactIn, &t, c.threshold / 10, 0, None);
    assert!(r.is_err(), "a trade that would wrap the accumulator aborts");
    assert!(code(&r).is_none(), "by the checked arithmetic (no custom code): {r:?}");
}

// ------------------------------------------------- graduation to Raydium CPMM
//
// SPEC-v3, Graduation to Raydium CPMM: the real CPMM program and devnet
// accounts (tests/fetch-fixtures.sh).

fn cpmm_ids() -> (&'static str, &'static str) {
    if cluster() == Cluster::Mainnet { CPMM_MAINNET } else { CPMM_DEVNET }
}
fn cpmm_id() -> Address {
    Address::from_str(cpmm_ids().0).unwrap()
}
fn cpmm_fee_receiver() -> Address {
    Address::from_str(cpmm_ids().1).unwrap()
}
fn ata_program() -> Address {
    Address::from_str("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL").unwrap()
}
fn amm_config_address(index: u16) -> Address {
    pda(&[b"amm_config", &index.to_be_bytes()], &cpmm_id())
}
fn ata(owner: &Address, mint: &Address) -> Address {
    pda(&[owner.as_ref(), token_program().as_ref(), mint.as_ref()], &ata_program())
}

/// CPMM's accounts for a launch's pool on AmmConfig `index`.
#[derive(Clone, Copy, Debug)]
struct CpmmKeys {
    amm_config: Address,
    authority: Address,
    pool: Address,
    lp_mint: Address,
    lp_account: Address,
    mint0: Address,
    mint1: Address,
    vault0: Address,
    vault1: Address,
    observation: Address,
}

fn cpmm_keys(l: &Launch, quote_mint: &Address, index: u16) -> CpmmKeys {
    let amm_config = amm_config_address(index);
    let (mint0, mint1) = if l.mint.as_ref() < quote_mint.as_ref() { (l.mint, *quote_mint) } else { (*quote_mint, l.mint) };
    // The launch's own pool-state address (review C-1), not CPMM's canonical one.
    let pool = pda(&[b"cpmm_pool", l.curve.as_ref()], &launchpad_id());
    let lp_mint = pda(&[b"pool_lp_mint", pool.as_ref()], &cpmm_id());
    CpmmKeys {
        amm_config,
        authority: pda(&[b"vault_and_lp_mint_auth_seed"], &cpmm_id()),
        pool,
        lp_mint,
        lp_account: ata(&l.authority, &lp_mint),
        mint0,
        mint1,
        vault0: pda(&[b"pool_vault", pool.as_ref(), mint0.as_ref()], &cpmm_id()),
        vault1: pda(&[b"pool_vault", pool.as_ref(), mint1.as_ref()], &cpmm_id()),
        observation: pda(&[b"observation", pool.as_ref()], &cpmm_id()),
    }
}

fn cpmm_params(index: u16, burn_lp: bool) -> ConfigParams {
    let mut p = simple_params();
    p.pool_fee_bps = 0;
    p.cpmm = Some(model::Cpmm { amm_config_index: index, burn_lp });
    p
}

impl Env {
    fn graduate_cpmm_ix(&self, l: &Launch, payer: &Address, leftover_account: &Address, k: &CpmmKeys) -> Instruction {
        ix(launchpad_id(), words(17, &[]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new(*payer, true),
            AccountMeta::new_readonly(l.mint, false),
            AccountMeta::new(l.authority, false),
            AccountMeta::new(l.base_vault, false),
            AccountMeta::new(l.quote_vault, false),
            AccountMeta::new_readonly(self.quote_mint, false),
            AccountMeta::new(*leftover_account, false),
            AccountMeta::new_readonly(token_program(), false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(cpmm_id(), false),
            AccountMeta::new_readonly(k.amm_config, false),
            AccountMeta::new_readonly(k.authority, false),
            AccountMeta::new(k.pool, false),
            AccountMeta::new(k.lp_mint, false),
            AccountMeta::new(k.lp_account, false),
            AccountMeta::new(k.vault0, false),
            AccountMeta::new(k.vault1, false),
            AccountMeta::new(cpmm_fee_receiver(), false),
            AccountMeta::new(k.observation, false),
            AccountMeta::new_readonly(ata_program(), false),
        ])
    }

    /// A CPMM launch, sold out: (launch, its CPMM keys, a leftover account).
    fn sold_out_cpmm_launch(&mut self, config: &Address, index: u16) -> (Launch, CpmmKeys, Address) {
        let creator = self.user();
        let l = self.launch(config, &creator, 0);
        self.sell_out_cpmm_launch(l, index)
    }

    fn sell_out_cpmm_launch(&mut self, l: Launch, index: u16) -> (Launch, CpmmKeys, Address) {
        let t = self.trader(&l, 1 << 62);
        self.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
        sell_out(self, &l, &t);
        let left = self.token_account(&l.mint, &self.leftover.pubkey(), 0);
        let q = self.quote_mint;
        (l.clone_keys(), cpmm_keys(&l, &q, index), left)
    }
}

impl Launch {
    fn clone_keys(&self) -> Launch {
        Launch { ..*self }
    }
}

fn mint_supply(env: &Env, mint: &Address) -> u64 {
    u64_at(&env.data(mint), 36)
}

/// `swap_base_input` on a CPMM pool, `amount` of `mint_in` from `input` to `output`.
fn cpmm_swap(k: &CpmmKeys, payer: &Address, input: &Address, output: &Address, mint_in: &Address, amount: u64) -> Instruction {
    let (vin, vout, mint_out) = if *mint_in == k.mint0 { (k.vault0, k.vault1, k.mint1) } else { (k.vault1, k.vault0, k.mint0) };
    let mut data = vec![143, 190, 90, 218, 196, 30, 51, 222];
    data.extend_from_slice(&amount.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    ix(cpmm_id(), data, vec![
        AccountMeta::new_readonly(*payer, true),
        AccountMeta::new_readonly(k.authority, false),
        AccountMeta::new_readonly(k.amm_config, false),
        AccountMeta::new(k.pool, false),
        AccountMeta::new(*input, false),
        AccountMeta::new(*output, false),
        AccountMeta::new(vin, false),
        AccountMeta::new(vout, false),
        AccountMeta::new_readonly(token_program(), false),
        AccountMeta::new_readonly(token_program(), false),
        AccountMeta::new_readonly(*mint_in, false),
        AccountMeta::new_readonly(mint_out, false),
        AccountMeta::new(k.observation, false),
    ])
}

/// Graduation into CPMM moves exactly the model's amounts into CPMM's
/// vaults, books the migration fee as the model does, keeps the LP locked
/// in the curve authority's account, costs the caller only CPMM's fee and
/// rents, and leaves a pool that trades; in a test-USDC and a wrapped-SOL
/// quote, with the launch's mint on either side of the quote mint.
#[test]
fn cpmm_graduation_matches_the_model() {
    let mut orders = [0u32; 2];
    for native in [false, true] {
        for i in 0..6u8 {
            // Test USDC at a low or a high address, so the launch's mint
            // sorts after or before it; wrapped SOL is where it is.
            let mut quote = [i; 32];
            quote[0] = if i % 2 == 0 { 0x01 } else { 0xfe };
            let mut env = if native { Env::native() } else { Env::with_quote(Address::new_from_array(quote), 6) };
            let config = env.config(&cpmm_params(0, false));
            let c = Config::new(cpmm_params(0, false)).unwrap();
            let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
            orders[(k.mint0 == l.mint) as usize] += 1;
            let mut want = env.curve(&l);
            let g = want.graduate_cpmm(&c, env.slot()).unwrap();
            let payer = env.user();
            let before = env.svm.get_balance(&payer.pubkey()).unwrap();
            let base_before = env.amount(&l.base_vault);
            let quote_before = env.amount(&l.quote_vault);
            let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
            env.send(&[ix], &[&payer]).unwrap();
            let cost = before - env.svm.get_balance(&payer.pubkey()).unwrap();
            let (base_in, quote_in) = if k.mint0 == l.mint { (k.vault0, k.vault1) } else { (k.vault1, k.vault0) };
            assert_eq!(env.amount(&base_in), g.pool_tokens, "CPMM holds the pool's tokens");
            assert_eq!(env.amount(&quote_in), g.pool_quote, "CPMM holds the pool's quote");
            assert_eq!(base_before - env.amount(&l.base_vault), g.pool_tokens + g.leftover, "the base vault lost the pool's tokens and the leftover");
            assert_eq!(quote_before - env.amount(&l.quote_vault), g.pool_quote, "the quote vault lost the pool's quote");
            assert_eq!(env.amount(&left), g.leftover, "the leftover went to the receiver");
            let got = env.curve(&l);
            assert_eq!((got.state, got.reserve, got.creator_fees, got.platform_fees), (want.state, want.reserve, want.creator_fees, want.platform_fees), "the books match the model");
            assert_eq!(&env.data(&l.curve)[CURVE_POOL..CURVE_POOL + 32], k.pool.as_ref(), "the curve records CPMM's pool");
            let lp = env.amount(&k.lp_account);
            assert!(lp > 0 && lp == mint_supply(&env, &k.lp_mint), "all the LP minted is locked with the curve's authority");
            assert_eq!(env.svm.get_balance(&l.authority).unwrap_or(0), 0, "the authority ends empty");
            assert!(cost > 150_000_000 && cost < 175_000_000, "the caller paid CPMM's fee and rents: {cost}");
            // The pool trades (after its open time).
            let mut clock = env.svm.get_sysvar::<solana_clock::Clock>();
            clock.unix_timestamp += 10;
            env.svm.set_sysvar(&clock);
            let t = env.user();
            let tq = env.token_account(&env.quote_mint.clone(), &t.pubkey(), 1_000_000_000);
            let tb = env.token_account(&l.mint, &t.pubkey(), 0);
            if native {
                // A wrapped-SOL account holds its amount in lamports too.
                let mut a = env.svm.get_account(&tq).unwrap();
                a.lamports += 1_000_000_000;
                env.svm.set_account(tq, a).unwrap();
            }
            env.send(&[cpmm_swap(&k, &t.pubkey(), &tq, &tb, &env.quote_mint.clone(), 1_000_000_000)], &[&t]).unwrap();
            assert!(env.amount(&tb) > 0, "a buy on the new pool");
            // Graduated: neither path runs again.
            let again = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
            expect_code(env.send(&[again], &[&payer]), ALREADY_GRADUATED, "graduate twice");
        }
    }
    assert!(orders[0] > 0 && orders[1] > 0, "both mint orders: {orders:?}");
}

/// Run the full range of curve schedules, sale sizes and vesting terms
/// through tier 0. Alternate both quote assets and LP policies.
#[test]
fn random_cpmm_graduations_match_the_model() {
    let mut rng = Rng(0x6370_6d6d_0000_0001);
    for case in 0..cases() {
        let seed = rng.0;
        let native = case % 2 == 1;
        let burn_lp = case % 4 >= 2;
        let mut env = if native { Env::native() } else { Env::new() };
        let mut params = loop {
            let c = random_config(&mut rng);
            // A single buyer with 2^62 quote can fund the entire raise.
            if c.threshold < 1 << 61 {
                break c.p;
            }
        };
        params.pool_fee_bps = 0;
        params.cpmm = Some(model::Cpmm {
            amm_config_index: 0,
            burn_lp,
        });
        let config = env.config(&params);
        let creator = env.user();
        let launch = env.launch(&config, &creator, params.metadata_policy);
        let c = Config::new(params).unwrap();
        let trader = env.trader(&launch, 1 << 62);
        let mut expected = env.curve(&launch);
        let trade = expected
            .trade(&c, Kind::BuyExactIn, 1 << 62, 0, env.slot(), false)
            .unwrap();
        env.trade(&launch, Kind::BuyExactIn, &trader, 1 << 62, 0, None)
            .unwrap();
        assert_eq!(expected.state, 1);
        assert_eq!(env.curve(&launch), expected, "sell-out seed {seed:x}");
        assert_eq!(env.amount(&trader.base), trade.trader_buy_gets());
        assert_eq!(
            env.amount(&trader.quote),
            (1 << 62) - trade.trader_buy_pays()
        );

        let keys = cpmm_keys(&launch, &env.quote_mint, 0);
        let leftover = env.token_account(&launch.mint, &env.leftover.pubkey(), 0);
        let payer = env.user();
        let g = expected.graduate_cpmm(&c, env.slot()).unwrap();
        let ix = env.graduate_cpmm_ix(&launch, &payer.pubkey(), &leftover, &keys);
        env.send(&[ix], &[&payer])
            .unwrap_or_else(|e| panic!("graduation case {case} seed {seed:x}: {e}"));
        let (base, quote) = if keys.mint0 == launch.mint {
            (keys.vault0, keys.vault1)
        } else {
            (keys.vault1, keys.vault0)
        };
        assert_eq!(env.curve(&launch), expected, "graduation seed {seed:x}");
        assert_eq!(env.amount(&base), g.pool_tokens);
        assert_eq!(env.amount(&quote), g.pool_quote);
        assert_eq!(env.amount(&leftover), g.leftover);
        let held = env.amount(&launch.base_vault);
        assert_eq!(
            held,
            c.p.vest_amount + expected.creator_base_fees + expected.platform_base_fees
        );
        assert_eq!(
            held + g.pool_tokens + g.leftover + trade.trader_buy_gets(),
            c.p.total_supply
        );
        assert_eq!(
            env.amount(&launch.quote_vault) as u128,
            expected.quote_owed()
        );
        assert_eq!(
            expected.quote_owed() + g.pool_quote as u128,
            trade.trader_buy_pays() as u128
        );
        let lp = if burn_lp {
            0
        } else {
            model::isqrt(g.pool_tokens as u128 * g.pool_quote as u128) as u64 - 100
        };
        assert_eq!(mint_supply(&env, &keys.lp_mint), lp);
        assert_eq!(env.amount(&keys.lp_account), lp);
    }
}

#[test]
fn mainnet_random_cpmm_graduations_match_the_model() {
    on_mainnet(random_cpmm_graduations_match_the_model);
}

#[test]
fn cpmm_graduation_can_burn_the_lp() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, true));
    let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
    let payer = env.user();
    let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
    let logs = env.send(&[ix], &[&payer]).unwrap();
    let cu = logs.iter().rev().find(|s| s.contains(&launchpad_id().to_string()) && s.contains("consumed")).cloned().unwrap_or_default();
    println!("graduate_cpmm (burning the LP): {cu}");
    assert_eq!(env.amount(&k.lp_account), 0, "no LP left");
    assert_eq!(mint_supply(&env, &k.lp_mint), 0, "the LP supply is burned: nobody can withdraw");
    assert!(env.amount(&k.vault0) > 0 && env.amount(&k.vault1) > 0, "the liquidity stays in the pool");
}

/// Configs choose one path, and each instruction refuses the other's.
#[test]
fn cpmm_and_own_pool_paths_do_not_mix() {
    let mut env = Env::new();
    // Config validation.
    let mut p = cpmm_params(0, false);
    p.pool_fee_bps = 30;
    expect_code(env.try_config(&p).1, BAD_PARAMS, "a CPMM config with a pool v3 fee");
    let mut p = simple_params();
    p.pool_fee_bps = 0;
    expect_code(env.try_config(&p).1, BAD_PARAMS, "a pool v3 config without a fee");
    for (fee_mode_extra, what) in [(BURN_LP_BIT, "BURN_LP without CPMM"), (1u64 << 32, "an AmmConfig index without CPMM"), (1u64 << 48, "bits 48-63")] {
        let p = simple_params();
        let partner = env.partner.insecure_clone();
        let id = env.next_id;
        env.next_id += 1;
        let mut ixn = env.config_ix(&partner.pubkey(), id, &p, &env.quote_mint.clone());
        let at = 8 + 8 + 64 + 8 * 10;
        let w = u64_at(&ixn.data, at) | fee_mode_extra;
        ixn.data[at..at + 8].copy_from_slice(&w.to_le_bytes());
        expect_code(env.send(&[ixn], &[&partner]), BAD_PARAMS, what);
    }
    assert!(Config::new({ let mut p = cpmm_params(0, false); p.pool_fee_bps = 30; p }).is_err());
    // A CPMM launch can't graduate into pool v3, nor an own-pool launch into CPMM.
    let cpmm_config = env.config(&cpmm_params(0, false));
    let (l, k, left) = env.sold_out_cpmm_launch(&cpmm_config, 0);
    let payer = env.user();
    expect_code(env.send(&[env.graduate_ix(&l, &payer.pubkey(), &left)], &[&payer]), WRONG_CONFIG, "a CPMM launch into pool v3");
    let own = env.config(&simple_params());
    let (l2, k2, left2) = env.sold_out_cpmm_launch(&own, 0);
    expect_code(env.send(&[env.graduate_cpmm_ix(&l2, &payer.pubkey(), &left2, &k2)], &[&payer]), WRONG_CONFIG, "an own-pool launch into CPMM");
    // Not sold out.
    let creator = env.user();
    let l3 = env.launch(&cpmm_config, &creator, 0);
    let q = env.quote_mint;
    let k3 = cpmm_keys(&l3, &q, 0);
    let left3 = env.token_account(&l3.mint, &env.leftover.pubkey(), 0);
    expect_code(env.send(&[env.graduate_cpmm_ix(&l3, &payer.pubkey(), &left3, &k3)], &[&payer]), NOT_SOLD_OUT, "graduate before sell-out");
    let mut want = model::Curve { state: 1, ..model::Curve::default() };
    assert_eq!(want.graduate(&Config::new(cpmm_params(0, false)).unwrap(), 0).unwrap_err(), model::Error::WrongConfig);
    // The model and the program agree; the CPMM launch still graduates.
    let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
    env.send(&[ix], &[&payer]).unwrap();
}

/// Every account of graduate_cpmm substituted: another launch's, a copy,
/// a foreign-owned copy, a fresh address; and specific ones: a fake CPMM
/// program, another AmmConfig, another fee receiver, the own pool program.
#[test]
fn cpmm_graduation_refuses_every_substitution() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
    let (l2, k2, left2) = env.sold_out_cpmm_launch(&config, 0);
    // AmmConfig 1: CPMM's address for index 1, with index 0's data (as if
    // it existed): still not the config's index.
    let mut other = fixtures::account("cpmm_amm_config_0.json");
    other.data[10..12].copy_from_slice(&1u16.to_le_bytes());
    env.svm.set_account(amm_config_address(1), other).unwrap();
    // A fake CPMM: the own pool program deployed at another id, and a
    // fee receiver that isn't CPMM's.
    let fake_receiver = env.token_account(&native_mint(), &Address::new_unique(), 0);
    let payer = env.user();
    let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
    let alt = env.graduate_cpmm_ix(&l2, &payer.pubkey(), &left2, &k2);
    // Each refused by the launchpad's own checks, before any call.
    let targeted: Vec<(usize, Address, u32, &str)> = vec![
        (11, pool_id(), WRONG_PROGRAM, "the own pool program as CPMM"),
        (11, metadata_program(), WRONG_PROGRAM, "another program as CPMM"),
        (12, amm_config_address(1), WRONG_ADDRESS, "another AmmConfig"),
        (12, k2.pool, WRONG_ADDRESS, "another account as the AmmConfig"),
        (13, Address::new_unique(), WRONG_ADDRESS, "another CPMM authority"),
        (14, k2.pool, WRONG_ADDRESS, "another launch's pool"),
        (15, k2.lp_mint, WRONG_ADDRESS, "another LP mint"),
        (17, k2.vault0, WRONG_ADDRESS, "another pool vault"),
        (19, fake_receiver, WRONG_ADDRESS, "another fee receiver"),
        (20, k2.observation, WRONG_ADDRESS, "another observation"),
        (21, token_program(), 3, "the token program again as the associated-token program (a duplicate)"),
        (21, metadata_program(), WRONG_PROGRAM, "another associated-token program"),
        (16, ata(&payer.pubkey(), &k.lp_mint), WRONG_ADDRESS, "the LP to the caller"),
        (16, ata(&l.creator, &k.lp_mint), WRONG_ADDRESS, "the LP to the creator"),
    ];
    for (i, sub, want, what) in targeted {
        let mut bad = ix.clone();
        bad.accounts[i].pubkey = sub;
        expect_code(env.send(&[bad], &[&payer]), want, what);
    }
    // The curve's vaults in each other's place, and the pool's vaults swapped.
    for (i, j) in [(5, 6), (17, 18), (14, 15)] {
        let mut bad = ix.clone();
        bad.accounts.swap(i, j);
        assert!(env.send(&[bad], &[&payer]).is_err(), "accounts {i} and {j} swapped succeeded");
    }
    // The generic matrix: the leftover account (8) may be any of the
    // receiver's; the curve and lp accounts the caller can't pick.
    matrix(&mut env, &ix, &alt, &[&payer], &[8], "graduate_cpmm");
    // The leftover goes only to the configured receiver.
    let mine = env.token_account(&l2.mint, &payer.pubkey(), 0);
    expect_code(env.send(&[env.graduate_cpmm_ix(&l2, &payer.pubkey(), &mine, &k2)], &[&payer]), WRONG_OWNER, "the leftover to someone else");
}

/// CPMM's accounts for a pool at `pool` instead of the launch's own, all
/// consistent with each other, so only the pool's own address is wrong.
fn cpmm_keys_at(l: &Launch, quote_mint: &Address, pool: Address) -> CpmmKeys {
    let k = cpmm_keys(l, quote_mint, 0);
    let lp_mint = pda(&[b"pool_lp_mint", pool.as_ref()], &cpmm_id());
    CpmmKeys {
        pool,
        lp_mint,
        lp_account: ata(&l.authority, &lp_mint),
        vault0: pda(&[b"pool_vault", pool.as_ref(), k.mint0.as_ref()], &cpmm_id()),
        vault1: pda(&[b"pool_vault", pool.as_ref(), k.mint1.as_ref()], &cpmm_id()),
        observation: pda(&[b"observation", pool.as_ref()], &cpmm_id()),
        ..k
    }
}

/// A whole set of CPMM accounts for another pool, such as the canonical
/// address anyone can take (review C-1), is refused by the launchpad's own
/// check of the pool, not only by CPMM.
#[test]
fn a_consistent_set_of_another_cpmm_pools_accounts_is_refused() {
    let mut env = Env::new();
    let q = env.quote_mint;
    let config = env.config(&cpmm_params(0, false));
    let anyone = env.user();
    let (l, _, left) = env.sold_out_cpmm_launch(&config, 0);
    let canonical = canonical_cpmm_pool(&l, &q).0;
    let ix = env.graduate_cpmm_ix(&l, &anyone.pubkey(), &left, &cpmm_keys_at(&l, &q, canonical));
    expect_code(env.send(&[ix], &[&anyone]), WRONG_ADDRESS, "graduating to CPMM's canonical address");
    // The launch's pool, with another pool's LP mint and the authority's
    // account for that mint, which do belong together.
    let other = cpmm_keys_at(&l, &q, canonical);
    let mixed = CpmmKeys { lp_mint: other.lp_mint, lp_account: other.lp_account, ..cpmm_keys(&l, &q, 0) };
    let ix = env.graduate_cpmm_ix(&l, &anyone.pubkey(), &left, &mixed);
    expect_code(env.send(&[ix], &[&anyone]), WRONG_ADDRESS, "graduating with another pool's LP mint");
    let (l, _) = env.traded_cpmm_launch(&config, 4_000_000_000);
    let canonical = canonical_cpmm_pool(&l, &q).0;
    let ix = env.claim_cpmm_fees_ix(&l, &cpmm_keys_at(&l, &q, canonical));
    expect_code(env.send(&[ix], &[&anyone]), WRONG_ADDRESS, "claiming fees from another pool");
}

/// The checks after CPMM's call: a pool vault left short, a curve vault
/// that kept its tokens, and no LP each stop a graduation; and a sweep of
/// CPMM's fees stops when a vault didn't receive them.
#[test]
fn the_books_catch_a_cpmm_that_does_not_do_its_part() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
    let payer = env.user().pubkey();
    let ix = env.graduate_cpmm_ix(&l, &payer, &left, &k);
    let nobody = Address::new_unique();
    unsigned(&mut env, |env| {
        env.set_token(&k.vault0, &k.mint0, &k.authority, 0);
        env.set_token(&k.vault1, &k.mint1, &k.authority, 0);
        env.set_token(&k.lp_account, &k.lp_mint, &l.authority, 1);
        env.svm.add_program(cpmm_id(), &compile_stand_in("stand_in_cpmm.rt", include_str!("../src/stand_in_cpmm.rt"))).unwrap();
        env.svm.add_program(token_program(), &faulty_token(&nobody)).unwrap();
        assert_eq!(outcome(env, &ix, &payer), "ok", "with every balance right");
        for (key, what) in [(k.vault0, "pool vault 0"), (k.vault1, "pool vault 1"), (l.base_vault, "base vault"), (l.quote_vault, "quote vault")] {
            env.svm.add_program(token_program(), &faulty_token(&key)).unwrap();
            assert_eq!(outcome(env, &ix, &payer), "ACCOUNTING", "{what} unmoved");
        }
        env.svm.add_program(token_program(), &faulty_token(&nobody)).unwrap();
        env.set_token(&k.lp_account, &k.lp_mint, &l.authority, 0);
        assert_eq!(outcome(env, &ix, &payer), "ACCOUNTING", "no LP");
    });

    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let (l, k) = env.traded_cpmm_launch(&config, 4_000_000_000);
    let q = env.quote_mint;
    env.set_token(&ata(&l.authority, &l.mint), &l.mint, &l.authority, 1_000);
    env.set_token(&ata(&l.authority, &q), &q, &l.authority, 1_000);
    let mut sweep = env.claim_cpmm_fees_ix(&l, &k);
    sweep.data = words(18, &[1]);
    let payer = env.user().pubkey();
    books_catch(&mut env, &sweep, &payer, &[l.quote_vault, l.base_vault], "ACCOUNTING", "claim_cpmm_fees");
}

/// Lamports someone sent the curve's authority before graduation don't
/// block it: they go back to the caller with CPMM's change.
#[test]
fn lamports_sent_to_the_authority_do_not_block_cpmm_graduation() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    for gift in [1u64, 890_879, 5_000_000] {
        let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
        let payer = env.user();
        env.send(&[transfer(&payer.pubkey(), &l.authority, gift)], &[&payer]).unwrap_or_else(|_| {
            // Below the rent minimum a plain transfer is refused; set it directly.
            vec![]
        });
        if env.svm.get_balance(&l.authority).unwrap_or(0) != gift {
            env.svm.set_account(l.authority, Account { lamports: gift, data: vec![], owner: system_program(), executable: false, rent_epoch: 0 }).unwrap();
        }
        let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
        env.send(&[ix], &[&payer]).unwrap();
        assert_eq!(env.svm.get_balance(&l.authority).unwrap_or(0), 0, "the authority ends empty");
    }
}

impl Env {
    fn claim_cpmm_fees_ix(&self, l: &Launch, k: &CpmmKeys) -> Instruction {
        let share = pda(&[b"creator_fee_share", l.authority.as_ref(), k.amm_config.as_ref()], &cpmm_id());
        ix(launchpad_id(), words(18, &[]), vec![
            AccountMeta::new(l.curve, false),
            AccountMeta::new_readonly(l.config, false),
            AccountMeta::new(l.authority, false),
            AccountMeta::new(l.base_vault, false),
            AccountMeta::new(l.quote_vault, false),
            AccountMeta::new_readonly(l.mint, false),
            AccountMeta::new_readonly(self.quote_mint, false),
            AccountMeta::new_readonly(token_program(), false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(cpmm_id(), false),
            AccountMeta::new_readonly(k.authority, false),
            AccountMeta::new(k.pool, false),
            AccountMeta::new_readonly(k.amm_config, false),
            AccountMeta::new(k.vault0, false),
            AccountMeta::new(k.vault1, false),
            AccountMeta::new(ata(&l.authority, &l.mint), false),
            AccountMeta::new(ata(&l.authority, &self.quote_mint), false),
            AccountMeta::new_readonly(ata_program(), false),
            AccountMeta::new_readonly(share, false),
        ])
    }

    /// A graduated CPMM launch whose pool has traded both ways, and the
    /// authority's associated accounts created (as anyone may).
    fn traded_cpmm_launch(&mut self, config: &Address, amount: u64) -> (Launch, CpmmKeys) {
        let (l, k, left) = self.sold_out_cpmm_launch(config, 0);
        let payer = self.user();
        let ix = self.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
        self.send(&[ix], &[&payer]).unwrap();
        let mut clock = self.svm.get_sysvar::<solana_clock::Clock>();
        clock.unix_timestamp += 10;
        self.svm.set_sysvar(&clock);
        self.cpmm_trade_both_ways(&l, &k, amount);
        let q = self.quote_mint;
        for m in [l.mint, q] {
            let at = ata(&l.authority, &m);
            self.set_token(&at, &m, &l.authority, 0);
        }
        (l, k)
    }

    fn cpmm_trade_both_ways(&mut self, l: &Launch, k: &CpmmKeys, amount: u64) {
        let t = self.user();
        let q = self.quote_mint;
        let tq = self.token_account(&q, &t.pubkey(), amount);
        let tb = self.token_account(&l.mint, &t.pubkey(), 0);
        if q == native_mint() {
            let mut a = self.svm.get_account(&tq).unwrap();
            a.lamports += amount;
            self.svm.set_account(tq, a).unwrap();
        }
        self.send(&[cpmm_swap(k, &t.pubkey(), &tq, &tb, &q, amount)], &[&t]).unwrap();
        let got = self.amount(&tb);
        self.send(&[cpmm_swap(k, &t.pubkey(), &tb, &tq, &l.mint, got)], &[&t]).unwrap();
    }
}

/// CPMM's creator fee, collected by anyone into the curve's vaults, booked
/// as the model books it, and claimed with the usual fee claims.
#[test]
fn cpmm_creator_fees_are_booked_and_claimed() {
    for native in [false, true] {
        let mut env = if native { Env::native() } else { Env::new() };
        let config = env.config(&cpmm_params(0, false));
        let c = Config::new(cpmm_params(0, false)).unwrap();
        let (l, k) = env.traded_cpmm_launch(&config, 4_000_000_000);
        let mut want = env.curve(&l);
        let (base0, quote0) = (env.amount(&l.base_vault), env.amount(&l.quote_vault));
        let anyone = env.user();
        let logs = env.send(&[env.claim_cpmm_fees_ix(&l, &k)], &[&anyone]).unwrap();
        let cu = logs.iter().rev().find(|s| s.contains(&launchpad_id().to_string()) && s.contains("consumed")).cloned().unwrap_or_default();
        println!("claim_cpmm_fees: {cu}");
        let (base, quote) = (env.amount(&l.base_vault) - base0, env.amount(&l.quote_vault) - quote0);
        if cluster() == Cluster::Devnet {
            // Devnet's AmmConfig 0: 0.25% of the 4,000,000,000 quote paid
            // in, and of the tokens sold back.
            assert!(quote.abs_diff(10_000_000) <= 1, "the quote fee: {quote}");
        } else {
            // Mainnet's AmmConfig 0 has a creator fee of 500 per million;
            // its CPMM pays a little under that on the input (1,900,000 of
            // 4,000,000,000 when written). What CPMM pays is its own
            // arithmetic; the launchpad's part is booking it, checked below.
            assert!(quote > 0 && quote <= 2_000_000, "the quote fee: {quote}");
        }
        assert!(base > 0, "the base fee: {base}");
        want.book_cpmm_fees(&c, base, quote).unwrap();
        let got = env.curve(&l);
        assert_eq!((got.creator_fees, got.platform_fees, got.creator_base_fees, got.platform_base_fees), (want.creator_fees, want.platform_fees, want.creator_base_fees, want.platform_base_fees), "booked as the model books it");
        assert_eq!(env.amount(&ata(&l.authority, &l.mint)) + env.amount(&ata(&l.authority, &env.quote_mint.clone())), 0, "nothing left with the authority");
        // Nothing new: CPMM refuses the collect (NoFeeCollect, 6014), and
        // the whole call with it.
        expect_code(env.send(&[env.claim_cpmm_fees_ix(&l, &k)], &[&anyone]), 6014, "a second collect");
        // The creator and the platform claim with the usual instructions.
        let recipient = env.recipient.insecure_clone();
        let q = env.quote_mint;
        let rq = env.token_account(&q, &recipient.pubkey(), 0);
        let rb = env.token_account(&l.mint, &recipient.pubkey(), 0);
        let before = env.amount(&rq);
        env.send(&[env.claim_ix(&l, 7, &recipient.pubkey(), &rq)], &[&recipient]).unwrap();
        assert_eq!(env.amount(&rq) - before, got.platform_fees, "the platform's quote fees");
        env.send(&[env.base_claim_ix(&l, 11, &recipient.pubkey(), &rb)], &[&recipient]).unwrap();
        assert_eq!(env.amount(&rb), got.platform_base_fees, "the platform's base fees");
    }
}

#[test]
fn cpmm_fee_claims_refuse_every_substitution() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let (l, k) = env.traded_cpmm_launch(&config, 4_000_000_000);
    let (l2, k2) = env.traded_cpmm_launch(&config, 4_000_000_000);
    let anyone = env.user();
    let ix = env.claim_cpmm_fees_ix(&l, &k);
    let alt = env.claim_cpmm_fees_ix(&l2, &k2);
    let targeted: Vec<(usize, Address, u32, &str)> = vec![
        (9, pool_id(), WRONG_PROGRAM, "the own pool program as CPMM"),
        (11, k2.pool, WRONG_ADDRESS, "another launch's pool"),
        (13, k2.vault0, WRONG_ADDRESS, "another pool's vault"),
        (15, env.token_account(&l.mint, &l.authority, 0), WRONG_ADDRESS, "a non-associated account of the authority's"),
        (16, ata(&anyone.pubkey(), &env.quote_mint.clone()), WRONG_ADDRESS, "the caller's account"),
        (18, Address::new_unique(), WRONG_ADDRESS, "another fee share"),
    ];
    for (i, sub, want, what) in targeted {
        let mut bad = ix.clone();
        bad.accounts[i].pubkey = sub;
        expect_code(env.send(&[bad], &[&anyone]), want, what);
    }
    matrix(&mut env, &ix, &alt, &[&anyone], &[], "claim_cpmm_fees");
    // Not graduated; an own-pool launch.
    let creator = env.user();
    let l3 = env.launch(&config, &creator, 0);
    let q = env.quote_mint;
    let k3 = cpmm_keys(&l3, &q, 0);
    expect_code(env.send(&[env.claim_cpmm_fees_ix(&l3, &k3)], &[&anyone]), NOT_GRADUATED, "before graduation");
    let own = env.config(&simple_params());
    let l4 = env.launch(&own, &creator, 0);
    let k4 = cpmm_keys(&l4, &q, 0);
    expect_code(env.send(&[env.claim_cpmm_fees_ix(&l4, &k4)], &[&anyone]), WRONG_CONFIG, "an own-pool launch");
}

// ------------------------------------------------- CPMM review (C-1, H-1, M-1, L-1)

/// CPMM's canonical pool for the launch's mints on AmmConfig 0 ("pool",
/// amm_config, mint0, mint1): the address anyone can create a pool at.
fn canonical_cpmm_pool(l: &Launch, quote_mint: &Address) -> (Address, Address, Address, Address, Address, Address, Address) {
    let amm_config = amm_config_address(0);
    let (mint0, mint1) = if l.mint.as_ref() < quote_mint.as_ref() { (l.mint, *quote_mint) } else { (*quote_mint, l.mint) };
    let pool = pda(&[b"pool", amm_config.as_ref(), mint0.as_ref(), mint1.as_ref()], &cpmm_id());
    let lp_mint = pda(&[b"pool_lp_mint", pool.as_ref()], &cpmm_id());
    let vault0 = pda(&[b"pool_vault", pool.as_ref(), mint0.as_ref()], &cpmm_id());
    let vault1 = pda(&[b"pool_vault", pool.as_ref(), mint1.as_ref()], &cpmm_id());
    let observation = pda(&[b"observation", pool.as_ref()], &cpmm_id());
    (pool, mint0, mint1, lp_mint, vault0, vault1, observation)
}

/// A plain wallet's initialize_v2 at CPMM's canonical address for these mints.
fn attacker_initialize(l: &Launch, quote_mint: &Address, creator: &Address, from0: &Address, from1: &Address, amount: u64) -> Instruction {
    let (pool, mint0, mint1, lp_mint, vault0, vault1, observation) = canonical_cpmm_pool(l, quote_mint);
    let mut data = vec![67, 153, 175, 39, 218, 16, 38, 32];
    for v in [amount, amount, 0] {
        data.extend_from_slice(&v.to_le_bytes());
    }
    data.extend_from_slice(&[1, 0]);
    ix(cpmm_id(), data, vec![
        AccountMeta::new(*creator, true),
        AccountMeta::new_readonly(amm_config_address(0), false),
        AccountMeta::new_readonly(pda(&[b"vault_and_lp_mint_auth_seed"], &cpmm_id()), false),
        AccountMeta::new(pool, false),
        AccountMeta::new_readonly(mint0, false),
        AccountMeta::new_readonly(mint1, false),
        AccountMeta::new(lp_mint, false),
        AccountMeta::new(*from0, false),
        AccountMeta::new(*from1, false),
        AccountMeta::new(ata(creator, &lp_mint), false),
        AccountMeta::new(vault0, false),
        AccountMeta::new(vault1, false),
        AccountMeta::new(cpmm_fee_receiver(), false),
        AccountMeta::new(observation, false),
        AccountMeta::new_readonly(token_program(), false),
        AccountMeta::new_readonly(token_program(), false),
        AccountMeta::new_readonly(token_program(), false),
        AccountMeta::new_readonly(ata_program(), false),
        AccountMeta::new_readonly(system_program(), false),
    ])
}

/// Review C-1: someone holding a little of the launch's token creates
/// CPMM's canonical pool for its mints before graduation (0.15 SOL).
/// Graduation must still work.
#[test]
fn a_pool_created_first_at_cpmms_canonical_address_does_not_block_graduation() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let creator = env.user();
    let l = env.launch(&config, &creator, 0);
    let t = env.trader(&l, 1 << 62);
    env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
    // The attacker: a little of each token, then the canonical pool.
    let attacker = env.user();
    let q = env.quote_mint;
    let (_, mint0, _, _, _, _, _) = canonical_cpmm_pool(&l, &q);
    let a_base = env.token_account(&l.mint, &attacker.pubkey(), 0);
    env.send(&[spl_transfer(&t.base, &a_base, &t.kp.pubkey(), 1_000_000)], &[&t.kp]).unwrap();
    let a_quote = env.token_account(&q, &attacker.pubkey(), 1_000_000);
    let (from0, from1) = if mint0 == l.mint { (a_base, a_quote) } else { (a_quote, a_base) };
    env.send(&[attacker_initialize(&l, &q, &attacker.pubkey(), &from0, &from1, 1_000_000)], &[&attacker]).unwrap();
    sell_out(&mut env, &l, &t);
    let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
    let k = cpmm_keys(&l, &q, 0);
    let payer = env.user();
    let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
    env.send(&[ix], &[&payer]).unwrap();
    assert_eq!(env.curve(&l).state, 2, "graduated despite the pool created first");
}

/// Review H-1: with a wrapped-SOL quote, SOL sent to the future quote
/// vault's address before graduation ends up counted in the vault.
/// Graduation must still work, and the pool must hold at least its quote.
#[test]
fn sol_sent_to_cpmms_future_quote_vault_does_not_block_graduation() {
    let mut env = Env::native();
    let config = env.config(&cpmm_params(0, false));
    let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
    let quote_vault = if k.mint0 == native_mint() { k.vault0 } else { k.vault1 };
    let donor = env.user();
    env.send(&[transfer(&donor.pubkey(), &quote_vault, 1_000_000_000)], &[&donor]).unwrap();
    let payer = env.user();
    let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
    env.send(&[ix], &[&payer]).unwrap();
    let c = Config::new(cpmm_params(0, false)).unwrap();
    let pool_quote = c.threshold - c.threshold * 200 / 10_000;
    assert!(env.amount(&quote_vault) >= pool_quote, "the pool holds at least its quote");
}

/// A config can name any of CPMM's AmmConfigs: here index 258, whose two
/// bytes differ, with index 0's settings.
#[test]
fn a_config_can_name_another_amm_config() {
    let mut env = Env::new();
    let mut other = fixtures::account("cpmm_amm_config_0.json");
    other.data[10..12].copy_from_slice(&258u16.to_le_bytes());
    env.svm.set_account(amm_config_address(258), other).unwrap();
    let config = env.config(&cpmm_params(258, false));
    let (l, k, left) = env.sold_out_cpmm_launch(&config, 258);
    let payer = env.user();
    let mut wrong = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
    wrong.accounts[12].pubkey = amm_config_address(0);
    expect_code(env.send(&[wrong], &[&payer]), WRONG_ADDRESS, "AmmConfig 0");
    env.send(&[env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k)], &[&payer]).unwrap();
    assert_eq!(env.curve(&l).state, 2);
}

/// CPMM orders a pool's mints by all their bytes, so the launchpad must
/// too: here the launched mint shares its first byte with the quote mint and
/// sorts before it, then after it.
#[test]
fn mints_that_share_a_first_byte_graduate_to_cpmm() {
    let quote = loop {
        let k = Keypair::new().pubkey();
        if (64..192).contains(&k.as_ref()[1]) {
            break k;
        }
    };
    let mut env = Env::with_quote(quote, 6);
    let config = env.config(&cpmm_params(0, false));
    for before in [true, false] {
        let creator = env.user();
        let (curve, l) = loop {
            let k = Keypair::new();
            let l = Launch::new(k.pubkey(), config, creator.pubkey());
            if l.mint.as_ref()[0] == quote.as_ref()[0] && (l.mint.as_ref() < quote.as_ref()) == before {
                break (k, l);
            }
        };
        let lamports = env.svm.minimum_balance_for_rent_exemption(CURVE_SIZE);
        env.svm.set_account(curve.pubkey(), Account { lamports, data: vec![0; CURVE_SIZE], owner: launchpad_id(), executable: false, rent_epoch: 0 }).unwrap();
        env.send(&[env.launch_ix(&l, 0)], &[&creator, &curve]).unwrap();
        let (l, k, left) = env.sell_out_cpmm_launch(l, 0);
        let payer = env.user();
        env.send(&[env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k)], &[&payer]).unwrap();
        assert_eq!(env.curve(&l).state, 2);
        let mut clock = env.svm.get_sysvar::<solana_clock::Clock>();
        clock.unix_timestamp += 10; // CPMM opens a pool a second after it is made
        env.svm.set_sysvar(&clock);
        env.cpmm_trade_both_ways(&l, &k, 1_000_000);
    }
}

/// Review M-1: if CPMM graduation becomes impossible (Raydium disables
/// pool creation, raises its fee, changes its program), a CPMM launch can
/// still graduate: into pool v3, once it has waited a day sold out, at
/// 0.25%. Not before.
#[test]
fn a_cpmm_launch_falls_back_to_pool_v3_after_a_day_sold_out() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let c = Config::new(cpmm_params(0, false)).unwrap();
    let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
    let mut want = env.curve(&l);
    assert!(want.sold_out_slot > 0 && want.sold_out_slot <= env.slot(), "the sell-out slot is recorded");
    // Raydium disables pool creation on the AmmConfig: graduate_cpmm can't run.
    let mut amm = env.svm.get_account(&k.amm_config).unwrap();
    amm.data[9] = 1;
    env.svm.set_account(k.amm_config, amm).unwrap();
    let payer = env.user();
    expect_code(env.send(&[env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k)], &[&payer]), WRONG_CONFIG, "pool creation disabled");
    env.warp(want.sold_out_slot + 216_000 - 1 - env.slot());
    expect_code(env.send(&[env.graduate_ix(&l, &payer.pubkey(), &left)], &[&payer]), WRONG_CONFIG, "pool v3 before the wait");
    assert_eq!(want.clone().graduate(&c, env.slot()).unwrap_err(), model::Error::WrongConfig);
    env.warp(1);
    let g = want.graduate(&c, env.slot()).unwrap();
    env.send(&[env.graduate_ix(&l, &payer.pubkey(), &left)], &[&payer]).unwrap();
    let pool = read_pool(&env.data(&l.pool().pool));
    assert_eq!((pool.quote, pool.base, pool.fee_bps), (g.pool_quote, g.pool_tokens, 25), "pool v3 with the pool's amounts, at 0.25%");
    let got = env.curve(&l);
    assert_eq!((got.state, got.creator_fees, got.platform_fees), (want.state, want.creator_fees, want.platform_fees), "the books match the model");
    expect_code(env.send(&[env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k)], &[&payer]), ALREADY_GRADUATED, "then not into CPMM");
}

/// Review L-1: tokens sent to the authority's associated accounts are swept
/// in without a CPMM collect (which CPMM refuses when it owes nothing).
#[test]
fn claim_cpmm_fees_can_sweep_without_collecting() {
    let mut env = Env::new();
    let config = env.config(&cpmm_params(0, false));
    let c = Config::new(cpmm_params(0, false)).unwrap();
    let (l, k) = env.traded_cpmm_launch(&config, 4_000_000_000);
    let anyone = env.user();
    env.send(&[env.claim_cpmm_fees_ix(&l, &k)], &[&anyone]).unwrap();
    let q = env.quote_mint;
    let (aq, ab) = (ata(&l.authority, &q), ata(&l.authority, &l.mint));
    env.set_token(&aq, &q, &l.authority, 7_000_000);
    env.set_token(&ab, &l.mint, &l.authority, 3_000_000);
    expect_code(env.send(&[env.claim_cpmm_fees_ix(&l, &k)], &[&anyone]), 6014, "collecting when CPMM owes nothing");
    let mut sweep = env.claim_cpmm_fees_ix(&l, &k);
    sweep.data = words(18, &[1]);
    let mut want = env.curve(&l);
    env.send(&[sweep.clone()], &[&anyone]).unwrap();
    want.book_cpmm_fees(&c, 3_000_000, 7_000_000).unwrap();
    let got = env.curve(&l);
    assert_eq!((got.creator_fees, got.platform_fees, got.creator_base_fees, got.platform_base_fees), (want.creator_fees, want.platform_fees, want.creator_base_fees, want.platform_base_fees), "swept and booked");
    expect_code(env.send(&[sweep.clone()], &[&anyone]), NOTHING_TO_CLAIM, "nothing left to sweep");
    // Fees in one token only.
    for (base, quote) in [(0, 5_000), (6_000, 0)] {
        env.set_token(&aq, &q, &l.authority, quote);
        env.set_token(&ab, &l.mint, &l.authority, base);
        let mut want = env.curve(&l);
        env.send(&[sweep.clone()], &[&anyone]).unwrap();
        want.book_cpmm_fees(&c, base, quote).unwrap();
        let got = env.curve(&l);
        assert_eq!((got.creator_fees, got.platform_fees, got.creator_base_fees, got.platform_base_fees), (want.creator_fees, want.platform_fees, want.creator_base_fees, want.platform_base_fees), "{base} base and {quote} quote");
    }
    let mut bad = sweep;
    bad.data = words(18, &[2]);
    expect_code(env.send(&[bad], &[&anyone]), 7, "an unknown mode");
}

// Each CPMM test again with the mainnet build and mainnet's CPMM program
// and accounts (docs/MAINNET-RUNBOOK.md, "A mainnet ids commit").
#[test]
fn mainnet_cpmm_graduation_matches_the_model() {
    on_mainnet(cpmm_graduation_matches_the_model);
}
#[test]
fn mainnet_cpmm_graduation_can_burn_the_lp() {
    on_mainnet(cpmm_graduation_can_burn_the_lp);
}
#[test]
fn mainnet_cpmm_and_own_pool_paths_do_not_mix() {
    on_mainnet(cpmm_and_own_pool_paths_do_not_mix);
}
#[test]
fn mainnet_cpmm_graduation_refuses_every_substitution() {
    on_mainnet(cpmm_graduation_refuses_every_substitution);
}
#[test]
fn mainnet_lamports_sent_to_the_authority_do_not_block_cpmm_graduation() {
    on_mainnet(lamports_sent_to_the_authority_do_not_block_cpmm_graduation);
}
#[test]
fn mainnet_cpmm_creator_fees_are_booked_and_claimed() {
    on_mainnet(cpmm_creator_fees_are_booked_and_claimed);
}
#[test]
fn mainnet_cpmm_fee_claims_refuse_every_substitution() {
    on_mainnet(cpmm_fee_claims_refuse_every_substitution);
}
#[test]
fn mainnet_a_pool_created_first_at_cpmms_canonical_address_does_not_block_graduation() {
    on_mainnet(a_pool_created_first_at_cpmms_canonical_address_does_not_block_graduation);
}
#[test]
fn mainnet_sol_sent_to_cpmms_future_quote_vault_does_not_block_graduation() {
    on_mainnet(sol_sent_to_cpmms_future_quote_vault_does_not_block_graduation);
}
#[test]
fn mainnet_a_cpmm_launch_falls_back_to_pool_v3_after_a_day_sold_out() {
    on_mainnet(a_cpmm_launch_falls_back_to_pool_v3_after_a_day_sold_out);
}
#[test]
fn mainnet_claim_cpmm_fees_can_sweep_without_collecting() {
    on_mainnet(claim_cpmm_fees_can_sweep_without_collecting);
}
// ------------------------------------------------- limits and odd accounts

impl Env {
    /// Lamports sent to addresses before anything is created there.
    fn prefund(&mut self, keys: &[Address], lamports: u64) {
        for k in keys {
            assert!(self.svm.get_account(k).is_none_or(|a| a.data.is_empty()), "exists");
            self.svm
                .set_account(
                    *k,
                    Account {
                        lamports,
                        data: vec![],
                        owner: system_program(),
                        executable: false,
                        rent_epoch: 0,
                    },
                )
                .unwrap();
        }
    }

    /// A launch on a curve account of any size.
    fn launch_sized(&mut self, config: &Address, creator: &Keypair, size: usize) -> Launch {
        let curve = Keypair::new();
        let lamports = self.svm.minimum_balance_for_rent_exemption(size);
        self.svm
            .set_account(
                curve.pubkey(),
                Account {
                    lamports,
                    data: vec![0; size],
                    owner: launchpad_id(),
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
        let l = Launch::new(curve.pubkey(), *config, creator.pubkey());
        let ix = self.launch_ix(&l, 0);
        self.send(&[ix], &[creator, &curve]).unwrap();
        l
    }
}

/// A random valid config pushed to the limits create_config enforces.
fn config_at_the_limits(rng: &mut Rng, holder: bool) -> Config {
    loop {
        let n = [1, 2, 16][rng.below(3) as usize];
        let mut segments = Vec::new();
        let mut end = 0u64;
        for i in 0..n {
            let len = match rng.below(4) {
                0 => 1,
                1 => rng.wide(1 << 59),
                2 => (1u64 << 59) / n - rng.below(1000),
                _ => rng.wide(1 << 30),
            };
            end += len;
            let room = (1u64 << 60) - len;
            let gap = match rng.below(4) {
                0 => 1,
                1 => room,
                2 => rng.wide(room),
                _ => rng.wide(1 << 40),
            };
            let gap = if i == n - 1 { gap.max(rng.wide(room)) } else { gap };
            let vq = match rng.below(4) {
                0 => 1,
                1 => 1 << 48,
                _ => rng.wide(1 << 48),
            };
            segments.push((end, vq, len + gap));
        }
        let mut p = random_config(rng).p;
        p.segments = segments;
        p.vest_amount = if rng.below(2) == 0 { 0 } else { rng.wide(1 << 60) };
        if p.vest_amount == 0 {
            p.vest_cliff = 0;
            p.vest_duration = 0;
        }
        p.fee_mode = [FeeMode::Fixed, FeeMode::Linear, FeeMode::Exponential][rng.below(3) as usize];
        p.fee_start_bps = [0, 1, 5_000][rng.below(3) as usize];
        p.fee_end_bps = if p.fee_mode == FeeMode::Fixed { p.fee_start_bps } else { 0 };
        p.fee_period = [1, 7, model::MAX_TERM_SLOTS][rng.below(3) as usize];
        p.fee_reduction_bps = [2_000, 5_000, 9_999][rng.below(3) as usize];
        if p.fee_mode == FeeMode::Exponential {
            // The lowest end each of those reaches from any start above.
            p.fee_end_bps = if p.fee_reduction_bps == 2_000 { 4 } else { 1 }.min(p.fee_start_bps);
        }
        p.dyn_max_bps = 2_000;
        p.dyn_factor = 100_000;
        p.dyn_half_life = [1, 9, model::MAX_HALF_LIFE_SLOTS][rng.below(3) as usize];
        if holder {
            p.base_fees = false;
            p.holder_share_bps = 5_000;
        }
        p.total_supply = (1 << 63) - 1;
        if let Ok(c) = Config::new(p) {
            if c.threshold < 1 << 62 {
                return c;
            }
        }
    }
}

/// Launches at those limits match the model and the books at every step,
/// and can always be completed, graduated and paid out.
#[test]
fn launches_at_the_config_limits_match_the_books() {
    let n = cases();
    let mut rng = Rng(0xA0D1_7001);
    let (mut ok, mut no, mut stakes) = (0, 0, 0);
    for case in 0..n {
        let holder = case % 2 == 0;
        let c = config_at_the_limits(&mut rng, holder);
        let mut env = Env::new();
        let config = env.config(&c.p);
        let creator = env.user();
        let l = env.launch(&config, &creator, c.p.metadata_policy);
        let ts: Vec<Trader> = (0..3).map(|_| env.trader(&l, 1 << 62)).collect();
        let mut hs = [model::Holder::default(); 3];
        let mut m = env.curve(&l);
        let (mut share_in, mut share_paid) = (0u128, 0u128);
        for step in 0..45 {
            if rng.below(3) == 0 {
                let w = [1, 2, 3, 40, 151, 5_000][rng.below(6) as usize];
                env.warp(w);
            }
            let now = env.slot();
            let i = rng.below(3) as usize;
            let t = &ts[i];
            let kp = t.kp.insecure_clone();
            let base = env.amount(&t.base);
            if holder && rng.below(2) == 0 {
                let mut want = m;
                let mut wh = hs[i];
                let exists = !env.data(&holder_position(&l, &kp.pubkey())).is_empty();
                let (r, wr): (_, Result<(), model::Error>) = match rng.below(3) {
                    0 if base > 0 => {
                        let a = if rng.below(2) == 0 { base } else { rng.wide(base) };
                        if !exists {
                            wh.snapshot = want.holder_acc;
                        }
                        let wr = want.holder_stake(&c, &mut wh, a, now);
                        let x = env.holder_stake_ix(&l, &kp.pubkey(), &t.base, a);
                        stakes += 1;
                        (env.send(&[x], &[&kp]), wr)
                    }
                    1 if exists => {
                        let tot = wh.staked + wh.inactive;
                        let a = if rng.below(2) == 0 { tot } else { rng.wide(tot.max(1)) };
                        let wr = want.holder_unstake(&mut wh, a, now);
                        let x = env.holder_unstake_ix(&l, &kp.pubkey(), &t.base, a);
                        (env.send(&[x], &[&kp]), wr)
                    }
                    2 if exists => {
                        let wr = want.holder_claim(&mut wh, now);
                        if let Ok(p) = &wr {
                            share_paid += *p as u128;
                        }
                        let x = env.holder_claim_ix(&l, &kp.pubkey(), &t.quote);
                        (env.send(&[x], &[&kp]), wr.map(|_| ()))
                    }
                    _ => continue,
                };
                agree(&wr, &r, &format!("holder case {case} step {step}"));
                if wr.is_ok() {
                    m = want;
                    hs[i] = wh;
                }
            } else {
                let kind = [Kind::BuyExactIn, Kind::BuyExactOut, Kind::SellExactIn, Kind::SellExactOut][rng.below(4) as usize];
                let left = c.sale_amount - m.sold;
                let (a, b) = match kind {
                    Kind::BuyExactIn => (
                        if rng.below(8) == 0 {
                            rng.below(3)
                        } else {
                            rng.wide(c.threshold / 2 + 1)
                        },
                        0,
                    ),
                    Kind::BuyExactOut => (rng.wide(left / 2 + 1), u64::MAX),
                    Kind::SellExactIn => (if rng.below(3) == 0 { base } else { rng.wide(base.max(1)) }, 0),
                    Kind::SellExactOut => (rng.wide(m.reserve.max(2)), base),
                };
                let mut want = m;
                let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| want.trade(&c, kind, a, b, now, false)));
                let x = env.trade_ix(&l, kind, t, a, b, None);
                let qb = env.amount(&t.quote);
                let r = env.send(&[x], &[&kp]);
                match res {
                    Ok(Ok(tr)) => {
                        let sell = matches!(kind, Kind::SellExactIn | Kind::SellExactOut);
                        if (sell && tr.tokens > base) || (!sell && tr.trader_buy_pays() > qb) {
                            assert!(r.is_err());
                            continue;
                        }
                        r.unwrap_or_else(|e| panic!("case {case} step {step} {kind:?} {a} {b} {e}"));
                        share_in += tr.holder as u128;
                        m = want;
                        ok += 1;
                    }
                    Ok(Err(e)) => {
                        assert!(r.is_err(), "case {case} {step} {kind:?} {a} {b} model {e:?}");
                        no += 1;
                    }
                    // An overflow in the model is an abort in the program.
                    Err(_) => assert!(r.is_err()),
                }
            }
            assert_eq!(env.curve(&l), m, "case {case} step {step}");
            assert_eq!(m.reserve, c.q(m.sold));
            assert_eq!(env.amount(&l.quote_vault) as u128, m.quote_owed());
            assert_eq!(
                env.amount(&l.base_vault),
                c.p.total_supply - m.sold + m.creator_base_fees + m.platform_base_fees
            );
            let claimable: u128 = hs.iter().map(|h| m.holder_claimable(h) as u128).sum();
            assert!(claimable <= m.holder_fees as u128, "stakers owed more than held");
            assert_eq!(share_in, share_paid + m.holder_fees as u128);
            if holder {
                assert!(env.amount(&holder_vault(&l)) == hs.iter().map(|h| h.staked + h.inactive).sum::<u64>());
            }
            if m.state == 1 {
                break;
            }
        }
        // It can always be completed and graduated, and everyone paid out.
        if m.state == 0 {
            let whale = env.trader(&l, 1 << 63);
            env.trade(&l, Kind::BuyExactIn, &whale, 1 << 63, 0, None)
                .unwrap_or_else(|e| panic!("case {case}: can't complete {:?}: {e}", c));
        }
        assert_eq!(env.curve(&l).state, 1);
        let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
        let payer = env.user();
        let x = env.graduate_ix(&l, &payer.pubkey(), &left);
        env.send(&[x], &[&payer])
            .unwrap_or_else(|e| panic!("case {case}: graduate {:?} {e}", c));
        env.warp(200);
        for (i, t) in ts.iter().enumerate() {
            let tot = hs[i].staked + hs[i].inactive;
            if tot > 0 {
                let x = env.holder_unstake_ix(&l, &t.kp.pubkey(), &t.base, tot);
                env.send(&[x], &[&t.kp]).unwrap();
            }
            if !env.data(&holder_position(&l, &t.kp.pubkey())).is_empty() {
                let x = env.holder_claim_ix(&l, &t.kp.pubkey(), &t.quote);
                let r = env.send(&[x], &[&t.kp]);
                assert!(r.is_ok() || code(&r) == Some(NOTHING_TO_CLAIM), "{r:?}");
            }
        }
        let f = env.curve(&l);
        if f.creator_fees > 0 {
            let to = env.token_account(&env.quote_mint.clone(), &creator.pubkey(), 0);
            let x = env.claim_ix(&l, 6, &creator.pubkey(), &to);
            env.send(&[x], &[&creator]).unwrap();
        }
        if f.platform_fees > 0 {
            let r = env.recipient.insecure_clone();
            let to = env.token_account(&env.quote_mint.clone(), &r.pubkey(), 0);
            let x = env.claim_ix(&l, 7, &r.pubkey(), &to);
            env.send(&[x], &[&r]).unwrap();
        }
        assert_eq!(env.amount(&l.quote_vault), env.curve(&l).holder_fees, "only holder dust left");
        assert!(env.curve(&l).holder_fees < 400);
    }
    assert!(
        ok > 0 && no > 0 && (n < 2 || stakes > 0),
        "{ok} trades, {no} refused, {stakes} stakes"
    );
}

#[test]
fn lamports_sent_ahead_do_not_block_a_launch_or_stake() {
    for lam in [1u64, 890_880, 5 * SOL] {
        let mut env = Env::new();
        let partner = env.partner.insecure_clone();
        let p = ConfigParams {
            referrer_allowlist: true,
            ..holder_params()
        };
        let cfg = config_address(&partner.pubkey(), 0);
        env.prefund(&[cfg], lam);
        let config = env.config(&p);
        assert_eq!(config, cfg);
        let creator = env.user();
        let curve = env.blank_curve();
        let l = Launch::new(curve.pubkey(), config, creator.pubkey());
        env.prefund(
            &[
                l.mint,
                l.base_vault,
                l.quote_vault,
                metadata_address(&l.mint),
                l.authority,
                holder_vault(&l),
            ],
            lam,
        );
        let x = env.launch_ix(&l, 0);
        env.send(&[x], &[&creator, &curve]).unwrap();
        let t = env.trader(&l, 1 << 50);
        env.prefund(&[holder_position(&l, &t.kp.pubkey())], lam);
        env.trade(&l, Kind::BuyExactIn, &t, 1_000_000_000, 0, None).unwrap();
        let x = env.holder_stake_ix(&l, &t.kp.pubkey(), &t.base, 1_000_000_000_000);
        env.send(&[x], &[&t.kp]).unwrap();
        let o = Address::new_unique();
        env.prefund(&[referrer_entry(&config, &o)], lam);
        env.send(&[allow_ix(&config, &partner.pubkey(), &o)], &[&partner]).unwrap();
    }
}

#[test]
fn lamports_sent_ahead_do_not_block_graduation() {
    for native in [false, true] {
        for lamports in [1u64, 900_000, 2_039_280, 10 * SOL] {
            // CPMM
            let mut env = if native { Env::native() } else { Env::new() };
            for burn in [false, true] {
                let config = env.config(&cpmm_params(0, burn));
                let (l, k, left) = env.sold_out_cpmm_launch(&config, 0);
                env.prefund(
                    &[l.authority, k.pool, k.lp_mint, k.lp_account, k.vault0, k.vault1, k.observation],
                    lamports,
                );
                let payer = env.user();
                let ix = env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k);
                env.send(&[ix], &[&payer]).unwrap();
            }
            // own pool, then enable_lp, then use
            let config = env.config(&simple_params());
            let creator = env.user();
            let l = env.launch(&config, &creator, 0);
            let t = env.trader(&l, 1 << 60);
            sell_out(&mut env, &l, &t);
            let p = l.pool();
            env.prefund(
                &[
                    p.pool,
                    p.authority,
                    p.base_vault,
                    p.quote_vault,
                    p.creator_position,
                    p.platform_position,
                ],
                lamports,
            );
            let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
            let payer = env.user();
            let ix = env.graduate_ix(&l, &payer.pubkey(), &left);
            env.send(&[ix], &[&payer]).unwrap();
            let k = lp_keys(&l);
            env.prefund(&[k.state, k.mint, k.vault, position_address(&p.pool, &t.kp.pubkey())], lamports);
            env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
            let lp = env.token_account(&k.mint, &t.kp.pubkey(), 0);
            let kp = t.kp.insecure_clone();
            let h = Holder { t, lp };
            env.send(&[env.add_lp_ix(&l, &h, 1 << 33, 1 << 45, 0)], &[&kp]).unwrap();
            let n = env.amount(&lp);
            let pos = position_address(&p.pool, &kp.pubkey());
            env.send(&[env.stake_ix(&l, &pos, &h, n)], &[&kp]).unwrap();
            env.send(&[env.swap_ix(&l, &h.t, 0, 1 << 33, 0)], &[&kp]).unwrap();
            env.send(&[env.pool_claim_ix(&l, &pos, &kp.pubkey(), &h.t.quote)], &[&kp]).unwrap();
            env.send(&[env.unstake_ix(&l, &pos, &kp.pubkey(), &lp, n)], &[&kp]).unwrap();
            env.send(&[env.remove_lp_ix(&l, &h, n, 0, 0)], &[&kp]).unwrap();
        }
    }
}

/// `launch` takes any curve account of 384 bytes or more.
#[test]
fn a_ten_megabyte_curve_account_still_graduates() {
    for cpmm in [false, true] {
        let mut env = Env::new();
        let config = env.config(&if cpmm { cpmm_params(0, true) } else { simple_params() });
        let creator = env.user();
        let l = env.launch_sized(&config, &creator, 10 * 1024 * 1024);
        let t = env.trader(&l, 1 << 60);
        sell_out(&mut env, &l, &t);
        let left = env.token_account(&l.mint, &env.leftover.pubkey(), 0);
        let payer = env.user();
        let k = cpmm_keys(&l, &env.quote_mint.clone(), 0);
        let ix = if cpmm {
            env.graduate_cpmm_ix(&l, &payer.pubkey(), &left, &k)
        } else {
            env.graduate_ix(&l, &payer.pubkey(), &left)
        };

        env.send(&[ix], &[&payer]).unwrap();
    }
}

/// Checked without the model: quote * base / shares^2 never falls, the
/// vaults cover what is owed, and everyone but the locked shares can leave.
#[test]
fn pool_share_value_never_falls_and_everyone_can_leave() {
    let mut rng = Rng(0xa0d1_7b01);
    for case in 0..6 {
        let mut env = Env::new();
        let (l, _, creator, t, _) = graduated(&mut env);
        let p = l.pool();
        let payer = env.user();
        env.send(&[env.enable_lp_ix(&l, &payer.pubkey())], &[&payer]).unwrap();
        let hs: Vec<Holder> = (0..2).map(|_| env.holder(&l, &t, 1 << 45)).collect();
        let locked =
            |env: &Env| read_position(&env.data(&p.creator_position)).shares + read_position(&env.data(&p.platform_position)).shares;
        let locked0 = locked(&env);
        let value = |env: &Env| {
            let q = read_pool(&env.data(&p.pool));
            (q.quote, q.base, q.shares)
        };
        let mut last = value(&env);
        let mut oks = 0;
        for _ in 0..150 {
            let h = &hs[rng.below(2) as usize];
            let kp = h.t.kp.insecure_clone();
            let pos = position_address(&p.pool, &kp.pubkey());
            let small = rng.below(3) == 0;
            let (mq, mb) = if small {
                (rng.below(5000) + 1, rng.below(5_000_000) + 1)
            } else {
                (rng.wide(1 << 40) + 1, rng.wide(env.amount(&h.t.base).max(2)) + 1)
            };
            let lp = env.amount(&h.lp);
            let staked = env
                .svm
                .get_account(&pos)
                .filter(|a| a.data.len() == 128)
                .map(|a| read_position(&a.data).shares)
                .unwrap_or(0);
            let frac = |rng: &mut Rng, n: u64| if small { rng.below(20) + 1 } else { rng.below(n.max(1)) + 1 };
            let i = match rng.below(7) {
                0 => env.swap_ix(&l, &h.t, 0, mq, 0),
                1 => env.swap_ix(&l, &h.t, 1, mb, 0),
                2 => env.add_lp_ix(&l, h, mq, mb, 0),
                3 => {
                    let n = frac(&mut rng, lp);
                    env.remove_lp_ix(&l, h, n, 0, 0)
                }
                4 => {
                    let n = frac(&mut rng, lp);
                    env.stake_ix(&l, &pos, h, n)
                }
                5 => {
                    let n = frac(&mut rng, staked);
                    env.unstake_ix(&l, &pos, &kp.pubkey(), &h.lp, n)
                }
                _ => env.pool_claim_ix(&l, &pos, &kp.pubkey(), &h.t.quote),
            };
            oks += env.send(&[i], &[&kp]).is_ok() as u32;
            let now = value(&env);
            let a = mul256(&[now.0 as u128, now.1 as u128, last.2 as u128, last.2 as u128]);
            let b = mul256(&[last.0 as u128, last.1 as u128, now.2 as u128, now.2 as u128]);
            assert!(a >= b, "share value fell: {last:?} -> {now:?}");
            let pl = read_pool(&env.data(&p.pool));
            assert!(env.amount(&p.quote_vault) >= pl.quote + pl.fees_owed && env.amount(&p.base_vault) >= pl.base);
            assert_eq!(locked(&env), locked0);
            last = now;
        }
        for h in &hs {
            let kp = h.t.kp.insecure_clone();
            let pos = position_address(&p.pool, &kp.pubkey());
            if let Some(a) = env.svm.get_account(&pos).filter(|a| a.data.len() == 128) {
                let q = read_position(&a.data);
                if q.shares > 0 {
                    env.send(&[env.unstake_ix(&l, &pos, &kp.pubkey(), &h.lp, q.shares)], &[&kp])
                        .unwrap();
                }
                let _ = env.send(&[env.pool_claim_ix(&l, &pos, &kp.pubkey(), &h.t.quote)], &[&kp]);
            }
            let n = env.amount(&h.lp);
            if n > 0 {
                env.send(&[env.remove_lp_ix(&l, h, n, 0, 0)], &[&kp]).unwrap();
            }
        }
        let to = env.token_account(&env.quote_mint.clone(), &creator.pubkey(), 0);
        let _ = env.send(&[env.pool_claim_ix(&l, &p.creator_position, &creator.pubkey(), &to)], &[&creator]);
        let r = env.recipient.insecure_clone();
        let to = env.token_account(&env.quote_mint.clone(), &r.pubkey(), 0);
        let _ = env.send(&[env.pool_claim_ix(&l, &p.platform_position, &r.pubkey(), &to)], &[&r]);
        let pl = read_pool(&env.data(&p.pool));
        assert_eq!(pl.shares, locked0, "only locked shares left");
        assert!(oks > 50, "case {case}: only {oks} operations went through");
        assert!(pl.fees_owed < 500);
    }
}
