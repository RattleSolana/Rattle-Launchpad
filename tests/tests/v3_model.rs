//! Properties of the v3 reference model over random configs and random
//! trade sequences: the curve's quote is a function of tokens sold, the
//! inverse is exact, trading can't be farmed, fees add up, rates stay in
//! their caps, and the pool keeps k and pays out no more fees than it took.
//!
//! `V3_CASES` sets the number of random configs (default 300).

use rattle_launchpad_tests::model::*;

/// A small seeded generator (xorshift), so failures reproduce.
pub struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        if n == 0 { 0 } else { self.next() % n }
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.below(hi - lo + 1)
    }
    /// A number spread over orders of magnitude, in `1..=max`.
    fn wide(&mut self, max: u64) -> u64 {
        let bits = self.range(0, 63 - max.leading_zeros() as u64);
        (self.next() >> (63 - bits)).clamp(1, max)
    }
}

fn cases() -> u64 {
    std::env::var("V3_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(300)
}

/// A random valid config.
fn random_config(rng: &mut Rng) -> Config {
    loop {
        let n = rng.range(1, 16) as usize;
        let mut segments = Vec::new();
        let mut end = 0u64;
        for _ in 0..n {
            let len = rng.wide(1 << 50);
            end += len;
            let vt = len + rng.wide(1 << 52);
            let vq = rng.wide(1 << 40);
            segments.push((end, vq, vt));
        }
        let fee_mode = [FeeMode::Fixed, FeeMode::Linear, FeeMode::Exponential][rng.below(3) as usize];
        let fee_start_bps = rng.range(0, 5_000);
        let fee_end_bps = if fee_mode == FeeMode::Fixed { fee_start_bps } else { rng.range(0, fee_start_bps) };
        let dyn_max_bps = if rng.below(2) == 0 { 0 } else { rng.range(1, 2_000) };
        let p = ConfigParams {
            token_decimals: rng.range(6, 9),
            total_supply: 0,
            vest_amount: if rng.below(2) == 0 { 0 } else { rng.wide(1 << 50) },
            vest_cliff: 0,
            vest_duration: 0,
            migration_fee_bps: rng.range(0, 1_000),
            migration_creator_bps: rng.range(0, 10_000),
            lp_creator_bps: rng.range(0, 10_000),
            pool_fee_bps: rng.range(1, 1_000),
            metadata_policy: rng.range(0, 2),
            fee_mode,
            fee_start_bps,
            fee_end_bps,
            fee_period: rng.range(1, 2_000),
            fee_reduction_bps: rng.range(1, 9_999),
            dyn_max_bps,
            dyn_factor: rng.range(0, 100_000),
            dyn_half_life: rng.range(1, 500),
            creator_share_bps: rng.range(0, 10_000),
            referral_share_bps: rng.range(0, 5_000),
            segments,
        };
        let mut p = p;
        if p.vest_amount > 0 {
            p.vest_cliff = rng.range(0, 1_000);
            p.vest_duration = rng.range(0, 10_000);
        }
        // Total supply: enough for sale + pool + vesting, plus some leftover.
        p.total_supply = 1 << 62;
        let Ok(c) = Config::new(p.clone()) else { continue };
        let needed = c.sale_amount + c.pool_tokens + c.p.vest_amount;
        p.total_supply = needed + rng.below(1 << 40);
        if let Ok(c) = Config::new(p) {
            return c;
        }
    }
}

#[test]
fn quote_is_monotone_and_the_inverse_is_exact() {
    let mut rng = Rng(0x5eed_0001);
    for _ in 0..cases() {
        let c = random_config(&mut rng);
        assert_eq!(c.q(0), 0);
        assert_eq!(c.q(c.sale_amount), c.threshold);
        for _ in 0..200 {
            let s = rng.range(0, c.sale_amount);
            let q = c.q(s);
            if s < c.sale_amount {
                assert!(c.q(s + 1) >= q, "Q is non-decreasing");
            }
            // max_sold(q) is the largest s' with Q(s') ≤ q.
            let target = rng.range(0, c.threshold);
            let m = c.max_sold(target);
            assert!(c.q(m) <= target, "Q(max_sold(q)) ≤ q");
            if m < c.sale_amount {
                assert!(c.q(m + 1) > target, "max_sold is the largest");
            }
            assert!(c.max_sold(q) >= s, "s itself qualifies");
        }
    }
}

#[test]
fn trading_is_path_independent_and_cannot_be_farmed() {
    let mut rng = Rng(0x5eed_0002);
    for _ in 0..cases() {
        let c = random_config(&mut rng);
        let mut curve = Curve::launch(1_000);
        let mut now = 1_000;
        // Quote held by traders as a whole (negative = paid in), and tokens.
        let mut paid_in: u128 = 0;
        let mut paid_out: u128 = 0;
        let mut fees: u128 = 0;
        let mut referral: u128 = 0;
        for _ in 0..60 {
            now += rng.below(300);
            let kind = [Kind::BuyExactIn, Kind::BuyExactOut, Kind::SellExactIn, Kind::SellExactOut][rng.below(4) as usize];
            let rate = curve.rate(&c, now);
            assert!(rate <= c.p.fee_start_bps + c.p.dyn_max_bps, "rate within caps");
            assert!(rate >= c.p.fee_end_bps);
            let (a, b) = match kind {
                Kind::BuyExactIn => (rng.wide(c.threshold.max(2) * 2), 0),
                Kind::BuyExactOut => (rng.wide((c.sale_amount - curve.sold).max(1)), u64::MAX),
                Kind::SellExactIn => (rng.wide(curve.sold.max(1)), 0),
                Kind::SellExactOut => (rng.wide(curve.reserve.max(1)), u64::MAX),
            };
            let with_ref = rng.below(2) == 0;
            let before = curve;
            match curve.trade(&c, kind, a, b, now, with_ref) {
                Ok(t) => {
                    assert_eq!(t.creator + t.referral + t.platform, t.fee, "fees add up");
                    assert!(t.tokens > 0 && t.quote > 0);
                    match kind {
                        Kind::BuyExactIn | Kind::BuyExactOut => {
                            paid_in += t.trader_buy_pays() as u128;
                            assert_eq!(curve.sold, before.sold + t.tokens);
                            if kind == Kind::BuyExactIn {
                                assert!(t.trader_buy_pays() <= a, "an exact-in buy pays at most its budget");
                            } else {
                                assert_eq!(t.tokens, a);
                            }
                        }
                        _ => {
                            paid_out += t.trader_sell_gets() as u128;
                            assert_eq!(curve.sold, before.sold - t.tokens);
                            if kind == Kind::SellExactOut {
                                assert!(t.trader_sell_gets() >= a, "an exact-out sell gets at least what it asked");
                            } else {
                                assert_eq!(t.tokens, a);
                            }
                        }
                    }
                    fees += t.fee as u128;
                    referral += t.referral as u128;
                }
                Err(_) => assert_eq!(curve, before, "a failed trade changes nothing"),
            }
            assert_eq!(curve.reserve, c.q(curve.sold), "R = Q(s) after every trade");
            assert!(curve.sold <= c.sale_amount);
            // What traders put in = the curve's reserve + every fee taken.
            assert_eq!(paid_in - paid_out, curve.reserve as u128 + fees, "{kind:?} {a} {b} {before:?} -> {curve:?} {:?}", c.seg);
            assert_eq!(curve.creator_fees as u128 + curve.platform_fees as u128 + referral, fees);
            if curve.state == 1 {
                break;
            }
        }
    }
}

#[test]
fn a_round_trip_returns_exactly_the_cost_less_fees() {
    let mut rng = Rng(0x5eed_0003);
    for _ in 0..cases() {
        let c = random_config(&mut rng);
        let mut curve = Curve::launch(0);
        // Start somewhere along the curve.
        let start = rng.range(0, c.sale_amount - 1);
        if start > 0 {
            curve.trade(&c, Kind::BuyExactOut, start, u64::MAX, 0, false).unwrap_or_default();
        }
        let s0 = curve.sold;
        let r0 = curve.reserve;
        let n = rng.range(1, c.sale_amount - s0 - (curve.state == 1) as u64).min(c.sale_amount - s0);
        let Ok(buy) = curve.trade(&c, Kind::BuyExactOut, n, u64::MAX, 0, false) else { continue };
        if curve.state == 1 {
            continue;
        }
        let sell = curve.trade(&c, Kind::SellExactIn, n, 0, 0, false).unwrap();
        assert_eq!(buy.quote, sell.quote, "the curve pays back exactly what it took");
        assert_eq!((curve.sold, curve.reserve), (s0, r0));
    }
}

#[test]
fn split_trades_cost_the_same_as_one() {
    let mut rng = Rng(0x5eed_0004);
    for _ in 0..cases() {
        let c = random_config(&mut rng);
        let total = rng.range(1, c.sale_amount);
        let mut one = Curve::launch(0);
        let Ok(whole) = one.trade(&c, Kind::BuyExactOut, total, u64::MAX, 0, false) else { continue };
        let mut many = Curve::launch(0);
        let mut left = total;
        let mut quote = 0;
        while left > 0 {
            // A piece too small to cost anything is refused (ZERO_AMOUNT):
            // grow it until it costs something, or take the rest.
            let mut piece = rng.range(1, left);
            loop {
                match many.trade(&c, Kind::BuyExactOut, piece, u64::MAX, 0, false) {
                    Ok(t) => {
                        quote += t.quote;
                        break;
                    }
                    Err(Error::ZeroAmount) if piece < left => piece = (piece * 2).min(left),
                    // The last tokens cost nothing more: an earlier piece's
                    // rounding up already paid for them.
                    Err(Error::ZeroAmount) => {
                        assert_eq!(c.q(many.sold + left), many.reserve);
                        break;
                    }
                    Err(e) => panic!("{e:?}"),
                }
            }
            left -= piece;
        }
        assert_eq!(quote, whole.quote, "the curve's take doesn't depend on how a buy is split");
    }
}

#[test]
fn fee_schedules_stay_between_their_ends_and_only_fall() {
    let mut rng = Rng(0x5eed_0005);
    for _ in 0..cases() {
        let c = random_config(&mut rng);
        let mut last = c.base_rate(0);
        assert_eq!(last, c.p.fee_start_bps);
        for e in (0..200_000).step_by(rng.range(1, 997) as usize) {
            let r = c.base_rate(e);
            assert!(r <= last && r >= c.p.fee_end_bps && r <= c.p.fee_start_bps);
            last = r;
        }
        if c.p.fee_mode == FeeMode::Linear {
            assert_eq!(c.base_rate(c.p.fee_period), c.p.fee_end_bps);
        }
    }
}

#[test]
fn graduation_and_vesting() {
    let mut rng = Rng(0x5eed_0006);
    for _ in 0..cases() {
        let c = random_config(&mut rng);
        let mut curve = Curve::launch(0);
        assert_eq!(curve.graduate(&c, 0).unwrap_err(), Error::NotSoldOut);
        curve.trade(&c, Kind::BuyExactOut, c.sale_amount, u64::MAX, 0, false).unwrap();
        assert_eq!(curve.state, 1);
        assert_eq!(curve.trade(&c, Kind::SellExactIn, 1, 0, 0, false).unwrap_err(), Error::SoldOut);
        let fees_before = curve.creator_fees + curve.platform_fees;
        let g = curve.graduate(&c, 50).unwrap();
        assert_eq!(curve.graduate(&c, 51).unwrap_err(), Error::AlreadyGraduated);
        assert_eq!(g.pool_quote + g.migration_fee, c.threshold);
        assert_eq!(curve.creator_fees + curve.platform_fees, fees_before + g.migration_fee);
        assert_eq!(c.sale_amount + g.pool_tokens + c.p.vest_amount + g.leftover, c.p.total_supply);
        // The pool opens at the curve's closing price, to within rounding.
        let last = c.seg.last().unwrap();
        let len = last.end - if c.seg.len() > 1 { c.seg[c.seg.len() - 2].end } else { 0 };
        let closing = last.vq as f64 * last.vt as f64 / ((last.vt - len) as f64).powi(2);
        let opening = g.pool_quote as f64 / g.pool_tokens as f64;
        // pool tokens = ⌊⌊pool quote · rest / vt⌋ · rest / vq⌋: each floor
        // moves the price by at most one part in what it rounded.
        let a = (g.pool_quote as u128 * (last.vt - len) as u128 / last.vt as u128) as f64;
        assert!(a >= (1 << 20) as f64 && g.pool_tokens >= 1 << 20);
        let bound = (1.0 + 1.0 / a) * (1.0 + 1.0 / g.pool_tokens as f64) - 1.0;
        assert!(opening >= closing * (1.0 - 1e-12), "the pool never opens below the curve's closing price");
        assert!(opening / closing - 1.0 <= bound + 1e-9, "opening {opening} closing {closing} bound {bound}");
        assert!(opening / closing - 1.0 < 3e-6);
        // Vesting unlocks only after the cliff, never more than the allocation.
        let mut claimed = 0;
        let mut now = 50;
        for _ in 0..20 {
            now += rng.below(c.p.vest_cliff + c.p.vest_duration + 10);
            let v = curve.vested(&c, now);
            if now - 50 < c.p.vest_cliff {
                assert_eq!(v, 0);
            }
            curve.vest_claimed += v;
            claimed += v;
            assert!(claimed <= c.p.vest_amount);
        }
        let end = 50 + c.p.vest_cliff + c.p.vest_duration;
        curve.vest_claimed += curve.vested(&c, end.max(now));
        assert_eq!(curve.vest_claimed, c.p.vest_amount, "everything vests in the end");
    }
}

#[test]
fn the_pool_keeps_k_and_pays_no_more_fees_than_it_took() {
    let mut rng = Rng(0x5eed_0007);
    for _ in 0..cases() {
        let q = rng.wide(1 << 50) + 1_000_000;
        let b = rng.wide(1 << 55) + 1_000_000;
        let (mut pool, creator, platform) = Pool::open(q, b, rng.range(1, 1_000), rng.range(0, 10_000));
        let mut positions = vec![
            Position { shares: creator, locked: true, ..Default::default() },
            Position { shares: platform, locked: true, ..Default::default() },
            Position::default(),
            Position::default(),
        ];
        let mut vault_q = pool.quote as u128;
        for _ in 0..100 {
            let k = pool.quote as u128 * pool.base as u128;
            match rng.below(5) {
                0 => {
                    let amt = rng.wide(pool.quote);
                    if pool.buy(amt, 0).is_ok() {
                        vault_q += amt as u128;
                        assert!(pool.quote as u128 * pool.base as u128 >= k, "k never falls");
                    }
                }
                1 => {
                    let amt = rng.wide(pool.base);
                    if let Ok(out) = pool.sell(amt, 0) {
                        vault_q -= out as u128;
                        assert!(pool.quote as u128 * pool.base as u128 >= k, "k never falls");
                    }
                }
                2 => {
                    let i = rng.below(4) as usize;
                    let mut p = positions[i];
                    if let Ok(paid) = pool.claim(&mut p) {
                        positions[i] = p;
                        vault_q -= paid as u128;
                    }
                }
                3 => {
                    let i = 2 + rng.below(2) as usize;
                    let mut p = positions[i];
                    if let Ok((_, qq, _)) = pool.add(&mut p, rng.wide(pool.quote), rng.wide(pool.base), 0) {
                        positions[i] = p;
                        vault_q += qq as u128;
                    }
                }
                _ => {
                    let i = rng.below(4) as usize;
                    let mut p = positions[i];
                    let amount = rng.range(1, p.shares.max(1));
                    let r = pool.remove(&mut p, amount, 0, 0);
                    if i < 2 {
                        assert_eq!(r.unwrap_err(), Error::Locked, "locked liquidity can't leave");
                    } else if let Ok((qq, _)) = r {
                        positions[i] = p;
                        vault_q -= qq as u128;
                    }
                }
            }
            // The vault always covers the reserve and the fees owed.
            assert!(vault_q >= pool.quote as u128 + pool.fees_owed as u128);
            assert_eq!(pool.shares, positions.iter().map(|p| p.shares).sum::<u64>());
            let claimable: u128 = positions.iter().map(|p| pool.claimable(p) as u128).sum();
            assert!(claimable <= pool.fees_owed as u128, "positions can't claim more than is owed");
        }
    }
}
