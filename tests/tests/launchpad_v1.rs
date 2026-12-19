//! The launchpad program in Solana's VM: a reference model, invariants over
//! random trading, the fee split, the anti-sniper fee, graduation, and one
//! test per attack the program must refuse.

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

fn program() -> Vec<u8> {
    let src = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../programs/launchpad_v1.rt")).unwrap();
    rattle_svm::compile(&src).unwrap()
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
    graduated: bool,
    raised: u64,
}

struct Model {
    c: Curve,
    p: Params,
    platform_bps: u64,
    launch_slot: u64,
}

impl Model {
    fn new(p: Params, platform_bps: u64, launch_slot: u64) -> Model {
        let c = Curve { vsol: p.vsol, vtok: p.vtok, rsol: 0, rtok: p.for_sale, creator_fees: 0, platform_fees: 0, graduated: false, raised: 0 };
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

    /// (tokens out, refund), or None if the program must refuse.
    fn buy(&mut self, sol_in: u64, now: u64) -> Option<(u64, u64)> {
        let c = self.c;
        if c.graduated || c.rtok == 0 || sol_in == 0 {
            return None;
        }
        let rate = self.rate(now);
        let mut base = sol_in;
        let mut fee = bps_up(sol_in, rate);
        let mut net = sol_in - fee;
        let mut out = mul_div(c.vtok, net, c.vsol + net);
        let mut refund = 0;
        if out >= c.rtok {
            out = c.rtok;
            net = mul_div(c.vsol, out, c.vtok - out) + 1;
            base = net;
            fee = bps_up(net, rate);
            if net + fee > sol_in {
                return None;
            }
            refund = sol_in - net - fee;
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
            self.c.graduated = true;
            self.c.raised = self.c.rsol;
        }
        Some((out, refund))
    }

    fn sell(&mut self, tokens: u64, now: u64) -> Option<u64> {
        let c = self.c;
        if tokens == 0 {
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

fn launch_data(p: &Params) -> Vec<u8> {
    let mut d = 2u64.to_le_bytes().to_vec();
    d.extend_from_slice(&[b'T'; 32]);
    for w in [p.vsol, p.vtok, p.for_sale, p.creator_bps, p.sniper_bps, p.sniper_slots] {
        d.extend_from_slice(&w.to_le_bytes());
    }
    d
}

struct Env {
    svm: LiteSVM,
    id: Address,
    admin: Keypair,
    recipient: Keypair,
    config: Keypair,
}

struct User {
    kp: Keypair,
    position: Keypair,
}

impl Env {
    /// A fresh VM with the program, an admin, a fee recipient and a config.
    fn new() -> Env {
        let mut svm = LiteSVM::new().with_mainnet_features();
        let id = Address::new_unique();
        svm.add_program(id, &program()).unwrap();
        let admin = Keypair::new();
        let recipient = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100 * SOL).unwrap();
        svm.airdrop(&recipient.pubkey(), SOL).unwrap();
        let config = Keypair::new();
        let mut env = Env { svm, id, admin, recipient, config };
        let key = env.config.pubkey();
        env.blank(&key, 96);
        let ix = env.ix(config_data(0, PLATFORM_BPS, MAX_CREATOR_BPS, &env.recipient.pubkey()), vec![
            AccountMeta::new(key, true),
            AccountMeta::new_readonly(env.admin.pubkey(), true),
        ]);
        let (admin, config) = (env.admin.insecure_clone(), env.config.insecure_clone());
        env.send(&[ix], &[&admin, &config]).unwrap();
        env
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
        let position = Keypair::new();
        let key = position.pubkey();
        self.blank(&key, 80);
        User { kp, position }
    }

    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<Vec<String>, String> {
        self.svm.expire_blockhash();
        let tx = Transaction::new(signers, Message::new(ixs, Some(&signers[0].pubkey())), self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map(|m| m.logs).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }

    fn ix(&self, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
        Instruction { program_id: self.id, accounts, data }
    }

    fn launch_ix(&self, curve: &Address, config: &Address, creator: &Address, p: &Params) -> Instruction {
        self.ix(launch_data(p), vec![
            AccountMeta::new(*curve, true),
            AccountMeta::new_readonly(*config, false),
            AccountMeta::new_readonly(*creator, true),
        ])
    }

    fn try_launch(&mut self, creator: &Keypair, p: &Params) -> (Keypair, Result<Vec<String>, String>) {
        let curve = Keypair::new();
        let key = curve.pubkey();
        self.blank(&key, 240);
        let ix = self.launch_ix(&key, &self.config.pubkey(), &creator.pubkey(), p);
        let r = self.send(&[ix], &[creator, &curve]);
        (curve, r)
    }

    fn launch(&mut self, creator: &Keypair, p: &Params) -> Address {
        let (curve, r) = self.try_launch(creator, p);
        r.unwrap();
        curve.pubkey()
    }

    fn open(&mut self, user: &User, curve: &Address) -> Result<Vec<String>, String> {
        let ix = self.ix(words(3, &[]), vec![
            AccountMeta::new(user.position.pubkey(), true),
            AccountMeta::new_readonly(*curve, false),
            AccountMeta::new_readonly(user.kp.pubkey(), true),
        ]);
        self.send(&[ix], &[&user.kp, &user.position])
    }

    fn trade_ix(&self, tag: u64, args: &[u64], curve: &Address, position: &Address, user: &Address) -> Instruction {
        self.ix(words(tag, args), vec![AccountMeta::new(*curve, false), AccountMeta::new(*position, false), AccountMeta::new(*user, true)])
    }

    fn buy(&mut self, user: &User, curve: &Address, sol_in: u64, min_out: u64) -> Result<Vec<String>, String> {
        let t = transfer(&user.kp.pubkey(), curve, sol_in);
        let ix = self.trade_ix(4, &[min_out], curve, &user.position.pubkey(), &user.kp.pubkey());
        self.send(&[t, ix], &[&user.kp])
    }

    fn sell(&mut self, user: &User, curve: &Address, tokens: u64, min_out: u64) -> Result<Vec<String>, String> {
        let ix = self.trade_ix(5, &[tokens, min_out], curve, &user.position.pubkey(), &user.kp.pubkey());
        self.send(&[ix], &[&user.kp])
    }

    fn claim_creator(&mut self, curve: &Address, who: &Keypair) -> Result<Vec<String>, String> {
        let ix = self.ix(words(6, &[]), vec![AccountMeta::new(*curve, false), AccountMeta::new(who.pubkey(), true)]);
        self.send(&[ix], &[who])
    }

    fn claim_platform(&mut self, curve: &Address, config: &Address, who: &Keypair) -> Result<Vec<String>, String> {
        let ix = self.ix(words(7, &[]), vec![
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
            graduated: w(200) != 0,
            raised: w(216),
        };
        (c, w(56), a.lamports)
    }

    fn curve_word(&self, key: &Address, at: usize) -> u64 {
        let a = self.svm.get_account(key).unwrap();
        u64::from_le_bytes(a.data[at..at + 8].try_into().unwrap())
    }

    fn balance(&self, position: &Address) -> u64 {
        let a = self.svm.get_account(position).unwrap();
        u64::from_le_bytes(a.data[8..16].try_into().unwrap())
    }

    fn lamports(&self, key: &Address) -> u64 {
        self.svm.get_account(key).map(|a| a.lamports).unwrap_or(0)
    }
}

fn code(r: Result<Vec<String>, String>) -> u32 {
    let e = r.expect_err("the program must refuse this");
    let at = e.find("Custom(").unwrap_or_else(|| panic!("not a program error: {e}"));
    e[at + 7..].split(')').next().unwrap().parse().unwrap()
}

/// The curve's books: its lamports are exactly rent + real SOL + both fees.
fn assert_books(env: &Env, curve: &Address, p: &Params) {
    let (c, base, lamports) = env.curve(curve);
    assert_eq!(lamports, base + c.rsol + c.creator_fees + c.platform_fees, "curve lamports drifted: {c:?}");
    assert!(c.vsol as u128 * c.vtok as u128 >= p.vsol as u128 * p.vtok as u128, "k fell below its start");
    assert_eq!(c.vtok - c.rtok, p.vtok - p.for_sale, "virtual minus real tokens changed");
}

fn creator() -> Keypair {
    Keypair::new()
}

fn funded(env: &mut Env) -> Keypair {
    let k = creator();
    env.svm.airdrop(&k.pubkey(), 10 * SOL).unwrap();
    k
}

// ------------------------------------------------------------------ tests

#[test]
fn launch_records_its_terms() {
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
    for u in &users {
        env.open(u, &curve).unwrap();
    }
    let mut held = [0u64; 3];
    let mut s: u64 = 99;
    let mut now = 1000;
    for step in 0..160 {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        // Time passes, through the anti-sniper window and beyond it.
        now += s % 3;
        env.warp(now);
        let i = (s % 3) as usize;
        let k_before = model.c.vsol as u128 * model.c.vtok as u128;
        if s % 5 < 3 || held[i] == 0 {
            let sol_in = 1 + (s >> 8) % (3 * SOL);
            let before = env.lamports(&users[i].kp.pubkey());
            match model.buy(sol_in, now) {
                Some((out, refund)) => {
                    env.buy(&users[i], &curve, sol_in, out).unwrap_or_else(|e| panic!("step {step}: {e}"));
                    held[i] += out;
                    assert_eq!(before - env.lamports(&users[i].kp.pubkey()), sol_in - refund + TX_FEE, "step {step}: buyer paid");
                }
                None => assert!(env.buy(&users[i], &curve, sol_in, 0).is_err(), "step {step}"),
            }
        } else {
            let tokens = 1 + (s >> 8) % held[i];
            let before = env.lamports(&users[i].kp.pubkey());
            match model.sell(tokens, now) {
                Some(out) => {
                    env.sell(&users[i], &curve, tokens, out).unwrap_or_else(|e| panic!("step {step}: {e}"));
                    held[i] -= tokens;
                    assert_eq!(env.lamports(&users[i].kp.pubkey()), before + out - TX_FEE, "step {step}: seller got");
                }
                None => assert!(env.sell(&users[i], &curve, tokens, 0).is_err(), "step {step}"),
            }
        }
        assert!(model.c.vsol as u128 * model.c.vtok as u128 >= k_before, "step {step}: k fell");
        assert_eq!(env.curve(&curve).0, model.c, "step {step}");
        for (u, h) in users.iter().zip(held) {
            assert_eq!(env.balance(&u.position.pubkey()), h, "step {step}");
        }
        assert_eq!(held.iter().sum::<u64>(), p.for_sale - model.c.rtok, "step {step}: tokens out of thin air");
        assert_books(&env, &curve, &p);
    }
    assert!(model.c.creator_fees > 0 && model.c.platform_fees > 0);
}

#[test]
fn the_fee_splits_between_creator_and_platform() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&cr, &p);
    let u = env.user();
    env.open(&u, &curve).unwrap();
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
    let config = env.config.pubkey();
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
    env.open(&u, &curve).unwrap();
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
    // At the launch slot a 1 SOL buy paid 50.3% + 0.7% in fees.
    assert_eq!(bps_up(SOL, CREATOR_BPS + PLATFORM_BPS + 5000), 510_000_000);
}

#[test]
fn a_round_trip_never_profits() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params { creator_bps: 0, ..Params::default() };
    let curve = env.launch(&cr, &p);
    let u = env.user();
    env.open(&u, &curve).unwrap();
    for sol_in in [1, 99, 10_000, 10_001, 123_457, SOL, 7 * SOL] {
        let before = env.lamports(&u.kp.pubkey());
        if env.buy(&u, &curve, sol_in, 0).is_err() {
            continue; // too small to buy a single token
        }
        let held = env.balance(&u.position.pubkey());
        let _ = env.sell(&u, &curve, held, 0);
        assert!(env.lamports(&u.kp.pubkey()) + 2 * TX_FEE <= before, "round trip of {sol_in} lamports profited");
        assert_books(&env, &curve, &p);
    }
}

#[test]
fn selling_out_graduates_refunds_the_excess_and_keeps_sells_open() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&cr, &p);
    let mut model = Model::new(p, PLATFORM_BPS, env.slot());
    let u = env.user();
    env.open(&u, &curve).unwrap();
    let (out, refund) = model.buy(200 * SOL, env.slot()).unwrap();
    assert_eq!(out, FOR_SALE);
    assert!(refund > 0);
    let before = env.lamports(&u.kp.pubkey());
    let logs = env.buy(&u, &curve, 200 * SOL, FOR_SALE).unwrap();
    assert!(logs.iter().any(|l| l.contains("graduated")));
    assert_eq!(before - env.lamports(&u.kp.pubkey()), 200 * SOL - refund + TX_FEE);
    let (c, _, _) = env.curve(&curve);
    assert_eq!(c, model.c);
    assert!(c.graduated);
    assert_eq!(c.raised, c.rsol);
    assert_books(&env, &curve, &p);

    let v = env.user();
    env.open(&v, &curve).unwrap();
    assert_eq!(code(env.buy(&v, &curve, SOL, 0)), 14, "no buys after graduation");
    let half = FOR_SALE / 2;
    let paid = model.sell(half, env.slot()).unwrap();
    env.sell(&u, &curve, half, paid).unwrap();
    assert_eq!(env.curve(&curve).0, model.c);
    assert_eq!(code(env.buy(&v, &curve, SOL, 0)), 14, "still no buys once graduated");
    assert_books(&env, &curve, &p);
}

#[test]
fn the_admin_alone_updates_the_config_and_launches_keep_their_terms() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let old = env.launch(&cr, &p);
    let config = env.config.pubkey();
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

    // The old launch keeps 0.3%; a new one gets 1%, and its creator fee must
    // respect the new cap.
    assert_eq!(env.curve_word(&old, 168), PLATFORM_BPS);
    assert_eq!(code(env.try_launch(&cr, &p).1), 18, "creator fee above the new cap");
    let new = env.launch(&cr, &Params { creator_bps: 50, ..p });
    assert_eq!(env.curve_word(&new, 168), 100);

    // Platform fees now go to the new recipient, not the old one.
    let u = env.user();
    env.open(&u, &old).unwrap();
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
    env.open(&u, &curve).unwrap();
    // Selling out costs 9,000 SOL plus fees of up to 52%.
    env.svm.airdrop(&u.kp.pubkey(), 50_000 * SOL).unwrap();
    env.buy(&u, &curve, 20_000 * SOL, 0).unwrap();
    assert!(env.curve(&curve).0.graduated);
    let held = env.balance(&u.position.pubkey());
    env.sell(&u, &curve, held, 0).unwrap();
    assert_books(&env, &curve, &p);
}

#[test]
fn attacks_are_refused() {
    let mut env = Env::new();
    let cr = funded(&mut env);
    let p = Params::default();
    let curve = env.launch(&cr, &p);
    let other_curve = env.launch(&cr, &p);
    let config = env.config.pubkey();
    let victim = env.user();
    let attacker = env.user();
    env.open(&victim, &curve).unwrap();
    env.open(&attacker, &curve).unwrap();
    env.buy(&victim, &curve, 5 * SOL, 0).unwrap();
    let victim_tokens = env.balance(&victim.position.pubkey());
    let snapshot = env.curve(&curve);

    // Sell the victim's tokens, signing as the attacker.
    let ix = env.trade_ix(5, &[victim_tokens, 0], &curve, &victim.position.pubkey(), &attacker.kp.pubkey());
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 11, "sell someone else's position");

    // Name the victim as seller without the victim's signature.
    let mut ix = env.trade_ix(5, &[victim_tokens, 0], &curve, &victim.position.pubkey(), &victim.kp.pubkey());
    ix.accounts[2].is_signer = false;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 5, "sell without the owner's signature");

    // A position from one curve used against another.
    assert_eq!(code(env.sell(&victim, &other_curve, 1, 0)), 10, "position from another curve");

    // A fake curve with the same layout and generous numbers, owned by someone else.
    let fake = Address::new_unique();
    let mut data = vec![0u8; 240];
    data[..8].copy_from_slice(&0x4556_5255_4345_5452u64.to_le_bytes());
    data[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
    data[16..24].copy_from_slice(&1u64.to_le_bytes());
    env.svm.set_account(fake, Account { lamports: 100 * SOL, data, owner: system_program(), executable: false, rent_epoch: 0 }).unwrap();
    assert_eq!(code(env.sell(&attacker, &fake, 1, 0)), 4, "curve not owned by the program");

    // Type confusion: a curve passed as a position, a curve passed as a config.
    let ix = env.trade_ix(5, &[1, 0], &curve, &other_curve, &attacker.kp.pubkey());
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 9, "curve posing as a position");
    assert_eq!(code(env.claim_platform(&curve, &other_curve, &attacker.kp)), 9, "curve posing as a config");

    // The same account twice.
    let ix = env.trade_ix(5, &[1, 0], &curve, &curve, &attacker.kp.pubkey());
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 3, "duplicate accounts");

    // Initialize twice: reset a live position, or the config.
    let ix = env.ix(words(3, &[]), vec![
        AccountMeta::new(victim.position.pubkey(), true),
        AccountMeta::new_readonly(curve, false),
        AccountMeta::new_readonly(attacker.kp.pubkey(), true),
    ]);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &victim.position])), 8, "re-open a position");
    let cfg = env.config.insecure_clone();
    let ix = env.ix(config_data(0, 0, 500, &attacker.kp.pubkey()), vec![
        AccountMeta::new(config, true),
        AccountMeta::new_readonly(attacker.kp.pubkey(), true),
    ]);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &cfg])), 8, "re-create the config");

    // Launch into someone else's blank account without its signature.
    let blank = Address::new_unique();
    env.blank(&blank, 240);
    let mut ix = env.launch_ix(&blank, &config, &attacker.kp.pubkey(), &p);
    ix.accounts[0].is_signer = false;
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 5, "launch on an unsigned account");

    // A fake config: the attacker's own, with a zero platform fee.
    let fake_config = Keypair::new();
    let key = fake_config.pubkey();
    env.blank_owned(&key, 96, system_program());
    let curve_kp = Keypair::new();
    let ck = curve_kp.pubkey();
    env.blank(&ck, 240);
    let ix = env.launch_ix(&ck, &key, &attacker.kp.pubkey(), &p);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp, &curve_kp])), 4, "launch against a fake config");

    // A second, real config the attacker controls can't claim this curve's fees.
    let own_config = Keypair::new();
    let ok = own_config.pubkey();
    env.blank(&ok, 96);
    let ix = env.ix(config_data(0, 0, 500, &attacker.kp.pubkey()), vec![
        AccountMeta::new(ok, true),
        AccountMeta::new_readonly(attacker.kp.pubkey(), true),
    ]);
    env.send(&[ix], &[&attacker.kp, &own_config]).unwrap();
    assert_eq!(code(env.claim_platform(&curve, &ok, &attacker.kp)), 19, "claim platform fees through another config");

    // A fake fee recipient, and each side claiming the other's fees.
    assert_eq!(code(env.claim_platform(&curve, &config, &attacker.kp)), 11, "fake fee recipient");
    assert_eq!(code(env.claim_platform(&curve, &config, &cr)), 11, "creator claims the platform's fees");
    let rec = env.recipient.insecure_clone();
    assert_eq!(code(env.claim_creator(&curve, &rec)), 11, "platform claims the creator's fees");
    assert_eq!(code(env.claim_creator(&curve, &attacker.kp)), 11, "stranger claims the creator's fees");

    // Buy without paying; sell what isn't held.
    let ix = env.trade_ix(4, &[0], &curve, &attacker.position.pubkey(), &attacker.kp.pubkey());
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 12, "buy with no deposit");
    assert_eq!(code(env.sell(&attacker, &curve, 1, 0)), 15, "sell tokens not held");
    assert_eq!(code(env.sell(&victim, &curve, u64::MAX, 0)), 15, "sell u64::MAX");

    // Sell or claim while SOL sits in the curve, to try to take it.
    let t = transfer(&attacker.kp.pubkey(), &curve, SOL);
    let ix = env.trade_ix(5, &[1, 0], &curve, &victim.position.pubkey(), &victim.kp.pubkey());
    assert_eq!(code(env.send(&[t, ix], &[&attacker.kp, &victim.kp])), 16, "sell with a pending deposit");
    let t = transfer(&attacker.kp.pubkey(), &curve, SOL);
    let ix = env.ix(words(6, &[]), vec![AccountMeta::new(curve, false), AccountMeta::new(cr.pubkey(), true)]);
    assert_eq!(code(env.send(&[t, ix], &[&attacker.kp, &cr])), 16, "claim with a pending deposit");

    // Slippage limits hold.
    assert_eq!(code(env.buy(&attacker, &curve, SOL, u64::MAX)), 13, "buy slippage");
    assert_eq!(code(env.sell(&victim, &curve, victim_tokens, u64::MAX)), 13, "sell slippage");

    // Wrong instruction data.
    let ix = env.ix(words(4, &[0, 0, 0]), vec![
        AccountMeta::new(curve, false),
        AccountMeta::new(attacker.position.pubkey(), false),
        AccountMeta::new(attacker.kp.pubkey(), true),
    ]);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 7, "bad data length");
    let ix = env.ix(words(9, &[]), vec![AccountMeta::new(curve, false)]);
    assert_eq!(code(env.send(&[ix], &[&attacker.kp])), 1, "unknown instruction");

    // After all of it, nothing moved.
    assert_eq!(env.curve(&curve), snapshot, "an attack changed the curve");
    assert_eq!(env.balance(&victim.position.pubkey()), victim_tokens);
    assert_books(&env, &curve, &p);
}
