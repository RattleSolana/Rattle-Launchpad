//! Properties of the v3 reference model over random configs and random
//! trade sequences: the curve's quote is a function of tokens sold, the
//! inverse is exact, trading can't be farmed, fees add up, rates stay in
//! their caps, and the pool keeps k and pays out no more fees than it took.
//!
//! `V3_CASES` sets the number of random configs (default 300).

use rattle_launchpad_tests::gen::*;
use rattle_launchpad_tests::model::*;

fn cases() -> u64 {
    std::env::var("V3_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(300)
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
        // Base fees (configs with base_fees): taken in tokens from buys.
        let mut base_fees: u128 = 0;
        let mut base_referral: u128 = 0;
        let mut tokens_held: u128 = 0;
        for _ in 0..60 {
            now += rng.below(300);
            let kind = [Kind::BuyExactIn, Kind::BuyExactOut, Kind::SellExactIn, Kind::SellExactOut][rng.below(4) as usize];
            let rate = curve.rate(&c, now);
            assert!(rate <= c.p.fee_start_bps + c.p.dyn_max_bps, "rate within caps");
            assert!(rate >= c.p.fee_end_bps);
            let (a, b) = match kind {
                Kind::BuyExactIn => (rng.wide(c.threshold.max(2) * 2), 0),
                Kind::BuyExactOut => (rng.wide((c.sale_amount - curve.sold).max(1)), u64::MAX),
                // Traders hold the tokens sold less the base fees (those are owed to the creator and platform).
                Kind::SellExactIn => (rng.wide((tokens_held as u64).max(1)), 0),
                Kind::SellExactOut => (rng.wide(curve.reserve.max(1)), u64::MAX),
            };
            let with_ref = rng.below(2) == 0;
            let before = curve;
            match curve.trade(&c, kind, a, b, now, with_ref) {
                // A sell of more than the traders hold: the token program would refuse it.
                Ok(t) if !matches!(kind, Kind::BuyExactIn | Kind::BuyExactOut) && t.tokens as u128 > tokens_held => curve = before,
                Ok(t) => {
                    assert_eq!(t.holder + t.creator + t.referral + t.platform, t.fee, "fees add up");
                    assert!(t.tokens > 0 && (t.quote > 0 || curve.state == 1), "only the last buy may be free");
                    match kind {
                        Kind::BuyExactIn | Kind::BuyExactOut => {
                            assert_eq!(t.fee_in_base, c.p.base_fees, "buys pay fees in tokens exactly on base-fee configs");
                            paid_in += t.trader_buy_pays() as u128;
                            tokens_held += t.trader_buy_gets() as u128;
                            assert_eq!(curve.sold, before.sold + t.tokens);
                            if kind == Kind::BuyExactIn {
                                assert!(t.trader_buy_pays() <= a, "an exact-in buy pays at most its budget");
                            } else {
                                assert_eq!(t.trader_buy_gets(), a, "an exact-out buy gets exactly what it asked");
                            }
                            if t.fee_in_base {
                                // At least the rate, in tokens, on what the curve sold.
                                assert!(t.fee as u128 * BPS as u128 >= t.tokens as u128 * t.rate as u128);
                                assert_eq!(t.trader_buy_pays(), t.quote, "no quote fee on a base-fee buy");
                            }
                        }
                        _ => {
                            assert!(!t.fee_in_base, "sells always pay in the quote");
                            paid_out += t.trader_sell_gets() as u128;
                            tokens_held -= t.tokens as u128;
                            assert_eq!(curve.sold, before.sold - t.tokens);
                            if kind == Kind::SellExactOut {
                                assert!(t.trader_sell_gets() >= a, "an exact-out sell gets at least what it asked");
                            } else {
                                assert_eq!(t.tokens, a);
                            }
                        }
                    }
                    if t.fee_in_base {
                        base_fees += t.fee as u128;
                        base_referral += t.referral as u128;
                    } else {
                        fees += t.fee as u128;
                        referral += t.referral as u128;
                    }
                }
                Err(_) => assert_eq!(curve, before, "a failed trade changes nothing"),
            }
            assert_eq!(curve.reserve, c.q(curve.sold), "R = Q(s) after every trade");
            assert!(curve.sold <= c.sale_amount);
            // What traders put in = the curve's reserve + every fee taken.
            assert_eq!(paid_in - paid_out, curve.reserve as u128 + fees, "{kind:?} {a} {b} {before:?} -> {curve:?} {:?}", c.seg);
            assert_eq!(curve.creator_fees as u128 + curve.platform_fees as u128 + referral, fees);
            // Every token sold is held by a trader or is a base fee: owed, or paid to a referrer.
            assert_eq!(curve.creator_base_fees as u128 + curve.platform_base_fees as u128 + base_referral, base_fees);
            assert_eq!(tokens_held + base_fees, curve.sold as u128, "tokens out = tokens sold");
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
        // Exact-out buys sell exactly `a` here: quote fees (base fees have their own checks).
        let mut c = random_config(&mut rng);
        c.p.base_fees = false;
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
        // Exact-out buys sell exactly `a` here: quote fees (base fees have their own checks).
        let mut c = random_config(&mut rng);
        c.p.base_fees = false;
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
        // Exact-out buys sell exactly `a` here: quote fees (base fees have their own checks).
        let mut c = random_config(&mut rng);
        c.p.base_fees = false;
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
        let mut positions = [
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

/// LP tokens (pool instructions 5–9): LP supply is always the pool's
/// shares, staked LP is exactly what positions hold, the fees claimable plus
/// those unstaked LP will sweep never exceed the fees owed, and no LP
/// instruction lowers what a share of the reserves is worth.
#[test]
fn lp_tokens_keep_the_books() {
    let mut rng = Rng(0x5eed_000b);
    let mut done = [0u64; 5]; // adds, removes, stakes, unstakes, sweeps that moved fees
    for _ in 0..cases() {
        let q = rng.wide(1 << 50) + 1_000_000;
        let b = rng.wide(1 << 55) + 1_000_000;
        let (mut pool, creator, platform) = Pool::open(q, b, rng.range(1, 1_000), rng.range(0, 10_000));
        let mut positions = vec![
            Position { shares: creator, locked: true, ..Default::default() },
            Position { shares: platform, locked: true, ..Default::default() },
        ];
        // Some trading before LP is enabled.
        for _ in 0..rng.below(5) {
            let _ = pool.buy(rng.wide(pool.quote), 0);
        }
        let mut lp = pool.enable_lp();
        assert_eq!(lp.staked, pool.shares, "enabling stakes every share");
        positions.extend([Position::default(); 3]);
        let mut held = [0u64; 3]; // unstaked LP of three holders
        let mut vault_q = pool.quote as u128 + pool.fees_owed as u128;
        for _ in 0..150 {
            let before = pool.clone();
            let k = pool.quote as u128 * pool.base as u128;
            let h = rng.below(3) as usize;
            let lp_op = match rng.below(8) {
                0 => {
                    let amt = rng.wide(pool.quote);
                    if pool.buy_lp(&mut lp, amt, 0).is_ok() {
                        vault_q += amt as u128;
                    }
                    false
                }
                1 => {
                    let amt = rng.wide(pool.base);
                    if let Ok(out) = pool.sell_lp(&mut lp, amt, 0) {
                        vault_q -= out as u128;
                    }
                    false
                }
                2 => {
                    let i = rng.below(5) as usize;
                    let mut p = positions[i];
                    if let Ok(paid) = pool.claim(&mut p) {
                        positions[i] = p;
                        vault_q -= paid as u128;
                    }
                    false
                }
                3 => {
                    let (mq, mb) = (rng.wide(pool.quote), rng.wide(pool.base));
                    if let Ok((minted, qq, bb)) = pool.add_lp(&mut lp, mq, mb, 0) {
                        assert!(qq <= mq && bb <= mb);
                        held[h] += minted;
                        done[0] += 1;
                        vault_q += qq as u128;
                        // Taking it straight back returns no more than was put in.
                        let (mut p2, mut l2) = (pool.clone(), lp);
                        let (bq, bb2) = p2.remove_lp(&mut l2, minted, 0, 0).unwrap();
                        assert!(bq <= qq && bb2 <= bb, "an add and a remove extract nothing");
                    }
                    true
                }
                4 => {
                    let amount = rng.range(0, held[h]);
                    if let Ok((qq, _)) = pool.remove_lp(&mut lp, amount, 0, 0) {
                        held[h] -= amount;
                        vault_q -= qq as u128;
                        done[1] += 1;
                    } else {
                        assert!(amount == 0, "a holder can always burn their LP");
                    }
                    true
                }
                5 => {
                    let amount = rng.range(0, held[h]);
                    let mut p = positions[2 + h];
                    if pool.stake(&mut lp, &mut p, amount).is_ok() {
                        positions[2 + h] = p;
                        held[h] -= amount;
                        done[2] += 1;
                    }
                    true
                }
                6 => {
                    let mut p = positions[2 + h];
                    let amount = rng.range(0, p.shares);
                    if pool.unstake(&mut lp, &mut p, amount).is_ok() {
                        positions[2 + h] = p;
                        held[h] += amount;
                        done[3] += 1;
                    }
                    true
                }
                _ => {
                    // Locked positions can't unstake or take more.
                    let i = rng.below(2) as usize;
                    let mut p = positions[i];
                    assert_eq!(pool.unstake(&mut lp, &mut p, 1), Err(Error::Locked));
                    assert_eq!(pool.stake(&mut lp, &mut p, 1), Err(Error::Locked));
                    false
                }
            };
            // Swaps sweep as they go (L-1): nothing is left for an LP
            // instruction to move the price with.
            assert_eq!(pool.unstaked_fees(&lp), 0, "no fees wait to be swept");
            // (count swaps that swept something: fees taken while LP was unstaked)
            if !lp_op && pool.acc > before.acc && held.iter().sum::<u64>() > 0 {
                done[4] += 1;
            }
            if lp_op {
                // A share of the reserves is worth no less afterwards.
                assert!(pool.quote as u128 * before.shares as u128 >= before.quote as u128 * pool.shares as u128);
                assert!(pool.base as u128 * before.shares as u128 >= before.base as u128 * pool.shares as u128);
            } else {
                assert!(pool.quote as u128 * pool.base as u128 >= k, "k never falls");
            }
            assert_eq!(pool.shares, lp.staked + held.iter().sum::<u64>(), "LP supply is the pool's shares");
            assert_eq!(lp.staked, positions.iter().map(|p| p.shares).sum::<u64>(), "staked LP is what positions hold");
            assert!(vault_q >= pool.quote as u128 + pool.fees_owed as u128);
            let claimable: u128 = positions.iter().map(|p| pool.claimable(p) as u128).sum();
            assert!(claimable + pool.unstaked_fees(&lp) as u128 <= pool.fees_owed as u128, "fees owed cover every claim");
            assert!(positions[0].shares == creator && positions[1].shares == platform, "locked liquidity stays");
        }
    }
    assert!(done.iter().all(|&n| n > 0), "every LP operation ran: {done:?}");
}

// ------------------------------------------------------------ holder rewards

/// A random config with a holder share (quote fees only).
fn holder_config(rng: &mut Rng) -> Config {
    loop {
        let mut p = random_config(rng).p;
        p.base_fees = false;
        p.holder_share_bps = rng.range(1, 5_000);
        if let Ok(c) = Config::new(p) {
            return c;
        }
    }
}

#[test]
fn holder_share_configs_are_checked() {
    let mut rng = Rng(0x5eed_0101);
    let c = holder_config(&mut rng);
    let ok = |p: ConfigParams| Config::new(p).is_ok();
    assert!(ok(ConfigParams { holder_share_bps: 5_000, ..c.p.clone() }));
    assert!(!ok(ConfigParams { holder_share_bps: 5_001, ..c.p.clone() }), "at most 50%");
    assert!(!ok(ConfigParams { base_fees: true, ..c.p.clone() }), "not with fees in tokens");
    assert_eq!(c.p.numbers()[10] >> HOLDER_SHARE_SHIFT, c.p.holder_share_bps, "carried in fee_mode's bits 16–31");
}

/// Below the minimum (active) stake, or with no share, a trade splits exactly as without
/// holder rewards; with a stake, the holder share comes first and the
/// rest splits as before.
#[test]
fn the_split_is_unchanged_without_stakers() {
    let mut rng = Rng(0x5eed_0102);
    for _ in 0..cases() {
        let c = holder_config(&mut rng);
        let plain = Config::new(ConfigParams { holder_share_bps: 0, ..c.p.clone() }).unwrap();
        let (mut a, mut b) = (Curve::launch(0), Curve::launch(0));
        let mut h = Holder::default();
        // A stake just under the minimum takes nothing, active or not; the
        // minimum scales with the sale (review H-2).
        let min = min_staked(&c);
        assert!(min >= MIN_STAKED && min >= c.sale_amount / 1000);
        a.holder_stake(&c, &mut h, min - 1, 0).unwrap();
        b.holder_inactive = min - 1;
        if rng.below(2) == 0 {
            assert!(a.holder_settle(&mut h, HOLDER_ACTIVATION_SLOTS));
            (b.holder_staked, b.holder_inactive) = (min - 1, 0);
        }
        for i in 0..20 {
            let amount = rng.wide(c.threshold / 10 + 1);
            let r = rng.below(2) == 0;
            let (ta, tb) = (a.trade(&c, Kind::BuyExactIn, amount, 0, i * 10, r), b.trade(&plain, Kind::BuyExactIn, amount, 0, i * 10, r));
            assert_eq!(ta, tb, "no share below the minimum");
            if ta.is_err() {
                continue;
            }
            assert_eq!(a.holder_fees, 0);
        }
        // With enough staked, the share is taken first.
        let mut a = Curve::launch(0);
        let mut h = Holder::default();
        a.holder_stake(&c, &mut h, min_staked(&c), 0).unwrap();
        assert!(a.holder_settle(&mut h, HOLDER_ACTIVATION_SLOTS));
        if let Ok(t) = a.trade(&c, Kind::BuyExactIn, c.threshold / 3 + 1, 0, 5, true) {
            let part = |x: u64, bps: u64| (x as u128 * bps as u128 / BPS as u128) as u64;
            assert_eq!(t.holder, part(t.fee, c.p.holder_share_bps));
            let rest = t.fee - t.holder;
            assert_eq!(t.creator, part(rest, c.p.creator_share_bps));
            assert_eq!(t.referral, part(rest - t.creator, c.p.referral_share_bps));
            assert_eq!(t.holder + t.creator + t.referral + t.platform, t.fee);
            assert_eq!(a.holder_fees, t.holder);
        }
    }
}

/// Random trades, stakes, unstakes and claims by a few holders: the
/// stakers are never owed more than the curve holds for them, what they
/// are owed is everything taken for them less dust bounded by the number of
/// steps, the staked total is the sum of the positions, and the quote vault
/// holds exactly the reserve and every fee owed.
#[test]
fn holder_rewards_keep_the_books() {
    let mut rng = Rng(0x5eed_0103);
    let mut ops = [0u64; 7];
    for _ in 0..cases() {
        let c = holder_config(&mut rng);
        let mut curve = Curve::launch(0);
        let mut now = 0;
        const N: usize = 3;
        let mut hs = [Holder::default(); N];
        let mut wallet = [0u64; N];
        let mut taken: u128 = 0; // every holder share
        let mut paid: u128 = 0; // every claim
        let mut vault: u128 = 0; // the quote vault
        let mut steps: u128 = 0;
        for _ in 0..80 {
            now += rng.below(100);
            let i = rng.below(N as u64) as usize;
            let before = (curve, hs[i]);
            match rng.below(6) {
                0 | 1 => {
                    // Holder i (or, half the time, an outsider) buys.
                    let amount = rng.wide(c.threshold / 8 + 1);
                    if let Ok(t) = curve.trade(&c, Kind::BuyExactIn, amount, 0, now, rng.below(2) == 0) {
                        if rng.below(2) == 0 {
                            wallet[i] += t.tokens;
                        }
                        vault += (t.quote + t.fee - t.referral) as u128;
                        taken += t.holder as u128;
                        ops[0] += 1;
                    }
                }
                2 => {
                    let amount = rng.wide(wallet[i].max(1)).min(wallet[i]);
                    if amount > 0 {
                        if let Ok(t) = curve.trade(&c, Kind::SellExactIn, amount, 0, now, false) {
                            wallet[i] -= t.tokens;
                            vault -= (t.quote - t.fee) as u128;
                            taken += t.holder as u128;
                            ops[1] += 1;
                        }
                    }
                }
                3 => {
                    let amount = rng.wide(wallet[i].max(1)).min(wallet[i]);
                    match curve.holder_stake(&c, &mut hs[i], amount, now) {
                        Ok(()) => {
                            wallet[i] -= amount;
                            assert_eq!(hs[i].unlock_slot, now + HOLDER_LOCK_SLOTS);
                            assert_eq!(hs[i].activate_slot, now + HOLDER_ACTIVATION_SLOTS);
                            assert!(hs[i].inactive >= amount, "a new stake waits");
                            ops[2] += 1;
                        }
                        Err(_) => assert_eq!((curve, hs[i]), before, "a refused stake changes nothing"),
                    }
                }
                4 => {
                    let all = hs[i].staked + hs[i].inactive;
                    let amount = rng.wide(all.max(1)).min(all);
                    match curve.holder_unstake(&mut hs[i], amount, now) {
                        Ok(()) => {
                            wallet[i] += amount;
                            assert!(now >= before.1.unlock_slot, "not before the lock");
                            ops[3] += 1;
                        }
                        Err(e) => {
                            assert_eq!((curve, hs[i]), before, "a refused unstake changes nothing");
                            if amount > 0 && amount <= all && now < hs[i].unlock_slot {
                                assert_eq!(e, Error::Locked);
                            }
                        }
                    }
                }
                _ => match curve.holder_claim(&mut hs[i], now) {
                    Ok(x) => {
                        assert_eq!(x, before.0.holder_claimable(&before.1), "pays what was claimable");
                        assert_eq!(hs[i].pending, 0);
                        paid += x as u128;
                        vault -= x as u128;
                        if x > 0 {
                            ops[4] += 1;
                        } else {
                            assert!(before.1.inactive > 0 && hs[i].inactive == 0, "a claim of nothing activates");
                            ops[6] += 1;
                        }
                    }
                    Err(e) => {
                        assert_eq!(e, Error::NothingToClaim);
                        assert_eq!((curve, hs[i]), before, "a refused claim changes nothing");
                        ops[5] += 1;
                    }
                },
            }
            steps += 1;
            let owed: u128 = hs.iter().map(|h| curve.holder_claimable(h) as u128).sum();
            assert_eq!(curve.holder_fees as u128, taken - paid, "holder_fees is everything taken less everything paid");
            assert!(owed <= curve.holder_fees as u128, "stakers are owed no more than the curve holds for them");
            assert!(curve.holder_fees as u128 - owed <= steps, "the rounding dust is at most one unit a step");
            assert_eq!(hs.iter().map(|h| h.staked).sum::<u64>(), curve.holder_staked);
            assert_eq!(hs.iter().map(|h| h.inactive).sum::<u64>(), curve.holder_inactive);
            for h in &hs {
                assert!(h.inactive == 0 || h.activate_slot <= h.unlock_slot, "the lock outlasts the wait");
            }
            assert_eq!(vault, curve.quote_owed(), "the quote vault holds the reserve and every fee owed");
        }
    }
    assert!(ops.iter().all(|&n| n > 0), "every operation ran: {ops:?}");
}

/// Rewards follow stake: two stakers of a and 2a through the same trades
/// earn in the ratio 1:2 (within rounding); a stake made after a trade
/// earns nothing from it, nor from trades before it is active (review
/// H-1); and together they get all that was taken, less dust.
#[test]
fn holder_rewards_are_proportional_and_start_at_the_stake() {
    let mut rng = Rng(0x5eed_0104);
    let mut checked = [0u64; 2];
    for _ in 0..cases() {
        let c = holder_config(&mut rng);
        let mut curve = Curve::launch(0);
        let (mut h1, mut h2, mut late) = (Holder::default(), Holder::default(), Holder::default());
        let a = rng.range(MIN_STAKED, (c.sale_amount / 8).max(MIN_STAKED + 1));
        curve.holder_stake(&c, &mut h1, a, 0).unwrap();
        curve.holder_stake(&c, &mut h2, 2 * a, 0).unwrap();
        curve.holder_settle(&mut h1, HOLDER_ACTIVATION_SLOTS);
        curve.holder_settle(&mut h2, HOLDER_ACTIVATION_SLOTS);
        let mut taken = 0u64;
        let mut n = 0u64;
        for k in 0..30 {
            let kind = if k % 3 == 2 { Kind::SellExactIn } else { Kind::BuyExactIn };
            let amount = if kind == Kind::BuyExactIn { rng.wide(c.threshold / 40 + 1) } else { rng.wide(curve.sold / 4 + 1) };
            if let Ok(t) = curve.trade(&c, kind, amount, 0, HOLDER_ACTIVATION_SLOTS + k, false) {
                taken += t.holder;
                n += 1;
            }
        }
        // The late staker joins after every trade so far.
        let t0 = HOLDER_ACTIVATION_SLOTS + 30;
        curve.holder_stake(&c, &mut late, a, t0).ok();
        let (x1, x2) = (curve.holder_claimable(&h1), curve.holder_claimable(&h2));
        assert!(x2.abs_diff(2 * x1) <= 2 * n + 2, "1:2 within rounding: {x1} {x2} over {n} trades");
        if x1 > 0 {
            checked[0] += 1;
        }
        assert!(x1 + x2 <= taken && taken - (x1 + x2) <= n + 2, "all taken, less dust (under one a trade, one a position): {x1} + {x2} of {taken}");
        assert_eq!(curve.holder_claimable(&late), 0, "a later stake earns nothing from earlier trades");
        if curve.state == 0 {
            // Before it is active: nothing for the late staker, all to the others.
            let (y1, y2) = (x1, x2);
            if let Ok(t) = curve.trade(&c, Kind::BuyExactIn, c.threshold / 80 + 1, 0, t0, false) {
                assert_eq!(curve.holder_claimable(&late), 0, "an inactive stake earns nothing");
                let more = curve.holder_claimable(&h1) + curve.holder_claimable(&h2) - y1 - y2;
                assert!(more.abs_diff(t.holder) <= 2, "the active stakers get it all (two roundings): {more} of {}", t.holder);
            }
            curve.holder_settle(&mut late, t0 + HOLDER_ACTIVATION_SLOTS);
        }
        if curve.state == 0 {
            if let Ok(t) = curve.trade(&c, Kind::BuyExactIn, c.threshold / 40 + 1, 0, t0 + HOLDER_ACTIVATION_SLOTS, false) {
                if t.holder > 0 {
                    let got = curve.holder_claimable(&late);
                    let fair = (t.holder as u128 * a as u128 / (4 * a) as u128) as u64;
                    assert!(fair.abs_diff(got) <= 1, "a quarter of the next trade's share: {got} vs {fair}");
                    checked[1] += 1;
                }
            }
        }
    }
    assert!(checked.iter().all(|&n| n > cases() / 4), "both checks ran often: {checked:?}");
}

/// A valid curve can sell fewer than four raw units. Use the actual fill
/// as the upper bound for the stake even when a quarter of the sale is zero.
#[test]
fn a_one_unit_fill_can_be_staked_on_a_three_unit_sale() {
    let mut rng = Rng(0x3678_9f32_4239_c0cf);
    let c = holder_config(&mut rng);
    assert_eq!(c.sale_amount, 3);
    let mut curve = Curve::launch(0);
    let mut position = Holder::default();
    let t = curve
        .trade(&c, Kind::BuyExactIn, c.threshold / 20 + 1, 0, 2, false)
        .unwrap();
    assert_eq!(t.trader_buy_gets(), 1);
    curve
        .holder_stake(&c, &mut position, rng.wide(t.trader_buy_gets()), 2)
        .unwrap();
    assert_eq!(position.inactive, 1);
    assert_eq!(
        curve.holder_claim(&mut position, 2 + HOLDER_ACTIVATION_SLOTS),
        Ok(0)
    );
    assert_eq!(curve.holder_staked, 1);
    assert!(curve.holder_staked < min_staked(&c));
}

/// Review H-1: staking just before a large trade and claiming right after,
/// in one slot (one transaction or bundle), earns nothing from that trade;
/// the stake earns only once active, and from then on.
#[test]
fn a_stake_earns_nothing_before_it_is_active() {
    let mut rng = Rng(0x5eed_0105);
    let mut checked = 0;
    for _ in 0..cases() {
        let c = holder_config(&mut rng);
        let mut curve = Curve::launch(0);
        let (mut passive, mut jit) = (Holder::default(), Holder::default());
        let a = rng.range(min_staked(&c), (c.sale_amount / 8).max(min_staked(&c) + 1));
        curve.holder_stake(&c, &mut passive, a, 0).unwrap();
        let s = HOLDER_ACTIVATION_SLOTS + rng.below(50);
        // The passive staker activates (by a claim of nothing).
        assert_eq!(curve.holder_claim(&mut passive, s), Ok(0));
        let Ok(t) = curve.trade(&c, Kind::BuyExactIn, c.threshold / 20 + 1, 0, s, false) else { continue };
        let amount = rng.wide(t.trader_buy_gets());
        let Ok(_) = curve.holder_stake(&c, &mut jit, amount, s) else { continue };
        let Ok(t2) = curve.trade(&c, Kind::BuyExactIn, c.threshold / 3, 0, s, false) else { continue };
        for later in [s, s + HOLDER_ACTIVATION_SLOTS - 1] {
            let mut j = jit;
            assert_eq!({ let mut cc = curve; cc.holder_claim(&mut j, later) }, Err(Error::NothingToClaim), "nothing to claim before the stake is active");
        }
        let got = curve.holder_claimable(&passive);
        assert!((t.holder + t2.holder).abs_diff(got) <= 2, "the passive staker gets the whole share: {got} of {}", t.holder + t2.holder);
        assert_eq!(curve.holder_claim(&mut jit, s + HOLDER_ACTIVATION_SLOTS), Ok(0), "activated, with nothing earned");
        assert_eq!(jit.inactive, 0);
        checked += 1;
    }
    assert!(checked > cases() / 4, "ran often: {checked}");
}

/// A config graduates one way: CPMM configs (pool fee 0) with
/// graduate_cpmm, others (pool fee 1..=1,000) with graduate; the amounts
/// are the same either way.
#[test]
fn cpmm_graduation_moves_the_own_pool_amounts() {
    let mut rng = Rng(0x5eed_00c1);
    for _ in 0..cases() {
        let own = random_config(&mut rng);
        let mut p = own.p.clone();
        p.cpmm = Some(Cpmm { amm_config_index: rng.below(1 << 16) as u16, burn_lp: rng.below(2) == 0 });
        assert_eq!(Config::new(p.clone()).unwrap_err(), Error::BadParams, "CPMM with a pool v3 fee");
        p.pool_fee_bps = 0;
        let cpmm = Config::new(p).unwrap();
        let mut q = own.p.clone();
        q.pool_fee_bps = 0;
        assert_eq!(Config::new(q).unwrap_err(), Error::BadParams, "pool v3 without a fee");
        assert_eq!((cpmm.sale_amount, cpmm.threshold, cpmm.pool_tokens), (own.sale_amount, own.threshold, own.pool_tokens));
        let mut a = Curve::launch(0);
        a.state = 1;
        let mut b = a;
        assert_eq!(a.clone().graduate(&cpmm, 5).unwrap_err(), Error::WrongConfig);
        assert_eq!(b.clone().graduate_cpmm(&own, 5).unwrap_err(), Error::WrongConfig);
        assert_eq!(a.graduate(&own, 5).unwrap(), b.graduate_cpmm(&cpmm, 5).unwrap());
        assert_eq!((a.creator_fees, a.platform_fees, a.state), (b.creator_fees, b.platform_fees, b.state));
        assert_eq!(b.graduate_cpmm(&cpmm, 6).unwrap_err(), Error::AlreadyGraduated);
    }
}

/// CPMM's creator fee is booked whole: creator + platform = what came in,
/// in each token, the creator's part `lp_creator_bps` rounded down.
#[test]
fn cpmm_fees_are_booked_whole() {
    let mut rng = Rng(0x5eed_00c2);
    for _ in 0..cases() {
        let mut p = random_config(&mut rng).p;
        p.pool_fee_bps = 0;
        p.cpmm = Some(Cpmm { amm_config_index: 0, burn_lp: false });
        let c = Config::new(p).unwrap();
        let mut curve = Curve::launch(0);
        assert_eq!(curve.book_cpmm_fees(&c, 1, 1).unwrap_err(), Error::NotGraduated);
        curve.state = 1;
        curve.graduate_cpmm(&c, 0).unwrap();
        assert_eq!(curve.book_cpmm_fees(&c, 0, 0).unwrap_err(), Error::NothingToClaim);
        let before = curve;
        let (base, quote) = (rng.wide(1 << 60), rng.wide(1 << 60));
        curve.book_cpmm_fees(&c, base, quote).unwrap();
        let (cq, pq) = (curve.creator_fees - before.creator_fees, curve.platform_fees - before.platform_fees);
        let (cb, pb) = (curve.creator_base_fees - before.creator_base_fees, curve.platform_base_fees - before.platform_base_fees);
        assert_eq!((cq + pq, cb + pb), (quote, base));
        assert_eq!(cq, (quote as u128 * c.p.lp_creator_bps as u128 / 10_000) as u64);
        assert_eq!(cb, (base as u128 * c.p.lp_creator_bps as u128 / 10_000) as u64);
    }
}

/// Review M-1: a CPMM launch may graduate into pool v3 exactly from
/// CPMM_FALLBACK_SLOTS after it sold out, with the same amounts.
#[test]
fn cpmm_launches_fall_back_to_pool_v3_after_the_wait() {
    let mut rng = Rng(0x5eed_00c3);
    for _ in 0..cases() {
        let mut c = random_config(&mut rng);
        c.p.base_fees = false;
        c.p.pool_fee_bps = 0;
        c.p.cpmm = Some(Cpmm { amm_config_index: 0, burn_lp: false });
        let c = Config::new(c.p).unwrap();
        let mut curve = Curve::launch(0);
        let sold_at = rng.range(1, 1 << 40);
        curve.trade(&c, Kind::BuyExactOut, c.sale_amount, u64::MAX, sold_at, false).unwrap();
        assert_eq!((curve.state, curve.sold_out_slot), (1, sold_at));
        assert_eq!(curve.clone().graduate(&c, sold_at + CPMM_FALLBACK_SLOTS - 1).unwrap_err(), Error::WrongConfig);
        let via_cpmm = curve.clone().graduate_cpmm(&c, sold_at).unwrap();
        assert_eq!(curve.graduate(&c, sold_at + CPMM_FALLBACK_SLOTS).unwrap(), via_cpmm);
    }
}

/// Token-2022 launches (design): the config bit, and the mint's size agrees
/// with what Token-2022 itself allocates (tests/v3_token2022.rs measures it).
#[test]
fn token_2022_configs_encode_and_size_their_mint() {
    let mut rng = Rng(0x5eed_0c22);
    for _ in 0..cases() {
        let mut p = random_config(&mut rng).p;
        let plain = p.numbers()[10];
        p.token_2022 = true;
        assert_eq!(p.numbers()[10], plain | TOKEN_2022, "bit 8 of fee_mode");
        assert!(Config::new(p).is_ok(), "allowed with any other option");
    }
    for (n, s, u) in [(0, 0, 0), (32, 10, 200), (11, 5, 26)] {
        let (name, symbol, uri) = ("n".repeat(n), "s".repeat(s), "u".repeat(u));
        assert_eq!(token_2022_mint_size(&name, &symbol, &uri) as usize, rattle_launchpad_tests::token2022::mint_size(&name, &symbol, &uri));
    }
    assert_eq!((token_2022_mint_size("", "", ""), token_2022_mint_size(&"n".repeat(32), &"s".repeat(10), &"u".repeat(200))), (318, 560));
}
