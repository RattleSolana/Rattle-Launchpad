//! Stream deterministic reference-model results for the backend parity check.
//! Each row contains an identifier and decimal words. No value passes through
//! floating point, even when the budget is the largest possible u64.
use rattle_launchpad_tests::{
    gen::{random_config, Rng},
    model::{min_staked, Config, Cpmm, Curve, Kind},
};
use std::io::{self, Write};

fn row(out: &mut impl Write, tag: &str, words: &[u64]) -> io::Result<()> {
    write!(out, "{tag}")?;
    for n in words {
        write!(out, " {n}")?;
    }
    writeln!(out)
}

fn config(rng: &mut Rng) -> Config {
    let mut p = random_config(rng).p;
    p.pool_fee_bps = 0;
    p.cpmm = Some(Cpmm {
        amm_config_index: 0,
        burn_lp: rng.below(2) == 1,
    });
    p.referrer_allowlist = rng.below(2) == 1;
    if !p.base_fees {
        p.holder_share_bps = rng.range(1, 5000);
    }
    Config::new(p).unwrap()
}

fn case(out: &mut impl Write, rng: &mut Rng) -> io::Result<()> {
    let seed = rng.0;
    let c = config(rng);
    let mut sold_out = Curve::launch(0);
    sold_out.sold = c.sale_amount;
    sold_out.reserve = c.threshold;
    sold_out.state = 1;
    let g = sold_out.graduate_cpmm(&c, 100).unwrap();
    let vest_at = 100 + rng.below(12_000);
    let mut words = vec![
        seed,
        min_staked(&c),
        g.migration_fee,
        g.pool_quote,
        g.leftover,
        vest_at,
        sold_out.vested(&c, vest_at),
    ];
    // Config account layout starting at token_decimals (byte 152).
    let params = c.p.numbers();
    words.extend_from_slice(&params[..2]);
    words.extend([c.sale_amount, c.pool_tokens]);
    words.extend_from_slice(&params[2..5]);
    words.push(c.threshold);
    words.extend_from_slice(&params[5..]);
    words.push(c.seg.len() as u64);
    for s in &c.seg {
        words.extend([s.end, s.vq, s.vt, s.q0]);
    }
    row(out, "config", &words)?;

    // A synthetic trading snapshot, independent of token account balances.
    // Include exact segment boundaries, dynamic fees and both sides of the
    // minimum stake. Each quote starts from the same snapshot.
    let mut snapshot = Curve::launch(0);
    snapshot.sold = match rng.below(4) {
        0 => c.sale_amount - 1,
        1 => c.seg[rng.below(c.seg.len() as u64) as usize].end - 1,
        _ => rng.below(c.sale_amount),
    };
    snapshot.reserve = c.q(snapshot.sold);
    snapshot.vol = rng.below(1_000_001);
    let now = rng.below(150_000);
    snapshot.vol_slot = now.saturating_sub(rng.below(2_000));
    snapshot.holder_staked = (min_staked(&c) - rng.below(2)).min(snapshot.sold);
    row(
        out,
        "snapshot",
        &[
            snapshot.sold,
            snapshot.reserve,
            snapshot.vol,
            snapshot.vol_slot,
            snapshot.holder_staked,
            now,
            c.price(snapshot.sold),
            c.max_sold(snapshot.reserve),
            snapshot.rate(&c, now),
        ],
    )?;

    use Kind::*;
    for (kind, tag, limit, exact_in) in [
        (BuyExactIn, 2, c.threshold - snapshot.reserve, true),
        (BuyExactOut, 3, c.sale_amount - snapshot.sold, false),
        (SellExactIn, 4, snapshot.sold, true),
        (SellExactOut, 5, snapshot.reserve, false),
    ] {
        let loose = if exact_in { 0 } else { u64::MAX };
        let strict = u64::MAX - loose;
        let amount = rng.range(1, limit.max(1));
        for (a, b) in [
            (1, loose),
            (amount, loose),
            (amount, strict),
            (u64::MAX, loose),
        ] {
            let referral = rng.below(2) != 0;
            let mut curve = snapshot;
            let mut fields = vec![tag, a, b, u64::from(referral)];
            match curve.trade(&c, kind, a, b, now, referral) {
                Err(e) => fields.push(e as u64),
                Ok(t) => {
                    let buy = matches!(kind, BuyExactIn | BuyExactOut);
                    fields.extend([
                        t.tokens,
                        t.quote,
                        t.fee,
                        t.holder,
                        t.creator,
                        t.platform,
                        t.referral,
                        t.rate,
                        u64::from(t.fee_in_base),
                        curve.sold,
                        if buy { t.trader_buy_pays() } else { t.tokens },
                        if buy {
                            t.trader_buy_gets()
                        } else {
                            t.trader_sell_gets()
                        },
                    ]);
                }
            }
            row(out, "trade", &fields)?;
        }
    }
    Ok(())
}

fn main() -> io::Result<()> {
    let cases: u64 = std::env::args()
        .nth(1)
        .expect("case count")
        .parse()
        .unwrap();
    assert!(cases > 0);
    let mut out = io::BufWriter::new(io::stdout().lock());
    let mut rng = Rng(0x7175_6f74_6573_0001);
    for _ in 0..cases {
        case(&mut out, &mut rng)?;
    }
    out.flush()
}
