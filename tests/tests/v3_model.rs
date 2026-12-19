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
                    assert_eq!(t.creator + t.referral + t.platform, t.fee, "fees add up");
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
