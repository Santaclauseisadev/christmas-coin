use anchor_lang::prelude::*;

/// The program's single settings account.
#[account]
#[derive(InitSpace)]
pub struct DropsConfig {
    /// The team's admin key (ideally a multisig). Can rotate the keys below and pause everything.
    pub admin: Pubkey,
    /// The relayer's hot key, used by the payout worker. All it can do is pay `amount_per_claim`
    /// to a wallet that hasn't claimed the drop yet, within the drop's window and limit.
    pub payout_authority: Pubkey,
    /// The team server's key, which co-signs every drop creation. The server only signs for
    /// allowlisted team wallets, so this is what keeps drop creation team-only.
    pub quote_authority: Pubkey,
    /// Receives the optional creation fee in SOL (the team's server always sets it to zero).
    pub treasury: Pubkey,
    /// Blocks new drops and all payouts. Pausing, ending and closing a drop still work.
    pub paused: bool,
    pub bump: u8,
}

/// One drop: its terms, how many claims it has paid, and (as lamports above its rent) the
/// relayer's rent buffer.
#[account]
#[derive(InitSpace)]
pub struct Drop {
    pub creator: Pubkey,
    pub drop_id: u64,
    pub mint: Pubkey,
    /// Token or Token-2022, whichever program owns the mint.
    pub token_program: Pubkey,
    /// Paid out per claim, before any Token-2022 transfer fee.
    pub amount_per_claim: u64,
    pub claim_limit: u32,
    pub claimed: u32,
    pub opens_at: i64,
    pub expires_at: i64,
    /// Lamports handed back to the relayer on each payout to cover the rent it fronts (the
    /// claimer's token account and the claim record), so claimers never need SOL.
    pub buffer_per_claim: u64,
    pub paused: bool,
    pub bump: u8,
}

impl Drop {
    /// Expired or fully claimed: it can't pay anyone any more, so it may be closed.
    pub fn finished(&self, now: i64) -> bool {
        now > self.expires_at || self.claimed >= self.claim_limit
    }
}

/// One wallet's claim on one drop. The account existing is the proof: paying the same wallet again
/// fails because `init` finds it already there. These are never closed, so nobody can claim the
/// same drop twice; every new drop needs a fresh `drop_id`.
#[account]
#[derive(InitSpace)]
pub struct ClaimRecord {
    pub drop: Pubkey,
    pub wallet: Pubkey,
    pub paid_at: i64,
    pub bump: u8,
}
