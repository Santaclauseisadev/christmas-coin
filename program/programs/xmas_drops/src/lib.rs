//! Christmas Coin drops. The team plants a prize at a real place and funds it from its treasury:
//! the drop's vault holds the whole prize pool up front. The team's relayer key then pays one fixed
//! amount to each wallet that proves it was there, once per wallet per drop, within the drop's
//! claim limit and time window. All the "were you really there" checks run off chain; this program
//! only enforces the money rules, so even a stolen relayer key can't drain a vault in one go or
//! send funds anywhere except to wallets that haven't claimed yet.
//!
//! Every new drop must be co-signed by the quote authority, a key held only by the team's server.
//! The server signs only after checking that an allowlisted team wallet asked for the drop, so in
//! practice only the team can create drops.
//!
//! Prizes can be SPL Token or Token-2022 tokens. With a Token-2022 transfer fee, the fee comes out
//! of the deposit (the team sends the gross amount) and out of every payout (the claimer gets a
//! little less). Mints with a transfer hook are not supported, because the hook's extra accounts
//! are never passed in.
//!
//! A drop can also pay plain SOL instead (`create_sol_drop`, `payout_sol`, `close_sol_drop`): see
//! `sol.rs`. Or it can give each claimer a freshly minted NFT (`create_nft_drop`, `payout_nft`, and
//! `close_sol_drop` to close it): see `nft.rs`.

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod state;
pub mod util;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("AwEPQwiG89tpApSde146FfjGFXxJuPDrKWrcC2H8QnMD");

#[program]
pub mod xmas_drops {
    use super::*;

    pub fn init_config(ctx: Context<InitConfig>, payout_authority: Pubkey, quote_authority: Pubkey, treasury: Pubkey) -> Result<()> {
        admin::init_config_ix(ctx, payout_authority, quote_authority, treasury)
    }

    pub fn set_config(ctx: Context<SetConfig>, params: ConfigParams) -> Result<()> {
        admin::set_config_ix(ctx, params)
    }

    pub fn create_drop(ctx: Context<CreateDrop>, params: CreateDropParams) -> Result<()> {
        drop::create_drop_ix(ctx, params)
    }

    pub fn payout(ctx: Context<Payout>) -> Result<()> {
        payout::payout_ix(ctx)
    }

    pub fn pause_drop(ctx: Context<PauseDrop>, paused: bool) -> Result<()> {
        drop::pause_drop_ix(ctx, paused)
    }

    pub fn end_early(ctx: Context<EndEarly>) -> Result<()> {
        drop::end_early_ix(ctx)
    }

    pub fn close_drop(ctx: Context<CloseDrop>) -> Result<()> {
        drop::close_drop_ix(ctx)
    }

    pub fn create_sol_drop(ctx: Context<CreateSolDrop>, params: CreateDropParams) -> Result<()> {
        sol::create_sol_drop_ix(ctx, params)
    }

    pub fn payout_sol(ctx: Context<PayoutSol>) -> Result<()> {
        sol::payout_sol_ix(ctx)
    }

    pub fn close_sol_drop(ctx: Context<CloseSolDrop>) -> Result<()> {
        sol::close_sol_drop_ix(ctx)
    }

    pub fn create_nft_drop(ctx: Context<CreateNftDrop>, params: CreateDropParams) -> Result<()> {
        nft::create_nft_drop_ix(ctx, params)
    }

    pub fn payout_nft(ctx: Context<PayoutNft>, name: String, uri: String) -> Result<()> {
        nft::payout_nft_ix(ctx, name, uri)
    }
}
