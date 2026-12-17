//! Events. They go out through `emit_cpi!`, so they land as inner instructions and can't be lost to
//! log truncation.

use anchor_lang::prelude::*;

/// A single payout. `amount` is what the drop paid out; with a Token-2022 transfer fee the wallet
/// gets that amount minus the fee.
#[event]
pub struct Paid {
    pub drop: Pubkey,
    pub wallet: Pubkey,
    pub amount: u64,
}
