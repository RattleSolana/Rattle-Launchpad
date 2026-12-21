//! The token launchpad in Solana's VM, with the real SPL Token, associated
//! token account and Token Metadata programs and the Rattle Pool: a reference
//! model, invariants over random trading, the fee split, the anti-sniper fee,
//! token metadata, graduation into the pool, pool swaps against a model, and
//! one test per attack the programs must refuse.
//!
//! The Token Metadata program isn't in this repository: fetch it from devnet
//! first with `./fetch-fixtures.sh` (needs the Solana CLI).

use litesvm::LiteSVM;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::str::FromStr;

const SOL: u64 = 1_000_000_000;
const VSOL: u64 = 30 * SOL;
const VTOK: u64 = 1_073_000_000_000_000;
const FOR_SALE: u64 = 793_100_000_000_000;
const PLATFORM_BPS: u64 = 30;
const MAX_CREATOR_BPS: u64 = 200;
const CREATOR_BPS: u64 = 70;
const TX_FEE: u64 = 5000;
const CURVE_SIZE: usize = 328;
const POOL_SIZE: usize = 112;
const NAME: &str = "Rattle Test";
const SYMBOL: &str = "RTEST";
const URI: &str = "https://example.com/rattle-test.json";

// Error codes.
const NOT_OWNED: u32 = 4;
const NOT_SIGNER: u32 = 5;
const WRONG_PROGRAM: u32 = 20;
const WRONG_ADDRESS: u32 = 21;
const WRONG_MINT: u32 = 22;
const SOLD_OUT: u32 = 14;
const BAD_PARAMS: u32 = 18;
const NOT_SOLD_OUT: u32 = 24;
const ALREADY_GRADUATED: u32 = 25;
const NOT_MINT_AUTHORITY: u32 = 24;

fn compile(name: &str) -> Vec<u8> {
    let path = format!("{}/../programs/{name}.rt", env!("CARGO_MANIFEST_DIR"));
    rattle_svm::compile(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// The platform admin compiled into the program, as its byte-string literal.
const DEVNET_ADMIN: &str = "6Edem9xjdFBDThzNe4kR1SbM7DQgSmYQtf3izFxXGSh";

fn byte_literal(a: &Address) -> String {
    a.as_ref().iter().map(|b| format!("\\x{b:02x}")).collect()
}

/// The launchpad, compiled with `admin` as its platform admin.
fn program(admin: &Address) -> Vec<u8> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../programs/launchpad.rt");
    let src = std::fs::read_to_string(path).unwrap();
    let devnet = byte_literal(&Address::from_str(DEVNET_ADMIN).unwrap());
    assert_eq!(src.matches(&devnet).count(), 1, "the platform admin literal");
    rattle_svm::compile(&src.replace(&devnet, &byte_literal(admin))).unwrap()
}

// ------------------------------------------------------------------ model

fn bps_up(a: u64, bps: u64) -> u64 {
    (a as u128 * bps as u128).div_ceil(10_000) as u64
}

fn bps_down(a: u64, bps: u64) -> u64 {
    (a as u128 * bps as u128 / 10_000) as u64
}

fn mul_div(a: u64, b: u64, c: u64) -> u64 {
    (a as u128 * b as u128 / c as u128) as u64
}

/// A launch's parameters.
#[derive(Clone, Copy, Debug)]
struct Params {
    vsol: u64,
    vtok: u64,
    for_sale: u64,
    creator_bps: u64,
    sniper_bps: u64,
    sniper_slots: u64,
}

impl Default for Params {
    fn default() -> Params {
        Params { vsol: VSOL, vtok: VTOK, for_sale: FOR_SALE, creator_bps: CREATOR_BPS, sniper_bps: 0, sniper_slots: 0 }
    }
}

/// The curve's state, as the model has it and as read back from chain.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Curve {
    vsol: u64,
    vtok: u64,
    rsol: u64,
    rtok: u64,
    creator_fees: u64,
    platform_fees: u64,
    sold_out: bool,
    raised: u64,
}

#[derive(Clone, Copy)]
struct Model {
    c: Curve,
    p: Params,
    platform_bps: u64,
    launch_slot: u64,
}

impl Model {
    fn new(p: Params, platform_bps: u64, launch_slot: u64) -> Model {
        let c = Curve { vsol: p.vsol, vtok: p.vtok, rsol: 0, rtok: p.for_sale, creator_fees: 0, platform_fees: 0, sold_out: false, raised: 0 };
        Model { c, p, platform_bps, launch_slot }
    }

    fn sniper_bps(&self, now: u64) -> u64 {
        let w = self.p.sniper_slots;
        if w == 0 || now >= self.launch_slot + w {
            return 0;
        }
        let elapsed = now.saturating_sub(self.launch_slot);
        (self.p.sniper_bps * (w - elapsed)).div_ceil(w)
    }

    fn rate(&self, now: u64) -> u64 {
        self.p.creator_bps + self.platform_bps + self.sniper_bps(now)
    }

    fn split(&mut self, amount: u64, rate: u64) {
        let total = bps_up(amount, rate);
        let creator = bps_down(amount, self.p.creator_bps);
        self.c.creator_fees += creator;
        self.c.platform_fees += total - creator;
    }

    /// (tokens out, SOL paid), or None if the program must refuse.
    fn buy(&mut self, sol_in: u64, now: u64) -> Option<(u64, u64)> {
        let c = self.c;
        if c.sold_out || c.rtok == 0 || sol_in == 0 {
            return None;
        }
        let rate = self.rate(now);
        let mut base = sol_in;
        let mut fee = bps_up(sol_in, rate);
        let mut net = sol_in - fee;
        let mut out = mul_div(c.vtok, net, c.vsol + net);
        if out >= c.rtok {
            out = c.rtok;
            net = mul_div(c.vsol, out, c.vtok - out) + 1;
            base = net;
            fee = bps_up(net, rate);
            if net + fee > sol_in {
                return None;
            }
        }
        if out == 0 {
            return None;
        }
        self.split(base, rate);
        self.c.vsol += net;
        self.c.vtok -= out;
        self.c.rsol += net;
        self.c.rtok -= out;
        if self.c.rtok == 0 {
            self.c.sold_out = true;
            self.c.raised = self.c.rsol;
        }
        Some((out, net + fee))
    }

    fn sell(&mut self, tokens: u64, now: u64) -> Option<u64> {
        let c = self.c;
        if c.sold_out || tokens == 0 {
            return None;
        }
        let gross = mul_div(c.vsol, tokens, c.vtok + tokens);
        if gross > c.rsol {
            return None;
        }
        let rate = self.rate(now);
        let fee = bps_up(gross, rate);
        if fee >= gross {
            return None;
        }
        self.split(gross, rate);
        self.c.vsol -= gross;
        self.c.vtok += tokens;
        self.c.rsol -= gross;
        self.c.rtok += tokens;
        Some(gross - fee)
    }
}

// ------------------------------------------------------------ environment

fn system_program() -> Address {
    Address::from_str("11111111111111111111111111111111").unwrap()
}

fn token_program() -> Address {
    Address::from_str("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").unwrap()
}

fn metadata_program() -> Address {
    Address::from_str("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s").unwrap()
}

fn pool_program() -> Address {
    Address::from_str("CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8").unwrap()
}

/// The pool's vault authority: ("authority", pool) under the pool program.
fn pool_authority(pool: &Address) -> Address {
    Address::find_program_address(&[b"authority", pool.as_ref()], &pool_program()).0
}

/// The mint's metadata account.
fn metadata_address(mint: &Address) -> Address {
    Address::find_program_address(&[b"metadata", metadata_program().as_ref(), mint.as_ref()], &metadata_program()).0
}

fn ata_program() -> Address {
    Address::from_str("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL").unwrap()
}

/// The associated token account of `owner` for `mint`.
fn ata(owner: &Address, mint: &Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), token_program().as_ref(), mint.as_ref()], &ata_program()).0
}

fn transfer(from: &Address, to: &Address, lamports: u64) -> Instruction {
    let mut data = 2u32.to_le_bytes().to_vec();
    data.extend_from_slice(&lamports.to_le_bytes());
    Instruction { program_id: system_program(), accounts: vec![AccountMeta::new(*from, true), AccountMeta::new(*to, false)], data }
}

fn words(tag: u64, rest: &[u64]) -> Vec<u8> {
    let mut d = tag.to_le_bytes().to_vec();
    for w in rest {
        d.extend_from_slice(&w.to_le_bytes());
    }
    d
}

fn config_data(tag: u64, platform_bps: u64, max_creator_bps: u64, recipient: &Address) -> Vec<u8> {
    let mut d = words(tag, &[platform_bps, max_creator_bps]);
    d.extend_from_slice(recipient.as_ref());
    d
}

/// The token's name, symbol and URI.
#[derive(Clone, Debug)]
struct Meta {
    name: Vec<u8>,
    symbol: Vec<u8>,
    uri: Vec<u8>,
}

impl Default for Meta {
    fn default() -> Meta {
        Meta { name: NAME.into(), symbol: SYMBOL.into(), uri: URI.into() }
    }
}

/// Copies up to `n` bytes of `v` into an `n`-byte field.
fn field(v: &[u8], n: usize) -> Vec<u8> {
    let mut f = vec![0u8; n];
    let k = v.len().min(n);
    f[..k].copy_from_slice(&v[..k]);
    f
}

fn launch_data(p: &Params, m: &Meta, mint_lamports: u64) -> Vec<u8> {
    let mut d = 2u64.to_le_bytes().to_vec();
    d.extend_from_slice(&field(&m.name, 32));
    for w in [p.vsol, p.vtok, p.for_sale, p.creator_bps, p.sniper_bps, p.sniper_slots, mint_lamports] {
        d.extend_from_slice(&w.to_le_bytes());
    }
    for w in [m.name.len(), m.symbol.len(), m.uri.len()] {
        d.extend_from_slice(&(w as u64).to_le_bytes());
    }
    d.extend_from_slice(&field(&m.symbol, 16));
    d.extend_from_slice(&field(&m.uri, 200));
    assert_eq!(d.len(), 336);
    d
}

/// The pool's token allotment, fixed at launch: ⌊(V0 − S) · S / V0⌋.
fn pool_tokens(p: &Params) -> u64 {
    mul_div(p.vtok - p.for_sale, p.for_sale, p.vtok)
}

struct Env {
    svm: LiteSVM,
    id: Address,
    admin: Keypair,
    recipient: Keypair,
    config: Address,
}

struct User {
    kp: Keypair,
}

impl Env {
    /// A fresh VM with the program, an admin, a fee recipient and a config.
    fn new() -> Env {
        let mut svm = LiteSVM::new().with_mainnet_features();
        let id = Address::new_unique();
        svm.add_program(pool_program(), &compile("pool")).unwrap();
        let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/mpl_token_metadata.so");
        assert!(std::path::Path::new(fixture).exists(), "missing {fixture}: run tests/fetch-fixtures.sh");
        svm.add_program_from_file(metadata_program(), fixture).unwrap();
        let admin = Keypair::new();
        let recipient = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100 * SOL).unwrap();
        svm.airdrop(&recipient.pubkey(), SOL).unwrap();
        svm.add_program(id, &program(&admin.pubkey())).unwrap();
        let config = Address::find_program_address(&[b"config"], &id).0;
        let mut env = Env { svm, id, admin, recipient, config };
        let ix = env.config_ix(&config, &env.admin.pubkey(), PLATFORM_BPS, MAX_CREATOR_BPS, &env.recipient.pubkey());
        let admin = env.admin.insecure_clone();
        env.send(&[ix], &[&admin]).unwrap();
        env
    }

    /// init_config: create `config` with `admin` as its admin and payer.
    fn config_ix(&self, config: &Address, admin: &Address, platform_bps: u64, max_creator_bps: u64, recipient: &Address) -> Instruction {
        let mut data = config_data(0, platform_bps, max_creator_bps, recipient);
        data.extend_from_slice(&self.svm.minimum_balance_for_rent_exemption(96).to_le_bytes());
        self.ix(data, vec![
            AccountMeta::new(*config, false),
            AccountMeta::new(*admin, true),
            AccountMeta::new_readonly(system_program(), false),
        ])
    }

    /// An account of this program shaped like a config, with no platform
    /// fee and `who` as admin and recipient, but not at the config's address.
    fn forged_config(&mut self, who: &Address) -> Address {
        let key = Address::new_unique();
        let mut data = vec![0u8; 96];
        data[0..8].copy_from_slice(&0x4749_464e_4f43_5452u64.to_le_bytes());
        data[8..40].copy_from_slice(who.as_ref());
        data[40..72].copy_from_slice(who.as_ref());
        data[80..88].copy_from_slice(&500u64.to_le_bytes());
        let lamports = self.svm.minimum_balance_for_rent_exemption(96);
        self.svm.set_account(key, Account { lamports, data, owner: self.id, executable: false, rent_epoch: 0 }).unwrap();
        key
    }

    /// A zeroed, rent-exempt account of `size` bytes owned by the program.
    fn blank(&mut self, key: &Address, size: usize) {
        self.blank_owned(key, size, self.id);
    }

    fn blank_owned(&mut self, key: &Address, size: usize, owner: Address) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(size);
        self.svm.set_account(*key, Account { lamports, data: vec![0; size], owner, executable: false, rent_epoch: 0 }).unwrap();
    }

    fn slot(&self) -> u64 {
        self.svm.get_sysvar::<solana_clock::Clock>().slot
    }

    fn warp(&mut self, slot: u64) {
        self.svm.warp_to_slot(slot);
    }

    fn user(&mut self) -> User {
        let kp = Keypair::new();
        self.svm.airdrop(&kp.pubkey(), 1_000 * SOL).unwrap();
        User { kp }
    }

    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<Vec<String>, String> {
        self.svm.expire_blockhash();
        let tx = Transaction::new(signers, Message::new(ixs, Some(&signers[0].pubkey())), self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map(|m| m.logs).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }

    fn ix(&self, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
        Instruction { program_id: self.id, accounts, data }
    }

    fn mint(&self, curve: &Address) -> Address {
        Address::find_program_address(&[b"mint", curve.as_ref()], &self.id).0
    }

    fn authority(&self, curve: &Address) -> Address {
        Address::find_program_address(&[b"authority", curve.as_ref()], &self.id).0
    }

    fn launch_ix(&self, curve: &Address, config: &Address, creator: &Address, p: &Params) -> Instruction {
        self.launch_ix_meta(curve, config, creator, p, &Meta::default())
    }

    fn launch_ix_meta(&self, curve: &Address, config: &Address, creator: &Address, p: &Params, m: &Meta) -> Instruction {
        let rent = self.svm.minimum_balance_for_rent_exemption(82);
        self.ix(launch_data(p, m, rent), vec![
            AccountMeta::new(*curve, true),
            AccountMeta::new_readonly(*config, false),
            AccountMeta::new(*creator, true),
            AccountMeta::new(self.mint(curve), false),
            AccountMeta::new_readonly(self.authority(curve), false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(token_program(), false),
            AccountMeta::new(metadata_address(&self.mint(curve)), false),
            AccountMeta::new_readonly(metadata_program(), false),
        ])
    }

    fn try_launch(&mut self, creator: &Keypair, p: &Params) -> (Keypair, Result<Vec<String>, String>) {
        let curve = Keypair::new();
        let key = curve.pubkey();
        self.blank(&key, CURVE_SIZE);
        let ix = self.launch_ix(&key, &self.config, &creator.pubkey(), p);
        let r = self.send(&[ix], &[creator, &curve]);
        (curve, r)
    }

    fn launch(&mut self, creator: &Keypair, p: &Params) -> Address {
        let (curve, r) = self.try_launch(creator, p);
        r.unwrap();
        curve.pubkey()
    }

    /// Creates `owner`'s associated token account for the curve's mint, the
    /// way a wallet would, if it doesn't exist yet.
    fn create_ata_ix(&self, payer: &Address, owner: &Address, curve: &Address) -> Instruction {
        let mint = self.mint(curve);
        Instruction {
            program_id: ata_program(),
            accounts: vec![
                AccountMeta::new(*payer, true),
                AccountMeta::new(ata(owner, &mint), false),
                AccountMeta::new_readonly(*owner, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new_readonly(system_program(), false),
                AccountMeta::new_readonly(token_program(), false),
            ],
            data: vec![1],
        }
    }

    fn wallet(&self, user: &Address, curve: &Address) -> Address {
        ata(user, &self.mint(curve))
    }

    fn buy_ix(&self, user: &Address, curve: &Address, sol_in: u64, min_out: u64) -> Instruction {
        self.ix(words(3, &[sol_in, min_out]), vec![
            AccountMeta::new(*curve, false),
            AccountMeta::new(*user, true),
            AccountMeta::new(self.wallet(user, curve), false),
            AccountMeta::new(self.mint(curve), false),
            AccountMeta::new_readonly(self.authority(curve), false),
            AccountMeta::new_readonly(system_program(), false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    fn sell_ix(&self, user: &Address, curve: &Address, tokens: u64, min_out: u64) -> Instruction {
        self.ix(words(4, &[tokens, min_out]), vec![
            AccountMeta::new(*curve, false),
            AccountMeta::new(*user, true),
            AccountMeta::new(self.wallet(user, curve), false),
            AccountMeta::new(self.mint(curve), false),
            AccountMeta::new_readonly(token_program(), false),
        ])
    }

    /// A buy as a wallet sends it: create the token account if needed, then buy.
    fn buy(&mut self, user: &User, curve: &Address, sol_in: u64, min_out: u64) -> Result<Vec<String>, String> {
        let k = user.kp.pubkey();
        let create = self.create_ata_ix(&k, &k, curve);
        let ix = self.buy_ix(&k, curve, sol_in, min_out);
        self.send(&[create, ix], &[&user.kp])
    }

    fn sell(&mut self, user: &User, curve: &Address, tokens: u64, min_out: u64) -> Result<Vec<String>, String> {
        let ix = self.sell_ix(&user.kp.pubkey(), curve, tokens, min_out);
        self.send(&[ix], &[&user.kp])
    }

    fn claim_creator(&mut self, curve: &Address, who: &Keypair) -> Result<Vec<String>, String> {
        let ix = self.ix(words(5, &[]), vec![AccountMeta::new(*curve, false), AccountMeta::new(who.pubkey(), true)]);
        self.send(&[ix], &[who])
    }

    fn claim_platform(&mut self, curve: &Address, config: &Address, who: &Keypair) -> Result<Vec<String>, String> {
        let ix = self.ix(words(6, &[]), vec![
            AccountMeta::new(*curve, false),
            AccountMeta::new_readonly(*config, false),
            AccountMeta::new(who.pubkey(), true),
        ]);
        self.send(&[ix], &[who])
    }

    fn curve(&self, key: &Address) -> (Curve, u64, u64) {
        let a = self.svm.get_account(key).unwrap();
        let w = |i: usize| u64::from_le_bytes(a.data[i..i + 8].try_into().unwrap());
        let c = Curve {
            vsol: w(8),
            vtok: w(16),
            rsol: w(24),
            rtok: w(32),
            creator_fees: w(40),
            platform_fees: w(48),
            sold_out: w(200) != 0,
            raised: w(216),
        };
        (c, w(56), a.lamports)
    }

    fn curve_word(&self, key: &Address, at: usize) -> u64 {
        let a = self.svm.get_account(key).unwrap();
        u64::from_le_bytes(a.data[at..at + 8].try_into().unwrap())
    }

    /// A user's token balance for the curve's mint, read from the SPL token
    /// account itself.
    fn balance(&self, user: &Address, curve: &Address) -> u64 {
        match self.svm.get_account(&self.wallet(user, curve)) {
            Some(a) if a.data.len() >= 72 => u64::from_le_bytes(a.data[64..72].try_into().unwrap()),
            _ => 0,
        }
    }

    /// The mint's total supply.
    fn supply(&self, curve: &Address) -> u64 {
        let a = self.svm.get_account(&self.mint(curve)).unwrap();
        u64::from_le_bytes(a.data[36..44].try_into().unwrap())
    }

    fn lamports(&self, key: &Address) -> u64 {
        self.svm.get_account(key).map(|a| a.lamports).unwrap_or(0)
    }

    /// The pool's vault: the associated token account of its authority.
    fn vault(&self, pool: &Address, curve: &Address) -> Address {
        ata(&pool_authority(pool), &self.mint(curve))
    }

    fn graduate_ix(&self, curve: &Address, pool: &Address) -> Instruction {
        self.ix(words(7, &[]), vec![
            AccountMeta::new(*curve, false),
            AccountMeta::new(*pool, true),
            AccountMeta::new(self.vault(pool, curve), false),
            AccountMeta::new(self.mint(curve), false),
            AccountMeta::new_readonly(self.authority(curve), false),
            AccountMeta::new_readonly(token_program(), false),
            AccountMeta::new_readonly(pool_program(), false),
        ])
    }

    /// A new blank pool account and its vault, as a client makes them.
    fn new_pool(&mut self, payer: &Keypair, curve: &Address) -> Keypair {
        let pool = Keypair::new();
        let key = pool.pubkey();
        self.blank_owned(&key, POOL_SIZE, pool_program());
        let create = self.create_ata_ix(&payer.pubkey(), &pool_authority(&key), curve);
        self.send(&[create], &[payer]).unwrap();
        pool
    }

    /// Graduates `curve` into a fresh pool, paid for by `payer`.
    fn try_graduate(&mut self, payer: &Keypair, curve: &Address) -> (Address, Result<Vec<String>, String>) {
        let pool = self.new_pool(payer, curve);
        let ix = self.graduate_ix(curve, &pool.pubkey());
        let r = self.send(&[ix], &[payer, &pool]);
        (pool.pubkey(), r)
    }

    fn pool(&self, key: &Address) -> Pool {
        let a = self.svm.get_account(key).unwrap();
        let w = |i: usize| u64::from_le_bytes(a.data[i..i + 8].try_into().unwrap());
        Pool { sol: w(72), tokens: w(80), base: w(88) }
    }

    fn pool_buy_ix(&self, user: &Address, pool: &Address, curve: &Address, sol_in: u64, min_out: u64) -> Instruction {
        Instruction {
            program_id: pool_program(),
            accounts: vec![
                AccountMeta::new(*pool, false),
                AccountMeta::new(*user, true),
                AccountMeta::new(self.wallet(user, curve), false),
                AccountMeta::new(self.vault(pool, curve), false),
                AccountMeta::new_readonly(pool_authority(pool), false),
                AccountMeta::new_readonly(system_program(), false),
                AccountMeta::new_readonly(token_program(), false),
            ],
            data: words(1, &[sol_in, min_out]),
        }
    }

    fn pool_sell_ix(&self, user: &Address, pool: &Address, curve: &Address, tokens: u64, min_out: u64) -> Instruction {
        Instruction {
            program_id: pool_program(),
            accounts: vec![
                AccountMeta::new(*pool, false),
                AccountMeta::new(*user, true),
                AccountMeta::new(self.wallet(user, curve), false),
                AccountMeta::new(self.vault(pool, curve), false),
                AccountMeta::new_readonly(token_program(), false),
            ],
            data: words(2, &[tokens, min_out]),
        }
    }

    fn pool_buy(&mut self, user: &User, pool: &Address, curve: &Address, sol_in: u64, min_out: u64) -> Result<Vec<String>, String> {
        let k = user.kp.pubkey();
        let create = self.create_ata_ix(&k, &k, curve);
        let ix = self.pool_buy_ix(&k, pool, curve, sol_in, min_out);
        self.send(&[create, ix], &[&user.kp])
    }

    fn pool_sell(&mut self, user: &User, pool: &Address, curve: &Address, tokens: u64, min_out: u64) -> Result<Vec<String>, String> {
        let ix = self.pool_sell_ix(&user.kp.pubkey(), pool, curve, tokens, min_out);
        self.send(&[ix], &[&user.kp])
    }

    fn token_amount(&self, account: &Address) -> u64 {
        let a = self.svm.get_account(account).unwrap();
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }

    /// Launches with `p` and buys every token for sale; returns the curve.
    fn sold_out(&mut self, creator: &Keypair, p: &Params) -> (Address, User) {
        let curve = self.launch(creator, p);
        let u = self.user();
        self.svm.airdrop(&u.kp.pubkey(), 100_000 * SOL).unwrap();
        self.buy(&u, &curve, 50_000 * SOL, p.for_sale).unwrap();
        assert!(self.curve(&curve).0.sold_out);
        (curve, u)
    }
}

/// A pool's reserves and rent.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Pool {
    sol: u64,
    tokens: u64,
    base: u64,
}

const POOL_FEE_BPS: u64 = 25;

/// The pool's swap: the fee comes off the input, the output rounds down.
fn swap_out(amount_in: u64, reserve_in: u64, reserve_out: u64) -> u64 {
    let net = amount_in - bps_up(amount_in, POOL_FEE_BPS);
    mul_div(reserve_out, net, reserve_in + net)
}

/// The pool's books: lamports = rent + SOL reserve, the vault holds the
/// token reserve, and k never fell below `k0`.
fn assert_pool_books(env: &Env, pool: &Address, curve: &Address, k0: u128) -> u128 {
    let s = env.pool(pool);
    assert_eq!(env.lamports(pool), s.base + s.sol, "pool lamports drifted: {s:?}");
    assert_eq!(env.token_amount(&env.vault(pool, curve)), s.tokens, "vault and token reserve differ");
    let k = s.sol as u128 * s.tokens as u128;
    assert!(k >= k0, "k fell: {k} < {k0}");
    k
}

fn code(r: Result<Vec<String>, String>) -> u32 {
    let e = r.expect_err("the program must refuse this");
    let at = e.find("Custom(").unwrap_or_else(|| panic!("not a program error: {e}"));
    e[at + 7..].split(')').next().unwrap().parse().unwrap()
}

/// The curve's books: its lamports cover rent + real SOL + both fees, and
/// every token in circulation was sold by the curve.
fn assert_books(env: &Env, curve: &Address, p: &Params) {
    let (c, base, lamports) = env.curve(curve);
    assert_eq!(lamports, base + c.rsol + c.creator_fees + c.platform_fees, "curve lamports drifted: {c:?}");
    assert!(c.vsol as u128 * c.vtok as u128 >= p.vsol as u128 * p.vtok as u128, "k fell below its start");
    assert_eq!(c.vtok - c.rtok, p.vtok - p.for_sale, "virtual minus real tokens changed");
    assert_eq!(env.supply(curve), p.for_sale - c.rtok, "the mint's supply is not what was sold");
}

fn funded(env: &mut Env) -> Keypair {
    let k = Keypair::new();
    env.svm.airdrop(&k.pubkey(), 10 * SOL).unwrap();
    k
}

// ------------------------------------------------------------------ tests

#[test]
fn launch_creates_a_mint_the_curve_controls() {
    let mut env = Env::new();
    let c = funded(&mut env);
    env.warp(500);
    let p = Params { sniper_bps: 2000, sniper_slots: 100, ..Params::default() };
    let curve = env.launch(&c, &p);
    let model = Model::new(p, PLATFORM_BPS, 500);
    assert_eq!(env.curve(&curve).0, model.c);
    assert_eq!(env.curve_word(&curve, 160), CREATOR_BPS);
    assert_eq!(env.curve_word(&curve, 168), PLATFORM_BPS);
    assert_eq!(env.curve_word(&curve, 176), 500, "launch slot");
    assert_eq!(env.curve_word(&curve, 184), 2000);
    assert_eq!(env.curve_word(&curve, 192), 100);
    assert_eq!(env.curve_word(&curve, 208), FOR_SALE);

    // The mint: owned by SPL Token, 6 decimals, no supply, the curve's
    // program address as mint authority and no freeze authority.
    let mint = env.svm.get_account(&env.mint(&curve)).unwrap();
    assert_eq!(mint.owner, token_program());
    assert_eq!(mint.data.len(), 82);
    assert_eq!(&mint.data[0..4], &1u32.to_le_bytes(), "a mint authority is set");
    assert_eq!(&mint.data[4..36], env.authority(&curve).as_ref());
    assert_eq!(&mint.data[36..44], &0u64.to_le_bytes());
    assert_eq!(mint.data[44], 6, "decimals");
    assert_eq!(mint.data[45], 1, "initialized");
    assert_eq!(&mint.data[46..50], &0u32.to_le_bytes(), "no freeze authority");
    let rec = env.svm.get_account(&curve).unwrap();
    assert_eq!(&rec.data[240..272], env.mint(&curve).as_ref());
}

#[test]
fn random_trading_matches_the_model_and_keeps_the_books() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    env.warp(1000);
    let p = Params { sniper_bps: 1500, sniper_slots: 120, ..Params::default() };
    let curve = env.launch(&cr, &p);
    let mut model = Model::new(p, PLATFORM_BPS, 1000);
    let users: Vec<User> = (0..3).map(|_| env.user()).collect();
    let mut held = [0u64; 3];
    let mut s: u64 = 99;
    let mut now = 1000;
    let ata_rent = env.svm.minimum_balance_for_rent_exemption(165);
    for step in 0..160 {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        // Time passes, through the anti-sniper window and beyond it.
        now += s % 3;
        env.warp(now);
        let i = (s % 3) as usize;
        let k = users[i].kp.pubkey();
        let k_before = model.c.vsol as u128 * model.c.vtok as u128;
        if s % 5 < 3 || held[i] == 0 {
            let sol_in = 1 + (s >> 8) % (3 * SOL);
            let new_account = env.lamports(&env.wallet(&k, &curve)) == 0;
            let before = env.lamports(&k);
            match model.buy(sol_in, now) {
                Some((out, paid)) => {
                    env.buy(&users[i], &curve, sol_in, out).unwrap_or_else(|e| panic!("step {step}: {e}"));
                    held[i] += out;
                    let rent = if new_account { ata_rent } else { 0 };
                    assert_eq!(before - env.lamports(&k), paid + rent + TX_FEE, "step {step}: buyer paid");
                }
                None => assert!(env.buy(&users[i], &curve, sol_in, 0).is_err(), "step {step}"),
            }
        } else {
            let tokens = 1 + (s >> 8) % held[i];
            let before = env.lamports(&k);
            match model.sell(tokens, now) {
                Some(out) => {
                    env.sell(&users[i], &curve, tokens, out).unwrap_or_else(|e| panic!("step {step}: {e}"));
                    held[i] -= tokens;
                    assert_eq!(env.lamports(&k), before + out - TX_FEE, "step {step}: seller got");
                }
                None => assert!(env.sell(&users[i], &curve, tokens, 0).is_err(), "step {step}"),
            }
        }
        assert!(model.c.vsol as u128 * model.c.vtok as u128 >= k_before, "step {step}: k fell");
        assert_eq!(env.curve(&curve).0, model.c, "step {step}");
        for (u, h) in users.iter().zip(held) {
            assert_eq!(env.balance(&u.kp.pubkey(), &curve), h, "step {step}");
        }
        assert_eq!(held.iter().sum::<u64>(), p.for_sale - model.c.rtok, "step {step}: tokens out of thin air");
        assert_books(&env, &curve, &p);
    }
    assert!(model.c.creator_fees > 0 && model.c.platform_fees > 0);
}

#[test]
fn bought_tokens_are_ordinary_spl_tokens() {
    // A holder can transfer them with SPL Token directly, and the receiver
    // can sell them back to the curve.
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&cr, &p);
    let a = env.user();
    let b = env.user();
    env.buy(&a, &curve, SOL, 0).unwrap();
    let got = env.balance(&a.kp.pubkey(), &curve);
    let bk = b.kp.pubkey();
    let create = env.create_ata_ix(&bk, &bk, &curve);
    env.send(&[create], &[&b.kp]).unwrap();
    let mut data = vec![3u8];
    data.extend_from_slice(&(got / 4).to_le_bytes());
    let t = Instruction {
        program_id: token_program(),
        accounts: vec![
            AccountMeta::new(env.wallet(&a.kp.pubkey(), &curve), false),
            AccountMeta::new(env.wallet(&bk, &curve), false),
            AccountMeta::new_readonly(a.kp.pubkey(), true),
        ],
        data,
    };
    env.send(&[t], &[&a.kp]).unwrap();
    assert_eq!(env.balance(&bk, &curve), got / 4);
    let before = env.lamports(&bk);
    env.sell(&b, &curve, got / 4, 1).unwrap();
    assert!(env.lamports(&bk) > before);
    assert_eq!(env.balance(&bk, &curve), 0);
    assert_books(&env, &curve, &p);
}

#[test]
fn the_fee_splits_between_creator_and_platform() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&cr, &p);
    let u = env.user();
    env.buy(&u, &curve, 10 * SOL, 0).unwrap();
    let (c, _, _) = env.curve(&curve);
    // 10 SOL at 0.7% + 0.3%: 0.07 SOL to the creator, 0.03 SOL to the platform.
    assert_eq!(c.creator_fees, 70_000_000);
    assert_eq!(c.platform_fees, 30_000_000);

    let before = env.lamports(&cr.pubkey());
    env.claim_creator(&curve, &cr).unwrap();
    assert_eq!(env.lamports(&cr.pubkey()), before + 70_000_000 - TX_FEE);
    let rec = env.recipient.insecure_clone();
    let before = env.lamports(&rec.pubkey());
    let config = env.config;
    env.claim_platform(&curve, &config, &rec).unwrap();
    assert_eq!(env.lamports(&rec.pubkey()), before + 30_000_000 - TX_FEE);
    let (c, _, _) = env.curve(&curve);
    assert_eq!((c.creator_fees, c.platform_fees), (0, 0));
    assert_books(&env, &curve, &p);
    assert_eq!(code(env.claim_creator(&curve, &cr)), 12, "nothing left to claim");
}

#[test]
fn the_anti_sniper_fee_decays_to_zero() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    env.warp(10_000);
    let p = Params { sniper_bps: 5000, sniper_slots: 100, ..Params::default() };
    let curve = env.launch(&cr, &p);
    let mut model = Model::new(p, PLATFORM_BPS, 10_000);
    let u = env.user();
    let mut last_platform = 0;
    let mut last_rate = u64::MAX;
    for (now, want_sniper) in [(10_000, 5000), (10_025, 3750), (10_050, 2500), (10_099, 50), (10_100, 0), (10_500, 0)] {
        env.warp(now);
        assert_eq!(model.sniper_bps(now), want_sniper, "model at slot {now}");
        let rate = model.rate(now);
        assert!(rate <= last_rate, "the fee only falls");
        last_rate = rate;
        let (out, _) = model.buy(SOL, now).unwrap();
        env.buy(&u, &curve, SOL, out).unwrap();
        let (c, _, _) = env.curve(&curve);
        assert_eq!(c, model.c, "slot {now}");
        // The creator's cut never includes the anti-sniper fee.
        let platform_cut = c.platform_fees - last_platform;
        assert_eq!(platform_cut, bps_up(SOL, rate) - bps_down(SOL, CREATOR_BPS), "slot {now}");
        last_platform = c.platform_fees;
    }
    assert_eq!(bps_up(SOL, CREATOR_BPS + PLATFORM_BPS + 5000), 510_000_000);
}

#[test]
fn a_round_trip_never_profits() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params { creator_bps: 0, ..Params::default() };
    let curve = env.launch(&cr, &p);
    let u = env.user();
    let k = u.kp.pubkey();
    let create = env.create_ata_ix(&k, &k, &curve);
    env.send(&[create], &[&u.kp]).unwrap();
    for sol_in in [1, 99, 10_000, 10_001, 123_457, SOL, 7 * SOL] {
        let before = env.lamports(&k);
        if env.buy(&u, &curve, sol_in, 0).is_err() {
            continue; // too small to buy a single token
        }
        let held = env.balance(&k, &curve);
        let _ = env.sell(&u, &curve, held, 0);
        assert!(env.lamports(&k) + 2 * TX_FEE <= before, "round trip of {sol_in} lamports profited");
        assert_books(&env, &curve, &p);
    }
}

#[test]
fn selling_out_charges_only_the_cost_and_closes_the_curve() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&cr, &p);
    let mut model = Model::new(p, PLATFORM_BPS, env.slot());
    let u = env.user();
    let k = u.kp.pubkey();
    let create = env.create_ata_ix(&k, &k, &curve);
    env.send(&[create], &[&u.kp]).unwrap();
    let (out, paid) = model.buy(200 * SOL, env.slot()).unwrap();
    assert_eq!(out, FOR_SALE);
    assert!(paid < 200 * SOL);
    let before = env.lamports(&k);
    let logs = env.buy(&u, &curve, 200 * SOL, FOR_SALE).unwrap();
    assert!(logs.iter().any(|l| l.contains("sold out")));
    assert_eq!(before - env.lamports(&k), paid + TX_FEE, "the buyer pays only what the last tokens cost");
    assert_eq!(env.balance(&k, &curve), FOR_SALE);
    let (c, _, _) = env.curve(&curve);
    assert_eq!(c, model.c);
    assert!(c.sold_out);
    assert_eq!(c.raised, c.rsol);
    assert_books(&env, &curve, &p);

    // Sold out, the curve is closed both ways until it graduates.
    let v = env.user();
    assert_eq!(code(env.buy(&v, &curve, SOL, 0)), SOLD_OUT, "no buys once sold out");
    assert_eq!(code(env.sell(&u, &curve, FOR_SALE / 2, 0)), SOLD_OUT, "no sells once sold out");
    assert_eq!(env.curve(&curve).0, model.c);
    assert_books(&env, &curve, &p);
}

#[test]
fn the_admin_alone_updates_the_config_and_launches_keep_their_terms() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let old = env.launch(&cr, &p);
    let config = env.config;
    let new_recipient = Keypair::new();
    env.svm.airdrop(&new_recipient.pubkey(), SOL).unwrap();
    let update = |env: &Env, admin: &Address, platform: u64, max_creator: u64| {
        env.ix(config_data(1, platform, max_creator, &new_recipient.pubkey()), vec![
            AccountMeta::new(config, false),
            AccountMeta::new_readonly(*admin, true),
        ])
    };
    let stranger = funded(&mut env);
    let ix = update(&env, &stranger.pubkey(), 0, 500);
    assert_eq!(code(env.send(&[ix], &[&stranger])), 11, "a stranger updates the config");
    let admin = env.admin.insecure_clone();
    let ix = update(&env, &admin.pubkey(), 501, 100);
    assert_eq!(code(env.send(&[ix], &[&admin])), 18, "platform fee above the cap");
    let ix = update(&env, &admin.pubkey(), 100, 501);
    assert_eq!(code(env.send(&[ix], &[&admin])), 18, "creator cap above the cap");
    let ix = update(&env, &admin.pubkey(), 100, 50);
    env.send(&[ix], &[&admin]).unwrap();

    assert_eq!(env.curve_word(&old, 168), PLATFORM_BPS);
    assert_eq!(code(env.try_launch(&cr, &p).1), 18, "creator fee above the new cap");
    let new = env.launch(&cr, &Params { creator_bps: 50, ..p });
    assert_eq!(env.curve_word(&new, 168), 100);

    let u = env.user();
    env.buy(&u, &old, SOL, 0).unwrap();
    let old_rec = env.recipient.insecure_clone();
    assert_eq!(code(env.claim_platform(&old, &config, &old_rec)), 11);
    env.claim_platform(&old, &config, &new_recipient).unwrap();
}

#[test]
fn bad_launch_parameters_are_refused() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let d = Params::default();
    for (what, p) in [
        ("virtual SOL below 1 SOL", Params { vsol: SOL - 1, ..d }),
        ("virtual SOL above 1000 SOL", Params { vsol: 1000 * SOL + 1, ..d }),
        ("virtual tokens above 1e18", Params { vtok: 1_000_000_000_000_000_001, for_sale: 1, ..d }),
        ("nothing for sale", Params { for_sale: 0, ..d }),
        ("over 90% for sale", Params { for_sale: VTOK / 10 * 9 + 1, ..d }),
        ("creator fee above the cap", Params { creator_bps: MAX_CREATOR_BPS + 1, ..d }),
        ("anti-sniper fee above 50%", Params { sniper_bps: 5001, sniper_slots: 10, ..d }),
        ("anti-sniper window too long", Params { sniper_bps: 100, sniper_slots: 1501, ..d }),
    ] {
        assert_eq!(code(env.try_launch(&cr, &p).1), 18, "{what}");
    }
    // The extremes that are allowed still trade inside 64 bits.
    let p = Params { vsol: 1000 * SOL, vtok: 1_000_000_000_000_000_000, for_sale: 900_000_000_000_000_000, creator_bps: MAX_CREATOR_BPS, sniper_bps: 5000, sniper_slots: 1500 };
    let curve = env.launch(&cr, &p);
    let u = env.user();
    env.svm.airdrop(&u.kp.pubkey(), 50_000 * SOL).unwrap();
    env.buy(&u, &curve, 20_000 * SOL, 0).unwrap();
    assert!(env.curve(&curve).0.sold_out);
    // ... and in the pool it graduates into, selling every token sold.
    let (pool, r) = env.try_graduate(&cr, &curve);
    r.unwrap();
    let held = env.balance(&u.kp.pubkey(), &curve);
    let s = env.pool(&pool);
    let out = swap_out(held, s.tokens, s.sol);
    env.pool_sell(&u, &pool, &curve, held, out).unwrap();
    assert_pool_books(&env, &pool, &curve, s.sol as u128 * s.tokens as u128);
}

#[test]
fn stray_sol_neither_blocks_trading_nor_can_be_claimed() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&cr, &p);
    let u = env.user();
    env.buy(&u, &curve, 2 * SOL, 0).unwrap();
    let t = transfer(&u.kp.pubkey(), &curve, SOL);
    env.send(&[t], &[&u.kp]).unwrap();
    let held = env.balance(&u.kp.pubkey(), &curve);
    env.sell(&u, &curve, held / 2, 0).unwrap();
    env.buy(&u, &curve, SOL, 0).unwrap();
    env.claim_creator(&curve, &cr).unwrap();
    let (c, base, lamports) = env.curve(&curve);
    assert_eq!(lamports, base + c.rsol + c.creator_fees + c.platform_fees + SOL, "the stray SOL stays put");
}

#[test]
fn attacks_are_refused() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let (curve_kp0, r) = env.try_launch(&cr, &p);
    r.unwrap();
    let curve = curve_kp0.pubkey();
    let other_curve = env.launch(&cr, &p);
    let config = env.config;
    let victim = env.user();
    let attacker = env.user();
    let (vk, ak) = (victim.kp.pubkey(), attacker.kp.pubkey());
    env.buy(&victim, &curve, 5 * SOL, 0).unwrap();
    env.buy(&attacker, &other_curve, SOL, 0).unwrap();
    let create = env.create_ata_ix(&ak, &ak, &curve);
    env.send(&[create], &[&attacker.kp]).unwrap();
    let victim_tokens = env.balance(&vk, &curve);
    let snapshot = env.curve(&curve);
    let other_snapshot = env.curve(&other_curve);

    // Sell the victim's tokens, signing as the attacker: SPL Token refuses
    // the burn, since the attacker doesn't own the account.
    let mut ix = env.sell_ix(&ak, &curve, victim_tokens, 0);
    ix.accounts[2].pubkey = env.wallet(&vk, &curve);
    assert!(env.send(&[ix], &[&attacker.kp]).is_err(), "sell from someone else's token account");

    // Name the victim as seller without the victim's signature.
    let mut ix = env.sell_ix(&vk, &curve, victim_tokens, 0);
    ix.accounts[1].is_signer = false;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), NOT_SIGNER, "sell without the owner's signature");

    // Tokens of another launch sold into this curve.
    let mut ix = env.sell_ix(&ak, &curve, 1, 0);
    ix.accounts[2].pubkey = env.wallet(&ak, &other_curve);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_MINT, "token account of another mint");
    let mut ix = env.sell_ix(&ak, &curve, 1, 0);
    ix.accounts[3].pubkey = env.mint(&other_curve);
    ix.accounts[2].pubkey = env.wallet(&ak, &other_curve);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_MINT, "another launch's mint");

    // A buy that mints another launch's tokens, or sends them to a token
    // account of the wrong mint.
    let mut ix = env.buy_ix(&ak, &curve, SOL, 0);
    ix.accounts[3].pubkey = env.mint(&other_curve);
    ix.accounts[4].pubkey = env.authority(&other_curve);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_MINT, "buy minting another launch's tokens");
    let mut ix = env.buy_ix(&ak, &curve, SOL, 0);
    ix.accounts[2].pubkey = env.wallet(&ak, &other_curve);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_MINT, "buy into a token account of another mint");

    // A fake token account: the right layout, mint and a huge balance, but
    // not owned by SPL Token.
    let fake_wallet = Address::new_unique();
    let mut data = vec![0u8; 165];
    data[..32].copy_from_slice(env.mint(&curve).as_ref());
    data[32..64].copy_from_slice(ak.as_ref());
    data[64..72].copy_from_slice(&u64::MAX.to_le_bytes());
    data[108] = 1;
    env.svm.set_account(fake_wallet, Account { lamports: SOL, data, owner: ak, executable: false, rent_epoch: 0 }).unwrap();
    let mut ix = env.sell_ix(&ak, &curve, FOR_SALE, 0);
    ix.accounts[2].pubkey = fake_wallet;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), NOT_OWNED, "fake token account");

    // A fake token program, in a buy and in a sell.
    let fake_token = Address::new_unique();
    let mut ix = env.buy_ix(&ak, &curve, SOL, 0);
    ix.accounts[6].pubkey = fake_token;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_PROGRAM, "fake token program in a buy");
    let mut ix = env.sell_ix(&vk, &curve, 1, 0);
    ix.accounts[4].pubkey = fake_token;
    assert_eq!(code(env.send(&[ix], &[&victim.kp])), WRONG_PROGRAM, "fake token program in a sell");
    // ... and a fake system program, which would take no SOL.
    let mut ix = env.buy_ix(&ak, &curve, SOL, 0);
    ix.accounts[5].pubkey = fake_token;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_PROGRAM, "fake system program in a buy");

    // A mint authority that isn't the curve's program address.
    let stand_in = Keypair::new();
    let mut ix = env.buy_ix(&ak, &curve, SOL, 0);
    ix.accounts[4] = AccountMeta::new_readonly(stand_in.pubkey(), true);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &stand_in])), WRONG_ADDRESS, "mint authority not the program address");

    // A buy that doesn't sign, so the system program can't take its SOL.
    let mut ix = env.buy_ix(&vk, &curve, SOL, 0);
    ix.accounts[1].is_signer = false;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), NOT_SIGNER, "buy without the payer's signature");

    // A buyer without the SOL: the system program refuses the transfer.
    let poor = Keypair::new();
    env.svm.airdrop(&poor.pubkey(), SOL / 10).unwrap();
    let pk = poor.pubkey();
    let create = env.create_ata_ix(&pk, &pk, &curve);
    let ix = env.buy_ix(&pk, &curve, SOL, 0);
    assert!(env.send(&[create, ix], &[&poor]).is_err(), "buy without the SOL");

    // A fake curve with the same layout and generous numbers, owned by someone else.
    let fake = Address::new_unique();
    let mut data = vec![0u8; CURVE_SIZE];
    data[..8].copy_from_slice(&0x3356_5255_4345_5452u64.to_le_bytes());
    data[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
    data[16..24].copy_from_slice(&1u64.to_le_bytes());
    data[240..272].copy_from_slice(env.mint(&curve).as_ref());
    env.svm.set_account(fake, Account { lamports: 100 * SOL, data, owner: system_program(), executable: false, rent_epoch: 0 }).unwrap();
    let mut ix = env.sell_ix(&vk, &curve, 1, 0);
    ix.accounts[0].pubkey = fake;
    assert_eq!(code(env.send(&[ix], &[&victim.kp])), NOT_OWNED, "curve not owned by the program");

    // Type confusion: a curve passed as a config, a config passed as a curve.
    assert_eq!(code(env.claim_platform(&curve, &other_curve, &attacker.kp)), 9, "curve posing as a config");
    assert_eq!(code(env.claim_creator(&config, &cr)), 17, "config posing as a curve (too small)");

    // The same account twice.
    let mut ix = env.sell_ix(&vk, &curve, 1, 0);
    ix.accounts[3].pubkey = curve;
    assert_eq!(code(env.send(&[ix], &[&victim.kp])), 3, "duplicate accounts");

    // Initialize twice: re-launch a live curve, or re-create the config.
    let ix = env.launch_ix(&curve, &config, &cr.pubkey(), &p);
    assert_eq!(code(env.send(&[ix], &[&cr, &curve_kp0])), 8, "re-launch a live curve");
    let admin = env.admin.insecure_clone();
    let ix = env.config_ix(&config, &admin.pubkey(), 0, 500, &ak);
    assert_eq!(code(env.send(&[ix], &[&admin])), 8, "re-create the config");

    // Launch into someone else's blank account without its signature.
    let blank = Address::new_unique();
    env.blank(&blank, CURVE_SIZE);
    let mut ix = env.launch_ix(&blank, &config, &ak, &p);
    ix.accounts[0].is_signer = false;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), NOT_SIGNER, "launch on an unsigned account");

    // A launch whose mint or mint authority isn't the curve's program address:
    // a mint the attacker controls would let them print tokens.
    let curve_kp = Keypair::new();
    let ck = curve_kp.pubkey();
    env.blank(&ck, CURVE_SIZE);
    let attacker_mint = Keypair::new();
    let mut ix = env.launch_ix(&ck, &config, &ak, &p);
    ix.accounts[3] = AccountMeta::new(attacker_mint.pubkey(), true);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &curve_kp, &attacker_mint])), WRONG_ADDRESS, "launch with the attacker's own mint");
    let mut ix = env.launch_ix(&ck, &config, &ak, &p);
    ix.accounts[4] = AccountMeta::new_readonly(stand_in.pubkey(), true);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &curve_kp, &stand_in])), WRONG_ADDRESS, "launch with the attacker as mint authority");
    let mut ix = env.launch_ix(&ck, &config, &ak, &p);
    ix.accounts[6].pubkey = fake_token;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &curve_kp])), WRONG_PROGRAM, "launch with a fake token program");

    // A fake config: the attacker's own, with a zero platform fee.
    let fake_config = Keypair::new();
    let key = fake_config.pubkey();
    env.blank_owned(&key, 96, system_program());
    let ix = env.launch_ix(&ck, &key, &ak, &p);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &curve_kp])), NOT_OWNED, "launch against a fake config");

    // Another config of this program (like those made before the config
    // was pinned) can't claim this curve's fees.
    let ok = env.forged_config(&ak);
    assert_eq!(code(env.claim_platform(&curve, &ok, &attacker.kp)), 19, "claim platform fees through another config");

    // A fake fee recipient, and each side claiming the other's fees.
    assert_eq!(code(env.claim_platform(&curve, &config, &attacker.kp)), 11, "fake fee recipient");
    assert_eq!(code(env.claim_platform(&curve, &config, &cr)), 11, "creator claims the platform's fees");
    let rec = env.recipient.insecure_clone();
    assert_eq!(code(env.claim_creator(&curve, &rec)), 11, "platform claims the creator's fees");
    assert_eq!(code(env.claim_creator(&curve, &attacker.kp)), 11, "stranger claims the creator's fees");

    // Buy nothing; sell what isn't held.
    let ix = env.buy_ix(&ak, &curve, 0, 0);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 12, "buy with no SOL");
    assert_eq!(code(env.sell(&attacker, &curve, 1, 0)), 15, "sell tokens not held");
    assert_eq!(code(env.sell(&victim, &curve, u64::MAX, 0)), 15, "sell u64::MAX");

    // Slippage limits hold.
    assert_eq!(code(env.buy(&attacker, &curve, SOL, u64::MAX)), 13, "buy slippage");
    assert_eq!(code(env.sell(&victim, &curve, victim_tokens, u64::MAX)), 13, "sell slippage");

    // Wrong instruction data.
    let mut ix = env.buy_ix(&ak, &curve, SOL, 0);
    ix.data.extend_from_slice(&[0; 8]);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 7, "bad data length");
    let ix = env.ix(words(9, &[]), vec![AccountMeta::new(curve, false)]);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 1, "unknown instruction");

    // After all of it, nothing moved.
    assert_eq!(env.curve(&curve), snapshot, "an attack changed the curve");
    assert_eq!(env.curve(&other_curve), other_snapshot, "an attack changed the other curve");
    assert_eq!(env.balance(&vk, &curve), victim_tokens);
    assert_eq!(env.balance(&ak, &curve), 0);
    assert_books(&env, &curve, &p);
}

// ----------------------------------------------------- metadata and pool

/// A Token Metadata account's fields: (update authority, mint, name, symbol,
/// uri, seller fee bps, is_mutable). Names and symbols come back padded with
/// zero bytes, which this trims.
fn read_metadata(data: &[u8]) -> (Address, Address, String, String, String, u16, bool) {
    assert_eq!(data[0], 4, "key: MetadataV1");
    let ua = Address::try_from(&data[1..33]).unwrap();
    let mint = Address::try_from(&data[33..65]).unwrap();
    let mut at = 65;
    let mut string = || {
        let n = u32::from_le_bytes(data[at..at + 4].try_into().unwrap()) as usize;
        let v = String::from_utf8(data[at + 4..at + 4 + n].to_vec()).unwrap().trim_end_matches('\0').to_string();
        at += 4 + n;
        v
    };
    let (name, symbol, uri) = (string(), string(), string());
    let fee = u16::from_le_bytes(data[at..at + 2].try_into().unwrap());
    assert_eq!(data[at + 2], 0, "no creators");
    let primary_sale = data[at + 3];
    assert_eq!(primary_sale, 0);
    (ua, mint, name, symbol, uri, fee, data[at + 4] != 0)
}

#[test]
fn launch_creates_immutable_metadata() {
    let mut env = Env::new();
    let c = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&c, &p);
    let mint = env.mint(&curve);
    let acc = env.svm.get_account(&metadata_address(&mint)).expect("metadata account");
    assert_eq!(acc.owner, metadata_program());
    let (ua, m, name, symbol, uri, fee, mutable) = read_metadata(&acc.data);
    assert_eq!(ua, env.authority(&curve), "update authority: the curve's program address");
    assert_eq!(m, mint);
    assert_eq!((name.as_str(), symbol.as_str(), uri.as_str()), (NAME, SYMBOL, URI));
    assert_eq!(fee, 0);
    assert!(!mutable, "nobody can change the metadata");
    assert_eq!(env.curve_word(&curve, 280), pool_tokens(&p), "pool allotment fixed at launch");
    assert_eq!(env.curve_word(&curve, 320), 0, "not graduated");

    // The longest name, symbol and URI the metadata program takes, and an
    // empty URI.
    let longest = Meta { name: vec![b'n'; 32], symbol: vec![b's'; 10], uri: vec![b'u'; 200] };
    let empty_uri = Meta { uri: vec![], ..Meta::default() };
    for m in [longest, empty_uri] {
        let curve_kp = Keypair::new();
        let ck = curve_kp.pubkey();
        env.blank(&ck, CURVE_SIZE);
        let ix = env.launch_ix_meta(&ck, &env.config, &c.pubkey(), &p, &m);
        env.send(&[ix], &[&c, &curve_kp]).unwrap();
        let acc = env.svm.get_account(&metadata_address(&env.mint(&ck))).unwrap();
        let (_, _, name, symbol, uri, _, _) = read_metadata(&acc.data);
        assert_eq!((name.into_bytes(), symbol.into_bytes(), uri.into_bytes()), (m.name, m.symbol, m.uri));
    }
}

#[test]
fn metadata_bounds_and_attacks_are_refused() {
    let mut env = Env::new();
    let c = funded(&mut env);
    let p = Params::default();
    let config = env.config;
    let fresh = |env: &mut Env| {
        let kp = Keypair::new();
        env.blank(&kp.pubkey(), CURVE_SIZE);
        kp
    };
    for (what, m) in [
        ("empty name", Meta { name: vec![], ..Meta::default() }),
        ("name over 32 bytes", Meta { name: vec![b'n'; 33], ..Meta::default() }),
        ("empty symbol", Meta { symbol: vec![], ..Meta::default() }),
        ("symbol over 10 bytes", Meta { symbol: vec![b's'; 11], ..Meta::default() }),
        ("URI over 200 bytes", Meta { uri: vec![b'u'; 201], ..Meta::default() }),
    ] {
        let kp = fresh(&mut env);
        let mut ix = env.launch_ix_meta(&kp.pubkey(), &config, &c.pubkey(), &p, &Meta::default());
        // Lengths past the fields can't be encoded by launch_data; write them by hand.
        let d = &mut ix.data;
        let name = field(&m.name, 32);
        d[8..40].copy_from_slice(&name);
        d[96..104].copy_from_slice(&(m.name.len() as u64).to_le_bytes());
        d[104..112].copy_from_slice(&(m.symbol.len() as u64).to_le_bytes());
        d[112..120].copy_from_slice(&(m.uri.len() as u64).to_le_bytes());
        assert_eq!(code(env.send(&[ix], &[&c, &kp])), BAD_PARAMS, "{what}");
    }
    // A length that would read past the instruction data.
    let kp = fresh(&mut env);
    let mut ix = env.launch_ix(&kp.pubkey(), &config, &c.pubkey(), &p);
    ix.data[112..120].copy_from_slice(&u64::MAX.to_le_bytes());
    assert_eq!(code(env.send(&[ix], &[&c, &kp])), BAD_PARAMS, "huge URI length");

    // A fake metadata program, which would write whatever it liked.
    let kp = fresh(&mut env);
    let mut ix = env.launch_ix(&kp.pubkey(), &config, &c.pubkey(), &p);
    ix.accounts[8].pubkey = env.id;
    assert_eq!(code(env.send(&[ix], &[&c, &kp])), WRONG_PROGRAM, "fake metadata program");

    // A metadata account that isn't the mint's: another launch's, or any other.
    let other = env.launch(&c, &p);
    let kp = fresh(&mut env);
    let mut ix = env.launch_ix(&kp.pubkey(), &config, &c.pubkey(), &p);
    ix.accounts[7].pubkey = metadata_address(&env.mint(&other));
    assert_eq!(code(env.send(&[ix], &[&c, &kp])), WRONG_ADDRESS, "another mint's metadata address");
    let kp = fresh(&mut env);
    let mut ix = env.launch_ix(&kp.pubkey(), &config, &c.pubkey(), &p);
    ix.accounts[7].pubkey = Address::new_unique();
    assert_eq!(code(env.send(&[ix], &[&c, &kp])), WRONG_ADDRESS, "a made-up metadata address");
    // ... and it must be writable.
    let kp = fresh(&mut env);
    let mut ix = env.launch_ix(&kp.pubkey(), &config, &c.pubkey(), &p);
    ix.accounts[7].is_writable = false;
    assert_eq!(code(env.send(&[ix], &[&c, &kp])), 6, "read-only metadata account");
}

#[test]
fn graduation_moves_exact_amounts_into_a_locked_pool() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let (curve, _) = env.sold_out(&cr, &p);
    let (c0, base, lamports0) = env.curve(&curve);
    let raised = c0.rsol;
    assert_eq!(raised, c0.raised);
    let (vsol_end, vtok_end) = (c0.vsol, c0.vtok);

    let caller = funded(&mut env);
    let (pool, r) = env.try_graduate(&caller, &curve);
    let logs = r.unwrap();
    assert!(logs.iter().any(|l| l.contains("graduated")));

    // The curve: its SOL reserve gone to the pool, its fees still there.
    let (c, base1, lamports) = env.curve(&curve);
    assert_eq!(base1, base);
    assert_eq!(c.rsol, 0);
    assert_eq!((c.creator_fees, c.platform_fees), (c0.creator_fees, c0.platform_fees));
    assert_eq!(lamports, lamports0 - raised);
    assert_eq!(lamports, base + c.creator_fees + c.platform_fees);
    assert_eq!(env.curve_word(&curve, 320), 1, "graduated");
    let rec = env.svm.get_account(&curve).unwrap();
    assert_eq!(&rec.data[288..320], pool.as_ref(), "the curve records its pool");

    // The pool: exactly the SOL raised and the allotment fixed at launch.
    let s = env.pool(&pool);
    assert_eq!(s.sol, raised);
    assert_eq!(s.tokens, pool_tokens(&p));
    assert_eq!(env.token_amount(&env.vault(&pool, &curve)), pool_tokens(&p));
    assert_eq!(env.lamports(&pool), env.svm.minimum_balance_for_rent_exemption(POOL_SIZE) + raised);
    let pa = env.svm.get_account(&pool).unwrap();
    assert_eq!(&pa.data[8..40], env.mint(&curve).as_ref());
    assert_eq!(&pa.data[40..72], env.vault(&pool, &curve).as_ref());

    // The supply is fixed: for sale + pool tokens, and no mint authority.
    let mint = env.svm.get_account(&env.mint(&curve)).unwrap();
    assert_eq!(&mint.data[0..4], &0u32.to_le_bytes(), "mint authority removed");
    assert_eq!(env.supply(&curve), p.for_sale + pool_tokens(&p));

    // Price continuity: the pool opens at the curve's closing price, to
    // within rounding (here, better than one part in a million).
    let curve_price = vsol_end as f64 / vtok_end as f64;
    let pool_price = s.sol as f64 / s.tokens as f64;
    assert!(((pool_price - curve_price) / curve_price).abs() < 1e-6, "pool {pool_price} vs curve {curve_price}");

    // Fees are still claimable after graduation.
    env.claim_creator(&curve, &cr).unwrap();
    let rec = env.recipient.insecure_clone();
    let config = env.config;
    env.claim_platform(&curve, &config, &rec).unwrap();
    let (c, base2, lamports) = env.curve(&curve);
    assert_eq!((c.creator_fees, c.platform_fees, lamports), (0, 0, base2));
}

#[test]
fn nobody_graduates_early_or_twice() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let caller = funded(&mut env);

    // Not sold out: before any buy, and with one token left.
    let curve = env.launch(&cr, &p);
    assert_eq!(code(env.try_graduate(&caller, &curve).1), NOT_SOLD_OUT, "graduate before any buy");
    let u = env.user();
    let model = Model::new(p, PLATFORM_BPS, env.slot());
    let mut m = model;
    // Buy all but a few tokens: find the SOL that leaves some unsold.
    let mut lo = SOL;
    let mut hi = 200 * SOL;
    while hi - lo > 1 {
        let mid = (lo + hi) / 2;
        let mut t = m;
        match t.buy(mid, env.slot()) {
            Some((out, _)) if out < p.for_sale => lo = mid,
            _ => hi = mid,
        }
    }
    let (out, _) = m.buy(lo, env.slot()).unwrap();
    assert!(out < p.for_sale);
    env.buy(&u, &curve, lo, 0).unwrap();
    assert!(!env.curve(&curve).0.sold_out);
    assert_eq!(code(env.try_graduate(&caller, &curve).1), NOT_SOLD_OUT, "graduate with tokens left");

    // Sold out: graduate once, then never again, into any pool.
    env.buy(&u, &curve, 10 * SOL, 0).unwrap();
    let (pool, r) = env.try_graduate(&caller, &curve);
    r.unwrap();
    let s = env.pool(&pool);
    assert_eq!(code(env.try_graduate(&caller, &curve).1), ALREADY_GRADUATED, "graduate twice");
    let mut ix = env.graduate_ix(&curve, &pool);
    ix.accounts[1].is_signer = false;
    assert_eq!(code(env.send(&[ix], &[&caller])), ALREADY_GRADUATED, "graduate twice into the same pool");
    assert_eq!(env.pool(&pool), s);
    assert_eq!(env.supply(&curve), p.for_sale + pool_tokens(&p));
}

#[test]
fn graduation_attacks_are_refused() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let (curve, _) = env.sold_out(&cr, &p);
    let other = env.launch(&cr, &p);
    let attacker = funded(&mut env);
    let ak = attacker.pubkey();
    let snapshot = env.curve(&curve);

    // A fake pool program, which would keep the SOL.
    let pool = env.new_pool(&attacker, &curve);
    let mut ix = env.graduate_ix(&curve, &pool.pubkey());
    ix.accounts[6].pubkey = env.id;
    assert_eq!(code(env.send(&[ix], &[&attacker, &pool])), WRONG_PROGRAM, "fake pool program");

    // A vault the attacker owns: the pool program refuses it.
    let create = env.create_ata_ix(&ak, &ak, &curve);
    env.send(&[create], &[&attacker]).unwrap();
    let mut ix = env.graduate_ix(&curve, &pool.pubkey());
    ix.accounts[2].pubkey = env.wallet(&ak, &curve);
    assert_eq!(code(env.send(&[ix], &[&attacker, &pool])), WRONG_ADDRESS, "vault owned by the attacker");

    // A vault of another mint.
    let create = env.create_ata_ix(&ak, &pool_authority(&pool.pubkey()), &other);
    env.send(&[create], &[&attacker]).unwrap();
    let mut ix = env.graduate_ix(&curve, &pool.pubkey());
    ix.accounts[2].pubkey = env.vault(&pool.pubkey(), &other);
    assert_eq!(code(env.send(&[ix], &[&attacker, &pool])), WRONG_MINT, "vault of another mint");

    // A pool account not owned by the pool program, or not signed for.
    let fake = Keypair::new();
    env.blank_owned(&fake.pubkey(), POOL_SIZE, ak);
    let create = env.create_ata_ix(&ak, &pool_authority(&fake.pubkey()), &curve);
    env.send(&[create], &[&attacker]).unwrap();
    let ix = env.graduate_ix(&curve, &fake.pubkey());
    assert_eq!(code(env.send(&[ix], &[&attacker, &fake])), NOT_OWNED, "pool owned by someone else");
    let mut ix = env.graduate_ix(&curve, &pool.pubkey());
    ix.accounts[1].is_signer = false;
    assert!(env.send(&[ix], &[&attacker]).is_err(), "pool account not signed for");

    // Another launch's mint or mint authority.
    let mut ix = env.graduate_ix(&curve, &pool.pubkey());
    ix.accounts[3].pubkey = env.mint(&other);
    assert_eq!(code(env.send(&[ix], &[&attacker, &pool])), WRONG_MINT, "another launch's mint");
    let mut ix = env.graduate_ix(&curve, &pool.pubkey());
    ix.accounts[4].pubkey = env.authority(&other);
    assert_eq!(code(env.send(&[ix], &[&attacker, &pool])), WRONG_ADDRESS, "another launch's mint authority");

    // Opening a pool for a launch's mint directly, without its mint authority,
    // before graduation: refused, so nobody can set the opening price.
    let squat = env.new_pool(&attacker, &other);
    let create = Instruction {
        program_id: pool_program(),
        accounts: vec![
            AccountMeta::new(squat.pubkey(), true),
            AccountMeta::new_readonly(env.vault(&squat.pubkey(), &other), false),
            AccountMeta::new_readonly(env.mint(&other), false),
            AccountMeta::new_readonly(ak, true),
            AccountMeta::new(Address::new_unique(), false),
        ],
        data: words(0, &[SOL]),
    };
    assert_eq!(code(env.send(std::slice::from_ref(&create), &[&attacker, &squat])), NOT_MINT_AUTHORITY, "pool for a mint the caller doesn't control");
    let mut unsigned = create;
    unsigned.accounts[3] = AccountMeta::new_readonly(env.authority(&other), false);
    assert_eq!(code(env.send(&[unsigned], &[&attacker, &squat])), NOT_MINT_AUTHORITY, "the mint authority, unsigned");

    assert_eq!(env.curve(&curve), snapshot, "an attack changed the curve");
    // The honest graduation still works afterwards.
    let ix = env.graduate_ix(&curve, &pool.pubkey());
    env.send(&[ix], &[&attacker, &pool]).unwrap();
    assert_eq!(env.pool(&pool.pubkey()).tokens, pool_tokens(&p));
}

#[test]
fn pool_swaps_match_the_model_and_k_never_falls() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let (curve, holder) = env.sold_out(&cr, &p);
    let (pool, r) = env.try_graduate(&cr, &curve);
    r.unwrap();
    let mut model = env.pool(&pool);
    let mut k = assert_pool_books(&env, &pool, &curve, 0);
    let users: Vec<User> = (0..3).map(|_| env.user()).collect();
    let mut rng = 0x2545_f491_4f6c_dd1du64;
    let mut next = move || {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        rng
    };
    let mut held = vec![0u64; users.len()];
    for _ in 0..60 {
        let i = (next() % users.len() as u64) as usize;
        let k_user = users[i].kp.pubkey();
        if next() % 2 == 0 || held[i] == 0 {
            let sol_in = 1 + next() % (20 * SOL);
            let out = swap_out(sol_in, model.sol, model.tokens);
            let before = env.lamports(&k_user);
            env.pool_buy(&users[i], &pool, &curve, sol_in, out).unwrap();
            model.sol += sol_in;
            model.tokens -= out;
            held[i] += out;
            assert_eq!(env.balance(&k_user, &curve), held[i]);
            assert!(before - env.lamports(&k_user) >= sol_in);
        } else {
            let tokens = 1 + next() % held[i];
            let out = swap_out(tokens, model.tokens, model.sol);
            let before = env.lamports(&k_user);
            let r = env.pool_sell(&users[i], &pool, &curve, tokens, out);
            if out == 0 {
                assert_eq!(code(r), 12);
                continue;
            }
            r.unwrap();
            model.sol -= out;
            model.tokens += tokens;
            held[i] -= tokens;
            assert_eq!(env.lamports(&k_user), before + out - TX_FEE);
        }
        assert_eq!(env.pool(&pool), model);
        k = assert_pool_books(&env, &pool, &curve, k);
    }

    // Everyone who bought on the curve can sell into the pool.
    let all = env.balance(&holder.kp.pubkey(), &curve);
    let out = swap_out(all, model.tokens, model.sol);
    env.pool_sell(&holder, &pool, &curve, all, out).unwrap();
    model.sol -= out;
    model.tokens += all;
    assert_eq!(env.pool(&pool), model);
    assert_pool_books(&env, &pool, &curve, k);
}

#[test]
fn pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let (curve, holder) = env.sold_out(&cr, &p);
    let (pool, r) = env.try_graduate(&cr, &curve);
    r.unwrap();
    let other = env.launch(&cr, &p);
    let attacker = env.user();
    let ak = attacker.kp.pubkey();
    env.pool_buy(&attacker, &pool, &curve, SOL, 0).unwrap();
    env.buy(&attacker, &other, SOL, 0).unwrap();
    let snapshot = env.pool(&pool);
    let vault = env.vault(&pool, &curve);

    // There is no instruction that takes liquidity out.
    for tag in [3u64, 4, 5, 100] {
        let ix = Instruction {
            program_id: pool_program(),
            accounts: vec![AccountMeta::new(pool, false), AccountMeta::new(ak, true)],
            data: words(tag, &[snapshot.sol, snapshot.tokens]),
        };
        assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 1, "pool instruction {tag}");
    }
    // The vault's owner is the pool's program address: nobody else can move its tokens.
    let mut d = vec![3u8];
    d.extend_from_slice(&snapshot.tokens.to_le_bytes());
    let steal = Instruction {
        program_id: token_program(),
        accounts: vec![AccountMeta::new(vault, false), AccountMeta::new(env.wallet(&ak, &curve), false), AccountMeta::new_readonly(ak, true)],
        data: d,
    };
    assert!(env.send(&[steal], &[&attacker.kp]).is_err(), "transfer out of the vault");
    // Re-creating a live pool, or creating one now that the mint has no authority.
    let create = Instruction {
        program_id: pool_program(),
        accounts: vec![
            AccountMeta::new(pool, false),
            AccountMeta::new_readonly(vault, false),
            AccountMeta::new_readonly(env.mint(&curve), false),
            AccountMeta::new_readonly(ak, true),
            AccountMeta::new(Address::new_unique(), false),
        ],
        data: words(0, &[1]),
    };
    assert_eq!(code(env.send(&[create], &[&attacker.kp])), NOT_SIGNER, "re-create the live pool");
    let fresh = env.new_pool(&attacker.kp, &curve);
    let create = Instruction {
        program_id: pool_program(),
        accounts: vec![
            AccountMeta::new(fresh.pubkey(), true),
            AccountMeta::new_readonly(env.vault(&fresh.pubkey(), &curve), false),
            AccountMeta::new_readonly(env.mint(&curve), false),
            AccountMeta::new_readonly(ak, true),
            AccountMeta::new(Address::new_unique(), false),
        ],
        data: words(0, &[1]),
    };
    assert_eq!(code(env.send(&[create], &[&attacker.kp, &fresh])), NOT_MINT_AUTHORITY, "second pool after graduation");

    // Swaps: the vault as the buyer's account, a fake vault or authority,
    // another mint's tokens, a missing signature, tokens not held, slippage.
    let mut ix = env.pool_buy_ix(&ak, &pool, &curve, SOL, 0);
    ix.accounts[2].pubkey = vault;
    // The vault is already in the list, so this is a duplicate account (3);
    // the pool also refuses the vault as a trader's account outright.
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 3, "vault as the buyer's token account");
    let mut ix = env.pool_buy_ix(&ak, &pool, &curve, SOL, 0);
    ix.accounts[3].pubkey = env.wallet(&ak, &curve);
    assert!(env.send(&[ix], &[&attacker.kp]).is_err(), "fake vault");
    let mut ix = env.pool_buy_ix(&ak, &pool, &curve, SOL, 0);
    let stand_in = Keypair::new();
    ix.accounts[4] = AccountMeta::new_readonly(stand_in.pubkey(), true);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &stand_in])), WRONG_ADDRESS, "fake vault authority");
    let mut ix = env.pool_sell_ix(&ak, &pool, &curve, 1, 0);
    ix.accounts[2].pubkey = env.wallet(&ak, &other);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_MINT, "another launch's tokens");
    let hk = holder.kp.pubkey();
    let mut ix = env.pool_sell_ix(&hk, &pool, &curve, 1, 0);
    ix.accounts[1].is_signer = false;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), NOT_SIGNER, "sell without the owner's signature");
    let mut ix = env.pool_sell_ix(&ak, &pool, &curve, 1, 0);
    ix.accounts[2].pubkey = env.wallet(&hk, &curve);
    assert!(env.send(&[ix], &[&attacker.kp]).is_err(), "sell someone else's tokens");
    let mut ix = env.pool_buy_ix(&ak, &pool, &curve, SOL, 0);
    ix.accounts[5].pubkey = env.id;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_PROGRAM, "fake system program");
    let mut ix = env.pool_sell_ix(&ak, &pool, &curve, 1, 0);
    ix.accounts[4].pubkey = env.id;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), WRONG_PROGRAM, "fake token program");
    let held = env.balance(&ak, &curve);
    assert_eq!(code(env.pool_sell(&attacker, &pool, &curve, held + 1, 0)), 15, "sell tokens not held");
    assert_eq!(code(env.pool_buy(&attacker, &pool, &curve, SOL, u64::MAX)), 13, "buy slippage");
    assert_eq!(code(env.pool_sell(&attacker, &pool, &curve, held, u64::MAX)), 13, "sell slippage");
    assert_eq!(code(env.pool_buy(&attacker, &pool, &curve, 0, 0)), 12, "buy nothing");
    // A fake pool: right layout, generous reserves, wrong owner.
    let fake = Address::new_unique();
    let mut a = env.svm.get_account(&pool).unwrap();
    a.owner = ak;
    a.data[72..80].copy_from_slice(&u64::MAX.to_le_bytes());
    env.svm.set_account(fake, a).unwrap();
    let mut ix = env.pool_sell_ix(&ak, &pool, &curve, held, 0);
    ix.accounts[0].pubkey = fake;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), NOT_OWNED, "fake pool");
    // A stray transfer to the pool is a gift: it changes neither reserve.
    let stray = transfer(&ak, &pool, SOL);
    env.send(&[stray], &[&attacker.kp]).unwrap();

    assert_eq!(env.pool(&pool), snapshot, "an attack changed the pool");
    assert_eq!(env.token_amount(&vault), snapshot.tokens);
    assert_eq!(env.lamports(&pool), snapshot.base + snapshot.sol + SOL);
}

// --------------------------------------------- findings of the security review

/// Review finding 1: a creator sets up their own config (no platform fee,
/// themselves as recipient), launches under it with the largest anti-sniper
/// fee, and collects the fee early buyers pay. The platform's config must be
/// the only one: nobody else can create a config, and launches name it.
#[test]
fn a_creator_cannot_launch_under_their_own_config() {
    let mut env = Env::new();
    let attacker = env.user();
    let ak = attacker.kp.pubkey();
    let p = Params { creator_bps: MAX_CREATOR_BPS, sniper_bps: 5000, sniper_slots: 1500, ..Params::default() };

    // Nobody but the platform admin creates a config: not at the config's
    // address, not anywhere else.
    let config = env.config;
    let ix = env.config_ix(&config, &ak, 0, 500, &ak);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 11, "attacker creates the config");
    let elsewhere = Address::new_unique();
    let ix = env.config_ix(&elsewhere, &ak, 0, 500, &ak);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 11, "attacker creates a config elsewhere");
    let admin = env.admin.insecure_clone();
    let ix = env.config_ix(&elsewhere, &admin.pubkey(), 0, 500, &ak);
    assert_eq!(code(env.send(&[ix], &[&admin])), 21, "a config away from its address");

    // A launch under any other account of this program that looks like a
    // config (made before the config was pinned, say) is refused.
    let own = env.forged_config(&ak);
    let curve_kp = Keypair::new();
    let ck = curve_kp.pubkey();
    env.blank(&ck, CURVE_SIZE);
    let ix = env.launch_ix(&ck, &own, &ak, &p);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &curve_kp])), 19, "launch under the attacker's config");

    // The same launch under the platform's config works, and the anti-sniper
    // fee goes to the platform's recipient.
    let ix = env.launch_ix(&ck, &config, &ak, &p);
    env.send(&[ix], &[&attacker.kp, &curve_kp]).unwrap();
    let victim = env.user();
    env.buy(&victim, &ck, 10 * SOL, 0).unwrap();
    assert_eq!(code(env.claim_platform(&ck, &config, &attacker.kp)), 11, "the creator claims the platform's fees");
    let rec = env.recipient.insecure_clone();
    let before = env.lamports(&rec.pubkey());
    env.claim_platform(&ck, &config, &rec).unwrap();
    assert_eq!(env.lamports(&rec.pubkey()) + TX_FEE - before, bps_up(10 * SOL, 5000 + PLATFORM_BPS + MAX_CREATOR_BPS) - bps_down(10 * SOL, MAX_CREATOR_BPS));
}

/// Review finding 2: anyone who sees a curve's key before its launch lands
/// sends SOL to its mint's address; creating the mint then failed, so
/// that launch could never happen. The launch must go through anyway.
#[test]
fn a_prefunded_mint_address_does_not_block_a_launch() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let griefer = env.user();
    let curve_kp = Keypair::new();
    let ck = curve_kp.pubkey();
    env.blank(&ck, CURVE_SIZE);
    let mint = env.mint(&ck);
    // The least a transfer can leave there is rent-exempt for no data.
    let lamports = env.svm.minimum_balance_for_rent_exemption(0);
    let ix = transfer(&griefer.kp.pubkey(), &mint, lamports);
    env.send(&[ix], &[&griefer.kp]).unwrap();
    let p = Params::default();
    let config = env.config;
    let ix = env.launch_ix(&ck, &config, &cr.pubkey(), &p);
    env.send(&[ix], &[&cr, &curve_kp]).unwrap();
    let a = env.svm.get_account(&mint).unwrap();
    assert_eq!((a.owner, a.data.len()), (token_program(), 82), "the mint exists");
    let u = env.user();
    env.buy(&u, &ck, SOL, 0).unwrap();
    assert_books(&env, &ck, &p);
}

/// An SPL Token Transfer of `amount` from `from` (owned by `owner`) to `to`.
fn token_transfer(from: &Address, to: &Address, owner: &Address, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: token_program(),
        accounts: vec![AccountMeta::new(*from, false), AccountMeta::new(*to, false), AccountMeta::new_readonly(*owner, true)],
        data,
    }
}

/// Review finding 3: whoever graduates a curve could put tokens of their own
/// into the pool's vault first, so the pool opened below the curve's closing
/// price. Graduation must refuse a vault that isn't empty.
#[test]
fn graduation_refuses_a_vault_with_tokens_in_it() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params { for_sale: 1_000_000_000, ..Params::default() };
    let (curve, holder) = env.sold_out(&cr, &p);
    let hk = holder.kp.pubkey();
    let pool = env.new_pool(&holder.kp, &curve);
    let vault = env.vault(&pool.pubkey(), &curve);
    let ix = token_transfer(&env.wallet(&hk, &curve), &vault, &hk, 1_000);
    env.send(&[ix], &[&holder.kp]).unwrap();
    let ix = env.graduate_ix(&curve, &pool.pubkey());
    let r = env.send(&[ix], &[&holder.kp, &pool]);
    if r.is_ok() {
        let (got, want) = (env.pool(&pool.pubkey()).tokens, pool_tokens(&p));
        panic!("attack succeeded: the pool opened with {got} tokens instead of {want}");
    }
    assert_eq!(code(r), 26, "a vault with tokens in it");
    // An empty vault still graduates.
    let (_, r) = env.try_graduate(&holder.kp, &curve);
    r.unwrap();
}

/// Review finding 4: a pool vault must be a plain token account: no delegate,
/// no close authority, not frozen. A close authority kept by the attacker
/// could close the vault if its balance ever reached zero.
#[test]
fn a_pool_vault_must_be_a_plain_token_account() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params { for_sale: 1_000_000_000, ..Params::default() };
    let (curve, holder) = env.sold_out(&cr, &p);
    let ak = holder.kp.pubkey();
    let mint = env.mint(&curve);
    // (what is set, byte offset, bytes): delegate, state frozen, close authority.
    let mut accepted = vec![];
    for (what, at, bytes) in [("a delegate", 72, vec![1u8, 0, 0, 0]), ("frozen", 108, vec![2u8]), ("a close authority", 129, vec![1u8, 0, 0, 0])] {
        let pool = Keypair::new();
        let pk = pool.pubkey();
        env.blank_owned(&pk, POOL_SIZE, pool_program());
        let vault = Address::new_unique();
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(mint.as_ref());
        data[32..64].copy_from_slice(pool_authority(&pk).as_ref());
        data[108] = 1; // initialized
        data[at..at + bytes.len()].copy_from_slice(&bytes);
        if at == 72 {
            data[76..108].copy_from_slice(ak.as_ref());
        }
        if at == 129 {
            data[133..165].copy_from_slice(ak.as_ref());
        }
        let lamports = env.svm.minimum_balance_for_rent_exemption(165);
        env.svm.set_account(vault, Account { lamports, data, owner: token_program(), executable: false, rent_epoch: 0 }).unwrap();
        let mut ix = env.graduate_ix(&curve, &pk);
        ix.accounts[2].pubkey = vault;
        let r = env.send(&[ix], &[&holder.kp, &pool]);
        if r.is_ok() {
            accepted.push(what);
            break; // graduated: no more tries
        }
        if what != "frozen" {
            // (SPL Token itself refuses to mint into a frozen account.)
            assert_eq!(code(r), 26, "a vault with {what}");
        }
    }
    assert!(accepted.is_empty(), "attack succeeded: a vault with {accepted:?} was accepted");
}
