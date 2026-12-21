//! Seeded random configs, shared by the model tests and the VM tests.

use crate::model::*;

/// A small seeded generator (xorshift), so failures reproduce.
pub struct Rng(pub u64);
impl Rng {
    fn next_u64(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    pub fn below(&mut self, n: u64) -> u64 {
        if n == 0 { 0 } else { self.next_u64() % n }
    }
    pub fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.below(hi - lo + 1)
    }
    /// A number spread over orders of magnitude, in `1..=max`.
    pub fn wide(&mut self, max: u64) -> u64 {
        let bits = self.range(0, 63 - max.leading_zeros() as u64);
        (self.next_u64() >> (63 - bits)).clamp(1, max)
    }
}

/// A random valid config.
pub fn random_config(rng: &mut Rng) -> Config {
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
            base_fees: rng.below(2) == 0,
            referrer_allowlist: false,
            holder_share_bps: 0,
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
            cpmm: None,
            token_2022: false,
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
