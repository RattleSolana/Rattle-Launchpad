//! The reference model of launchpad v3 and its pool (docs/SPEC-v3.md): the
//! maths and the state machine, in plain Rust with u128, written from the
//! specification and independently of the Rattle programs. The VM tests
//! check the programs against it, step by step.

pub const BPS: u64 = 10_000;
pub const MAX_SEGMENTS: usize = 16;

/// Errors the programs return, by code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    BadParams = 18,
    ZeroAmount = 12,
    Slippage = 13,
    SoldOut = 14,
    NotSoldOut = 24,
    AlreadyGraduated = 25,
    /// The launch's config graduates the other way (own pool or CPMM).
    WrongConfig = 19,
    NotGraduated = 27,
    NothingToClaim = 28,
    Locked = 29,
    /// Checked arithmetic aborted the program (no custom error code).
    Overflow = 0,
}

pub type Result<T> = std::result::Result<T, Error>;

pub fn ceil_div(a: u128, b: u128) -> u128 {
    a.div_ceil(b)
}

fn bps_up(amount: u64, bps: u64) -> u64 {
    ceil_div(amount as u128 * bps as u128, BPS as u128) as u64
}

fn bps_down(amount: u64, bps: u64) -> u64 {
    (amount as u128 * bps as u128 / BPS as u128) as u64
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Segment {
    /// Cumulative tokens sold at the segment's end.
    pub end: u64,
    pub vq: u64,
    pub vt: u64,
    /// The curve's quote at the segment's start (computed).
    pub q0: u64,
}

/// `fee_mode`'s bit for base fees.
pub const BASE_FEES: u64 = 16;
pub const REFERRER_ALLOWLIST: u64 = 32;
/// Holder rewards (docs/SPEC-v3.md): `holder_share_bps` is `fee_mode`'s
/// bits 16–31; no share is taken while fewer than `min_staked` tokens are
/// staked (active); a stake earns only once active, HOLDER_ACTIVATION_SLOTS
/// after it (review H-1), and locks the position's tokens for
/// HOLDER_LOCK_SLOTS.
pub const HOLDER_SHARE_SHIFT: u64 = 16;
pub const MIN_STAKED: u64 = 1 << 20;
/// The minimum active stake, relative to the sale (review H-2): 0.1%.
pub const MIN_STAKE_BPS: u64 = 10;
pub const HOLDER_ACTIVATION_SLOTS: u64 = 2;
pub const HOLDER_LOCK_SLOTS: u64 = 150;

/// No holder share is taken while fewer tokens than this are staked and active.
pub fn min_staked(c: &Config) -> u64 {
    MIN_STAKED.max(bps_down(c.sale_amount, MIN_STAKE_BPS))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeeMode {
    Fixed = 0,
    Linear = 1,
    Exponential = 2,
}

/// What a platform chooses when it creates a config.
#[derive(Clone, Debug)]
pub struct ConfigParams {
    pub token_decimals: u64,
    pub total_supply: u64,
    pub vest_amount: u64,
    pub vest_cliff: u64,
    pub vest_duration: u64,
    pub migration_fee_bps: u64,
    pub migration_creator_bps: u64,
    pub lp_creator_bps: u64,
    pub pool_fee_bps: u64,
    pub metadata_policy: u64,
    pub fee_mode: FeeMode,
    /// Buys pay their fee in the tokens bought, so fees accrue in both
    /// tokens (sells pay in the quote either way). Bit 4 of `fee_mode`.
    pub base_fees: bool,
    /// Only allowed referrers (pay no one else).
    pub referrer_allowlist: bool,
    /// The share of each curve fee for stakers of the launched token.
    pub holder_share_bps: u64,
    pub fee_start_bps: u64,
    pub fee_end_bps: u64,
    pub fee_period: u64,
    pub fee_reduction_bps: u64,
    pub dyn_max_bps: u64,
    pub dyn_factor: u64,
    pub dyn_half_life: u64,
    pub creator_share_bps: u64,
    pub referral_share_bps: u64,
    /// `(end, vq, vt)` for each segment.
    pub segments: Vec<(u64, u64, u64)>,
    /// Graduate into Raydium's CPMM on this AmmConfig instead of pool v3
    /// (`pool_fee_bps` must then be 0).
    pub cpmm: Option<Cpmm>,
    /// Launch the tokens as Token-2022 mints, their metadata in the mint
    /// (SPEC-v3, Token-2022 launch tokens; design, the program not yet).
    pub token_2022: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cpmm {
    pub amm_config_index: u16,
    /// Burn the LP tokens instead of keeping them locked.
    pub burn_lp: bool,
}

pub const GRADUATE_CPMM: u64 = 64;
pub const TOKEN_2022: u64 = 256;

/// A Token-2022 launch mint's size: the mint padded to an account's 165
/// bytes, the account-type byte, the metadata pointer (4 + 64) and the
/// metadata (4 + 32 + 32 + three length-prefixed strings + an empty list).
pub fn token_2022_mint_size(name: &str, symbol: &str, uri: &str) -> u64 {
    (318 + name.len() + symbol.len() + uri.len()) as u64
}
pub const BURN_LP: u64 = 128;
pub const CPMM_INDEX_SHIFT: u64 = 32;
/// Slots a CPMM launch waits sold out before it may graduate into pool v3 (review M-1).
pub const CPMM_FALLBACK_SLOTS: u64 = 216_000;
/// The longest vesting cliff, vesting duration and fee period, in slots.
pub const MAX_TERM_SLOTS: u64 = 788_400_000;
/// The longest volatility half-life, in slots.
pub const MAX_HALF_LIFE_SLOTS: u64 = 216_000;
/// Pool v3's fee for a config without one (a CPMM config's fallback).
pub const FALLBACK_POOL_FEE_BPS: u64 = 25;

impl ConfigParams {
    /// The 20 numbers of create_config, in order, before the segments.
    pub fn numbers(&self) -> [u64; 20] {
        [
            self.token_decimals,
            self.total_supply,
            self.vest_amount,
            self.vest_cliff,
            self.vest_duration,
            self.migration_fee_bps,
            self.migration_creator_bps,
            self.lp_creator_bps,
            self.pool_fee_bps,
            self.metadata_policy,
            self.fee_mode as u64
                | if self.base_fees { BASE_FEES } else { 0 }
                | if self.referrer_allowlist { REFERRER_ALLOWLIST } else { 0 }
                | self.holder_share_bps << HOLDER_SHARE_SHIFT
                | if self.token_2022 { TOKEN_2022 } else { 0 }
                | match self.cpmm {
                    None => 0,
                    Some(m) => GRADUATE_CPMM | if m.burn_lp { BURN_LP } else { 0 } | (m.amm_config_index as u64) << CPMM_INDEX_SHIFT,
                },
            self.fee_start_bps,
            self.fee_end_bps,
            self.fee_period,
            self.fee_reduction_bps,
            self.dyn_max_bps,
            self.dyn_factor,
            self.dyn_half_life,
            self.creator_share_bps,
            self.referral_share_bps,
        ]
    }
}

/// A validated config with its computed fields.
#[derive(Clone, Debug)]
pub struct Config {
    pub p: ConfigParams,
    pub seg: Vec<Segment>,
    pub sale_amount: u64,
    pub threshold: u64,
    pub pool_tokens: u64,
}

/// `⌈vq · o / (vt − o)⌉`: a segment's quote at `o` tokens sold into it,
/// in u128 (it is only below 2^63 once the config has checked it).
fn seg_q(s: &Segment, o: u64) -> u128 {
    ceil_div(s.vq as u128 * o as u128, (s.vt - o) as u128)
}

impl Config {
    pub fn new(p: ConfigParams) -> Result<Config> {
        use Error::BadParams as B;
        let n = p.segments.len();
        if n == 0 || n > MAX_SEGMENTS {
            return Err(B);
        }
        if !(6..=9).contains(&p.token_decimals) || p.total_supply >= 1 << 63 {
            return Err(B);
        }
        if p.migration_fee_bps > 1_000 || p.migration_creator_bps > BPS || p.lp_creator_bps > BPS {
            return Err(B);
        }
        // The pool's fee: pool v3's, or none when CPMM's AmmConfig sets it.
        let pool_fee_ok = match p.cpmm {
            None => (1..=1_000).contains(&p.pool_fee_bps),
            Some(_) => p.pool_fee_bps == 0,
        };
        if !pool_fee_ok || p.metadata_policy > 2 {
            return Err(B);
        }
        if p.fee_start_bps > 5_000 || p.fee_end_bps > p.fee_start_bps {
            return Err(B);
        }
        match p.fee_mode {
            FeeMode::Fixed => {
                if p.fee_end_bps != p.fee_start_bps {
                    return Err(B);
                }
            }
            FeeMode::Linear => {
                if p.fee_period == 0 {
                    return Err(B);
                }
            }
            FeeMode::Exponential => {
                if p.fee_period == 0 || p.fee_reduction_bps == 0 || p.fee_reduction_bps >= BPS {
                    return Err(B);
                }
            }
        }
        if p.dyn_max_bps > 2_000 || p.dyn_factor > 100_000 || (p.dyn_max_bps > 0 && p.dyn_half_life == 0) {
            return Err(B);
        }
        if p.dyn_half_life > MAX_HALF_LIFE_SLOTS || [p.fee_period, p.vest_cliff, p.vest_duration].iter().any(|&t| t > MAX_TERM_SLOTS) {
            return Err(B);
        }
        if p.creator_share_bps > BPS || p.referral_share_bps > 5_000 {
            return Err(B);
        }
        if p.holder_share_bps > 5_000 || (p.holder_share_bps > 0 && p.base_fees) {
            return Err(B);
        }
        if p.vest_amount == 0 && (p.vest_cliff != 0 || p.vest_duration != 0) {
            return Err(B);
        }
        if p.fee_mode == FeeMode::Exponential && p.base_rate(64 * p.fee_period) > p.fee_end_bps {
            return Err(B);
        }
        let mut seg = Vec::with_capacity(n);
        let mut prev_end = 0u64;
        let mut q0 = 0u64;
        for &(end, vq, vt) in &p.segments {
            if end <= prev_end {
                return Err(B);
            }
            let len = end - prev_end;
            if vq == 0 || vq > 1 << 48 || vt > 1 << 60 || vt <= len {
                return Err(B);
            }
            let s = Segment { end, vq, vt, q0 };
            let next = q0 as u128 + seg_q(&s, len);
            if next >= 1 << 63 {
                return Err(B);
            }
            seg.push(s);
            q0 = next as u64;
            prev_end = end;
        }
        let sale_amount = prev_end;
        let threshold = q0;
        let last = seg[n - 1];
        let len = last.end - if n > 1 { seg[n - 2].end } else { 0 };
        let migration_fee = bps_down(threshold, p.migration_fee_bps);
        let pool_quote = (threshold - migration_fee) as u128;
        let rest = (last.vt - len) as u128;
        let a = pool_quote * rest / last.vt as u128;
        let pool_tokens = a * rest / last.vq as u128;
        // Both roundings stay below one part in 2^20, so the pool opens
        // within about 2e-6 of the curve's closing price.
        if a < 1 << 20 || !(1 << 20..1 << 63).contains(&pool_tokens) {
            return Err(B);
        }
        let pool_tokens = pool_tokens as u64;
        let needed = sale_amount as u128 + pool_tokens as u128 + p.vest_amount as u128;
        if needed > p.total_supply as u128 {
            return Err(B);
        }
        Ok(Config { p, seg, sale_amount, threshold, pool_tokens })
    }

    pub fn seg_start(&self, i: usize) -> u64 {
        if i == 0 { 0 } else { self.seg[i - 1].end }
    }

    /// The segment that `s` tokens sold is in: the first with `s ≤ end`.
    pub fn segment_of(&self, s: u64) -> usize {
        self.seg.iter().position(|g| s <= g.end).unwrap_or(self.seg.len() - 1)
    }

    /// `Q(s)`: the curve's quote with `s` tokens sold.
    pub fn q(&self, s: u64) -> u64 {
        assert!(s <= self.sale_amount);
        let i = self.segment_of(s);
        let g = &self.seg[i];
        g.q0 + seg_q(g, s - self.seg_start(i)) as u64
    }

    /// The most tokens sold whose quote is at most `q`.
    pub fn max_sold(&self, q: u64) -> u64 {
        let i = self.seg.iter().rposition(|g| g.q0 <= q).unwrap();
        let g = &self.seg[i];
        let len = g.end - self.seg_start(i);
        let r = (q - g.q0) as u128;
        let o = (r * g.vt as u128 / (g.vq as u128 + r)).min(len as u128) as u64;
        self.seg_start(i) + o
    }

    /// The marginal price at `s`, scaled by 2^16: for comparing quotes only,
    /// too coarse for the dynamic fee (see `price_float`).
    pub fn price(&self, s: u64) -> u64 {
        let i = self.segment_of(s);
        let g = &self.seg[i];
        let left = (g.vt - (s - self.seg_start(i))) as u128;
        (g.vq as u128 * g.vt as u128 * 65_536 / (left * left)).min(u64::MAX as u128) as u64
    }

    /// The marginal price at `s` as (m, k): m / 2^(k - 64), m in 2^63..2^64.
    pub fn price_float(&self, s: u64) -> (u64, u32) {
        let i = self.segment_of(s);
        let g = &self.seg[i];
        let left = (g.vt - (s - self.seg_start(i))) as u128;
        let mut p = g.vq as u128 * g.vt as u128;
        let mut k = 0;
        for _ in 0..2 {
            k += p.leading_zeros();
            p = (p << p.leading_zeros()) / left;
        }
        k += p.leading_zeros();
        (((p << p.leading_zeros()) >> 64) as u64, k)
    }

    /// The price's move between `from` and `to` tokens sold, in bps of the
    /// first, rounded down, at most 1,000,000.
    pub fn price_move(&self, from: u64, to: u64) -> u64 {
        let ((m, k), (n, l)) = (self.price_float(from), self.price_float(to));
        let before = m as u128 * BPS as u128;
        let after = n as u128 * BPS as u128;
        let after = if l > k {
            after.checked_shr(l - k).unwrap_or(0)
        } else if k - l > 8 {
            return 1_000_000;
        } else {
            after << (k - l)
        };
        (before.abs_diff(after) / m as u128).min(1_000_000) as u64
    }

    /// The base fee rate `e` slots after launch.
    pub fn base_rate(&self, e: u64) -> u64 {
        self.p.base_rate(e)
    }
}

impl ConfigParams {
    /// The base fee rate `e` slots after launch.
    fn base_rate(&self, e: u64) -> u64 {
        let p = self;
        match p.fee_mode {
            FeeMode::Fixed => p.fee_start_bps,
            FeeMode::Linear => {
                if e >= p.fee_period {
                    p.fee_end_bps
                } else {
                    let span = (p.fee_start_bps - p.fee_end_bps) as u128;
                    p.fee_end_bps + ceil_div(span * (p.fee_period - e) as u128, p.fee_period as u128) as u64
                }
            }
            FeeMode::Exponential => {
                let steps = (e / p.fee_period).min(64);
                let mut rate = p.fee_start_bps;
                let mut k = 0;
                while k < steps && rate > p.fee_end_bps {
                    rate = ceil_div(rate as u128 * (BPS - p.fee_reduction_bps) as u128, BPS as u128) as u64;
                    k += 1;
                }
                rate.max(p.fee_end_bps)
            }
        }
    }
}

/// A launch's state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Curve {
    pub sold: u64,
    pub reserve: u64,
    pub creator_fees: u64,
    pub platform_fees: u64,
    pub state: u64,
    pub launch_slot: u64,
    pub vol: u64,
    pub vol_slot: u64,
    pub graduation_slot: u64,
    pub vest_claimed: u64,
    pub creator_base_fees: u64,
    pub platform_base_fees: u64,
    /// Holder rewards: 2^64 × rewards per staked token unit, the tokens
    /// staked, and the quote owed to stakers (accrued, not yet paid).
    pub holder_acc: u128,
    pub holder_staked: u64,
    pub holder_fees: u64,
    /// Tokens staked but not yet active (in the holder vault, earning nothing).
    pub holder_inactive: u64,
    /// The slot the sale sold out in.
    pub sold_out_slot: u64,
}

/// A staker's position: `("holder", curve, owner)`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Holder {
    pub staked: u64,
    pub snapshot: u128,
    pub pending: u64,
    pub unlock_slot: u64,
    /// Staked but not yet active: becomes `staked` at the position's first
    /// settle at or after `activate_slot`.
    pub inactive: u64,
    pub activate_slot: u64,
}

/// What a trade did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Trade {
    pub tokens: u64,
    /// Quote the curve took in (a buy, before the fee) or gave out (a sell, before the fee).
    pub quote: u64,
    pub fee: u64,
    /// The stakers' share (quote fees only).
    pub holder: u64,
    pub creator: u64,
    pub referral: u64,
    pub platform: u64,
    pub rate: u64,
    /// The fee (and its shares) are in base tokens: a buy on a base-fee config.
    pub fee_in_base: bool,
}

impl Trade {
    /// What the trader paid (a buy) or received (a sell).
    pub fn trader_buy_pays(&self) -> u64 {
        if self.fee_in_base { self.quote } else { self.quote + self.fee }
    }
    /// The tokens a buyer receives.
    pub fn trader_buy_gets(&self) -> u64 {
        if self.fee_in_base { self.tokens - self.fee } else { self.tokens }
    }
    pub fn trader_sell_gets(&self) -> u64 {
        self.quote - self.fee
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    BuyExactIn,
    BuyExactOut,
    SellExactIn,
    SellExactOut,
}

impl Curve {
    pub fn launch(slot: u64) -> Curve {
        Curve { launch_slot: slot, vol_slot: slot, ..Curve::default() }
    }

    fn decayed_vol(&self, c: &Config, now: u64) -> u64 {
        if c.p.dyn_max_bps == 0 {
            return 0;
        }
        let halvings = ((now - self.vol_slot) / c.p.dyn_half_life).min(63);
        self.vol >> halvings
    }

    /// The volatility and its clock after a trade at `now` moves the curve
    /// from `from` to `to` tokens sold.
    pub fn record_move(&mut self, c: &Config, from: u64, to: u64, now: u64) {
        if c.p.dyn_max_bps == 0 {
            return;
        }
        // A move as large as what's left restarts the clock; else it keeps
        // the part of a half-life not yet counted.
        let vol = self.decayed_vol(c, now);
        let moved = c.price_move(from, to);
        let since = if moved >= vol { 0 } else { (now - self.vol_slot) % c.p.dyn_half_life };
        self.vol = (vol + moved).min(1_000_000);
        self.vol_slot = now - since;
    }

    /// The fee rate on a trade at `now`.
    pub fn rate(&self, c: &Config, now: u64) -> u64 {
        let base = c.base_rate(now - self.launch_slot);
        let dynamic = (self.decayed_vol(c, now) as u128 * c.p.dyn_factor as u128 / BPS as u128).min(c.p.dyn_max_bps as u128) as u64;
        base + dynamic
    }

    /// Applies a trade of `kind` with numbers `(a, b)` as the instruction
    /// takes them, at `now`, with or without a referrer.
    pub fn trade(&mut self, c: &Config, kind: Kind, a: u64, b: u64, now: u64, referral: bool) -> Result<Trade> {
        if self.state != 0 {
            return Err(Error::SoldOut);
        }
        let rate = self.rate(c, now);
        let buy = matches!(kind, Kind::BuyExactIn | Kind::BuyExactOut);
        let fee_in_base = buy && c.p.base_fees;
        let (new_sold, tokens, quote) = match kind {
            // Base-fee buys: the fee comes out of the tokens the curve sells.
            Kind::BuyExactIn if fee_in_base => {
                let to = self.reserve.checked_add(a).ok_or(Error::BadParams)?;
                let s2 = c.max_sold(to.min(c.threshold));
                (s2, s2 - self.sold, c.q(s2) - self.reserve)
            }
            Kind::BuyExactOut if fee_in_base => {
                let gross = ceil_div(a as u128 * BPS as u128, (BPS - rate) as u128);
                if gross > (c.sale_amount - self.sold) as u128 {
                    return Err(Error::SoldOut);
                }
                let s2 = self.sold + gross as u64;
                (s2, gross as u64, c.q(s2) - self.reserve)
            }
            Kind::BuyExactIn => {
                let budget = (a as u128 * BPS as u128 / (BPS + rate) as u128) as u64;
                let to = self.reserve.checked_add(budget).ok_or(Error::BadParams)?;
                let s2 = c.max_sold(to.min(c.threshold));
                (s2, s2.saturating_sub(self.sold), c.q(s2).saturating_sub(self.reserve))
            }
            Kind::BuyExactOut => {
                let s2 = self.sold.checked_add(a).filter(|&s| s <= c.sale_amount).ok_or(Error::SoldOut)?;
                (s2, a, c.q(s2) - self.reserve)
            }
            Kind::SellExactIn => {
                let s2 = self.sold.checked_sub(a).ok_or(Error::BadParams)?;
                (s2, a, self.reserve - c.q(s2))
            }
            Kind::SellExactOut => {
                let gross = ceil_div(a as u128 * BPS as u128, (BPS - rate) as u128);
                if gross > self.reserve as u128 {
                    return Err(Error::Slippage);
                }
                let s2 = c.max_sold(self.reserve - gross as u64);
                (s2, self.sold - s2, self.reserve - c.q(s2))
            }
        };
        // A trade must move tokens and quote, except the buy that completes
        // the sale: the last tokens can cost nothing (the quote rounds to the
        // threshold early), and refusing them would stop graduation forever.
        if tokens == 0 || (quote == 0 && !(buy && new_sold == c.sale_amount)) {
            return Err(Error::ZeroAmount);
        }
        let fee = if fee_in_base {
            match kind {
                Kind::BuyExactIn => bps_up(tokens, rate),
                _ => tokens - a,
            }
        } else {
            bps_up(quote, rate)
        };
        // Likewise, the completing base-fee buy may leave nothing after the fee.
        if fee_in_base && tokens == fee && new_sold != c.sale_amount {
            return Err(Error::ZeroAmount);
        }
        match kind {
            Kind::BuyExactIn if fee_in_base && (quote > a || tokens - fee < b) => return Err(Error::Slippage),
            Kind::BuyExactOut if fee_in_base && quote > b => return Err(Error::Slippage),
            Kind::BuyExactIn if !fee_in_base && (quote + fee > a || tokens < b) => return Err(Error::Slippage),
            Kind::BuyExactOut if !fee_in_base && quote + fee > b => return Err(Error::Slippage),
            Kind::SellExactIn if quote - fee < b => return Err(Error::Slippage),
            Kind::SellExactOut if quote - fee < a || tokens > b => return Err(Error::Slippage),
            _ => {}
        }
        // Holder share first (quote fees, with enough staked), then the rest as before.
        let holder = if !fee_in_base && self.holder_staked >= min_staked(c) { bps_down(fee, c.p.holder_share_bps) } else { 0 };
        let rest = fee - holder;
        let creator = bps_down(rest, c.p.creator_share_bps);
        let referral = if referral { bps_down(rest - creator, c.p.referral_share_bps) } else { 0 };
        let platform = rest - creator - referral;
        let holder_fees = self.holder_fees.checked_add(holder).ok_or(Error::Overflow)?;
        // Unclaimed fees live in the quote vault with the reserve, a u64: the
        // program's checked additions abort before they could overflow.
        let (creator_fees, platform_fees, creator_base_fees, platform_base_fees) = if fee_in_base {
            (self.creator_fees, self.platform_fees, self.creator_base_fees + creator, self.platform_base_fees + platform)
        } else {
            (
                self.creator_fees.checked_add(creator).ok_or(Error::Overflow)?,
                self.platform_fees.checked_add(platform).ok_or(Error::Overflow)?,
                self.creator_base_fees,
                self.platform_base_fees,
            )
        };
        self.record_move(c, self.sold, new_sold, now);
        self.sold = new_sold;
        self.reserve = c.q(new_sold);
        self.creator_fees = creator_fees;
        self.platform_fees = platform_fees;
        self.creator_base_fees = creator_base_fees;
        self.platform_base_fees = platform_base_fees;
        if holder > 0 {
            self.holder_acc += ((holder as u128) << 64) / self.holder_staked as u128;
            self.holder_fees = holder_fees;
        }
        if buy && self.sold == c.sale_amount {
            self.state = 1;
            self.sold_out_slot = now;
        }
        Ok(Trade { tokens, quote, fee, holder, creator, referral, platform, rate, fee_in_base })
    }

    /// The quote the curve's quote vault must hold: the reserve and every fee owed.
    pub fn quote_owed(&self) -> u128 {
        self.reserve as u128 + self.creator_fees as u128 + self.platform_fees as u128 + self.holder_fees as u128
    }

    /// What a position has earned since its snapshot, plus its pending.
    pub fn holder_claimable(&self, h: &Holder) -> u64 {
        h.pending + share_of(self.holder_acc - h.snapshot, h.staked)
    }

    /// Credits what the active stake earned since the snapshot, then
    /// activates an inactive stake whose slot has come (earning from now
    /// on). Returns whether it activated one.
    pub fn holder_settle(&mut self, h: &mut Holder, now: u64) -> bool {
        h.pending = self.holder_claimable(h);
        h.snapshot = self.holder_acc;
        if h.inactive > 0 && now >= h.activate_slot {
            h.staked += h.inactive;
            self.holder_staked += h.inactive;
            self.holder_inactive -= h.inactive;
            h.inactive = 0;
            return true;
        }
        false
    }

    /// Stakes `amount` tokens: only while trading, on a config with a holder
    /// share. The stake earns from HOLDER_ACTIVATION_SLOTS on (a stake
    /// added to one still inactive restarts its wait).
    pub fn holder_stake(&mut self, c: &Config, h: &mut Holder, amount: u64, now: u64) -> Result<()> {
        if c.p.holder_share_bps == 0 || self.state != 0 {
            return Err(Error::BadParams);
        }
        if amount == 0 {
            return Err(Error::ZeroAmount);
        }
        // Every staked token is in the holder vault, a u64.
        self.holder_staked.checked_add(self.holder_inactive).and_then(|x| x.checked_add(amount)).ok_or(Error::Overflow)?;
        self.holder_settle(h, now);
        h.inactive += amount;
        self.holder_inactive += amount;
        h.activate_slot = now + HOLDER_ACTIVATION_SLOTS;
        h.unlock_slot = now + HOLDER_LOCK_SLOTS;
        Ok(())
    }

    /// Unstakes `amount` tokens once the lock has passed (by then the
    /// stake is active: the lock outlasts the activation wait).
    pub fn holder_unstake(&mut self, h: &mut Holder, amount: u64, now: u64) -> Result<()> {
        if amount == 0 {
            return Err(Error::ZeroAmount);
        }
        if amount as u128 > h.staked as u128 + h.inactive as u128 {
            return Err(Error::BadParams);
        }
        if now < h.unlock_slot {
            return Err(Error::Locked);
        }
        self.holder_settle(h, now);
        assert_eq!(h.inactive, 0, "the lock outlasts the activation wait");
        h.staked -= amount;
        self.holder_staked -= amount;
        Ok(())
    }

    /// Pays a position what it has earned, activating its stake if due.
    /// Refused (changing nothing) when it would neither pay nor activate.
    pub fn holder_claim(&mut self, h: &mut Holder, now: u64) -> Result<u64> {
        let paid = self.holder_claimable(h);
        let activates = h.inactive > 0 && now >= h.activate_slot;
        if paid == 0 && !activates {
            return Err(Error::NothingToClaim);
        }
        self.holder_settle(h, now);
        h.pending = 0;
        self.holder_fees -= paid;
        Ok(paid)
    }

    /// The amounts graduation moves.
    /// Graduation into pool v3.
    pub fn graduate(&mut self, c: &Config, now: u64) -> Result<Graduation> {
        self.graduate_into(c, now, false)
    }

    /// Graduation into Raydium's CPMM: the same amounts, into CPMM's pool.
    pub fn graduate_cpmm(&mut self, c: &Config, now: u64) -> Result<Graduation> {
        self.graduate_into(c, now, true)
    }

    fn graduate_into(&mut self, c: &Config, now: u64, cpmm: bool) -> Result<Graduation> {
        match self.state {
            0 => return Err(Error::NotSoldOut),
            2 => return Err(Error::AlreadyGraduated),
            _ => {}
        }
        // A CPMM launch goes into pool v3 only after the fallback wait.
        let fallback = c.p.cpmm.is_some() && !cpmm && now >= self.sold_out_slot + CPMM_FALLBACK_SLOTS;
        if c.p.cpmm.is_some() != cpmm && !fallback {
            return Err(Error::WrongConfig);
        }
        let migration_fee = bps_down(c.threshold, c.p.migration_fee_bps);
        let creator_part = bps_down(migration_fee, c.p.migration_creator_bps);
        self.creator_fees += creator_part;
        self.platform_fees += migration_fee - creator_part;
        let pool_quote = c.threshold - migration_fee;
        let leftover = c.p.total_supply - c.sale_amount - c.pool_tokens - c.p.vest_amount;
        self.state = 2;
        self.graduation_slot = now;
        self.reserve = 0;
        Ok(Graduation { pool_quote, pool_tokens: c.pool_tokens, leftover, migration_fee })
    }

    /// CPMM's creator fee collected after graduation (`claim_cpmm_fees`):
    /// booked as fees in each token, split by `lp_creator_bps`.
    pub fn book_cpmm_fees(&mut self, c: &Config, base: u64, quote: u64) -> Result<()> {
        if c.p.cpmm.is_none() {
            return Err(Error::WrongConfig);
        }
        if self.state != 2 {
            return Err(Error::NotGraduated);
        }
        if base == 0 && quote == 0 {
            return Err(Error::NothingToClaim);
        }
        let creator_quote = bps_down(quote, c.p.lp_creator_bps);
        let creator_base = bps_down(base, c.p.lp_creator_bps);
        self.creator_fees += creator_quote;
        self.platform_fees += quote - creator_quote;
        self.creator_base_fees += creator_base;
        self.platform_base_fees += base - creator_base;
        Ok(())
    }

    /// What the creator may claim from vesting at `now`.
    pub fn vested(&self, c: &Config, now: u64) -> u64 {
        if self.state != 2 {
            return 0;
        }
        let e = now - self.graduation_slot;
        if e < c.p.vest_cliff {
            return 0;
        }
        let unlocked = if c.p.vest_duration == 0 {
            c.p.vest_amount
        } else {
            (c.p.vest_amount as u128 * (e - c.p.vest_cliff).min(c.p.vest_duration) as u128 / c.p.vest_duration as u128) as u64
        };
        unlocked - self.vest_claimed
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Graduation {
    pub pool_quote: u64,
    pub pool_tokens: u64,
    pub leftover: u64,
    pub migration_fee: u64,
}

// ------------------------------------------------------------------ pool

/// The integer square root, rounded down.
pub fn isqrt(n: u128) -> u128 {
    if n == 0 {
        return 0;
    }
    let mut x = 1u128 << (n.ilog2() / 2 + 1);
    loop {
        let y = (x + n / x) / 2;
        if y >= x {
            return x;
        }
        x = y;
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Position {
    pub shares: u64,
    pub snapshot: u128,
    pub pending: u64,
    pub locked: bool,
}

/// A pool's LP state once LP tokens are enabled: shares staked in
/// positions, and the fee index when unstaked LP's fees were last swept.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Lp {
    pub staked: u64,
    pub mark: u128,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pool {
    pub quote: u64,
    pub base: u64,
    pub shares: u64,
    pub fee_bps: u64,
    pub acc: u128,
    pub fees_owed: u64,
}

/// `(delta · shares) >> 64`, with `delta` up to 2^128: as the program does it.
pub fn share_of(delta: u128, shares: u64) -> u64 {
    let hi = delta >> 64;
    let lo = delta & (u64::MAX as u128);
    (hi * shares as u128 + ((lo * shares as u128) >> 64)) as u64
}

impl Pool {
    /// Opens a pool; returns it with the creator's and the platform's locked shares.
    pub fn open(quote: u64, base: u64, fee_bps: u64, lp_creator_bps: u64) -> (Pool, u64, u64) {
        let l = isqrt(quote as u128 * base as u128) as u64;
        let creator = bps_down(l, lp_creator_bps);
        (Pool { quote, base, shares: l, fee_bps, acc: 0, fees_owed: 0 }, creator, l - creator)
    }

    fn take_fee(&mut self, fee: u64) {
        self.acc += ((fee as u128) << 64) / self.shares as u128;
        self.fees_owed += fee;
    }

    /// Buys base with `quote_in`; returns base out.
    pub fn buy(&mut self, quote_in: u64, min_out: u64) -> Result<u64> {
        let fee = bps_up(quote_in, self.fee_bps);
        let net = quote_in - fee;
        let out = (self.base as u128 * net as u128 / (self.quote as u128 + net as u128)) as u64;
        if out == 0 || net == 0 {
            return Err(Error::ZeroAmount);
        }
        if out < min_out {
            return Err(Error::Slippage);
        }
        self.quote += net;
        self.base -= out;
        self.take_fee(fee);
        Ok(out)
    }

    /// Sells `base_in`; returns quote out.
    pub fn sell(&mut self, base_in: u64, min_out: u64) -> Result<u64> {
        let gross = (self.quote as u128 * base_in as u128 / (self.base as u128 + base_in as u128)) as u64;
        let fee = bps_up(gross, self.fee_bps);
        let out = gross - fee;
        if out == 0 {
            return Err(Error::ZeroAmount);
        }
        if out < min_out {
            return Err(Error::Slippage);
        }
        self.quote -= gross;
        self.base += base_in;
        self.take_fee(fee);
        Ok(out)
    }

    pub fn settle(&self, p: &mut Position) {
        p.pending += share_of(self.acc - p.snapshot, p.shares);
        p.snapshot = self.acc;
    }

    /// Fees a position can claim now.
    pub fn claimable(&self, p: &Position) -> u64 {
        p.pending + share_of(self.acc - p.snapshot, p.shares)
    }

    /// Claims a position's fees. Like every instruction, a failed claim
    /// changes nothing (not even the position's snapshot).
    pub fn claim(&mut self, p: &mut Position) -> Result<u64> {
        let mut settled = *p;
        self.settle(&mut settled);
        let paid = settled.pending;
        if paid == 0 {
            return Err(Error::NothingToClaim);
        }
        *p = settled;
        p.pending = 0;
        self.fees_owed -= paid;
        Ok(paid)
    }

    /// Adds liquidity; returns (shares, quote taken, base taken).
    pub fn add(&mut self, p: &mut Position, max_quote: u64, max_base: u64, min_shares: u64) -> Result<(u64, u64, u64)> {
        let s = self.shares as u128;
        let shares = (max_quote as u128 * s / self.quote as u128).min(max_base as u128 * s / self.base as u128);
        if shares == 0 {
            return Err(Error::ZeroAmount);
        }
        if shares < min_shares as u128 || shares >= 1 << 63 {
            return Err(Error::Slippage);
        }
        let shares = shares as u64;
        let q = ceil_div(shares as u128 * self.quote as u128, s) as u64;
        let b = ceil_div(shares as u128 * self.base as u128, s) as u64;
        self.settle(p);
        p.shares += shares;
        self.shares += shares;
        self.quote += q;
        self.base += b;
        Ok((shares, q, b))
    }

    /// Removes liquidity; returns (quote out, base out).
    pub fn remove(&mut self, p: &mut Position, shares: u64, min_quote: u64, min_base: u64) -> Result<(u64, u64)> {
        if p.locked {
            return Err(Error::Locked);
        }
        if shares == 0 || shares > p.shares {
            return Err(Error::ZeroAmount);
        }
        let s = self.shares as u128;
        let q = (shares as u128 * self.quote as u128 / s) as u64;
        let b = (shares as u128 * self.base as u128 / s) as u64;
        if q < min_quote || b < min_base {
            return Err(Error::Slippage);
        }
        self.settle(p);
        p.shares -= shares;
        self.shares -= shares;
        self.quote -= q;
        self.base -= b;
        Ok((q, b))
    }

    /// Enables LP tokens: every share so far is staked (pool instruction 5).
    pub fn enable_lp(&self) -> Lp {
        Lp { staked: self.shares, mark: self.acc }
    }

    /// Sweeps unstaked LP's fees since the mark into the quote reserve.
    pub fn sweep(&mut self, lp: &mut Lp) {
        let fees = share_of(self.acc - lp.mark, self.shares - lp.staked);
        self.quote += fees;
        self.fees_owed -= fees;
        lp.mark = self.acc;
    }

    /// A buy on a pool with LP enabled: the swap then sweeps (third review, L-1).
    pub fn buy_lp(&mut self, lp: &mut Lp, quote_in: u64, min_out: u64) -> Result<u64> {
        let out = self.buy(quote_in, min_out)?;
        self.sweep(lp);
        Ok(out)
    }

    /// A sell on a pool with LP enabled: the swap then sweeps.
    pub fn sell_lp(&mut self, lp: &mut Lp, base_in: u64, min_out: u64) -> Result<u64> {
        let out = self.sell(base_in, min_out)?;
        self.sweep(lp);
        Ok(out)
    }

    /// Fees unstaked LP would sweep now.
    pub fn unstaked_fees(&self, lp: &Lp) -> u64 {
        share_of(self.acc - lp.mark, self.shares - lp.staked)
    }

    /// Adds liquidity for LP tokens (6); returns (LP minted, quote taken, base taken).
    pub fn add_lp(&mut self, lp: &mut Lp, max_quote: u64, max_base: u64, min_lp: u64) -> Result<(u64, u64, u64)> {
        let (mut pool, mut l) = (self.clone(), *lp);
        pool.sweep(&mut l);
        let s = pool.shares as u128;
        let shares = (max_quote as u128 * s / pool.quote as u128).min(max_base as u128 * s / pool.base as u128);
        if shares == 0 {
            return Err(Error::ZeroAmount);
        }
        if shares < min_lp as u128 || shares >= 1 << 63 {
            return Err(Error::Slippage);
        }
        let shares = shares as u64;
        let q = ceil_div(shares as u128 * pool.quote as u128, s) as u64;
        let b = ceil_div(shares as u128 * pool.base as u128, s) as u64;
        pool.shares += shares;
        pool.quote += q;
        pool.base += b;
        (*self, *lp) = (pool, l);
        Ok((shares, q, b))
    }

    /// Burns unstaked LP for its share of the reserves (7); returns (quote out, base out).
    pub fn remove_lp(&mut self, lp: &mut Lp, amount: u64, min_quote: u64, min_base: u64) -> Result<(u64, u64)> {
        if amount == 0 || amount > self.shares - lp.staked {
            return Err(Error::ZeroAmount);
        }
        let (mut pool, mut l) = (self.clone(), *lp);
        pool.sweep(&mut l);
        let s = pool.shares as u128;
        let q = (amount as u128 * pool.quote as u128 / s) as u64;
        let b = (amount as u128 * pool.base as u128 / s) as u64;
        if q < min_quote || b < min_base {
            return Err(Error::Slippage);
        }
        pool.shares -= amount;
        pool.quote -= q;
        pool.base -= b;
        (*self, *lp) = (pool, l);
        Ok((q, b))
    }

    /// Stakes LP into a position (8).
    pub fn stake(&mut self, lp: &mut Lp, p: &mut Position, amount: u64) -> Result<()> {
        if p.locked {
            return Err(Error::Locked);
        }
        if amount == 0 {
            return Err(Error::ZeroAmount);
        }
        self.sweep(lp);
        self.settle(p);
        p.shares += amount;
        lp.staked += amount;
        Ok(())
    }

    /// Unstakes LP from a position (9).
    pub fn unstake(&mut self, lp: &mut Lp, p: &mut Position, amount: u64) -> Result<()> {
        if p.locked {
            return Err(Error::Locked);
        }
        if amount == 0 || amount > p.shares {
            return Err(Error::ZeroAmount);
        }
        self.sweep(lp);
        self.settle(p);
        p.shares -= amount;
        lp.staked -= amount;
        Ok(())
    }
}
