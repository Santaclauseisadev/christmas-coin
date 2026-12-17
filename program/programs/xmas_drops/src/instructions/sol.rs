//! SOL drops: the prize is plain SOL rather than a token. They use the same `Drop` account, with
//! `mint` and `token_program` both set to the system program's address (`NATIVE_SOL`). There is no
//! vault: the drop account itself holds the prize pool as lamports, on top of its rent and the rent
//! buffer. These instructions accept only SOL drops, and the token instructions (`create_drop`,
//! `payout`, `close_drop`) reject them because their "mint" isn't a mint, so the two kinds can't be
//! mixed up. `pause_drop` and `end_early` work for both.

use anchor_lang::{prelude::*, system_program};

use crate::{constants::*, error::DropsError, events::Paid, state::*, CreateDropParams};

#[derive(Accounts)]
#[instruction(p: CreateDropParams)]
pub struct CreateSolDrop<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    /// The team's server co-signs the exact transaction once it has checked the request.
    #[account(address = config.quote_authority @ DropsError::NotQuoteAuthority)]
    pub quote_authority: Signer<'info>,
    #[account(seeds = [DROPS_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, DropsConfig>>,
    #[account(
        init,
        payer = creator,
        space = 8 + Drop::INIT_SPACE,
        seeds = [DROP_SEED, creator.key().as_ref(), &p.drop_id.to_le_bytes()],
        bump
    )]
    pub drop: Box<Account<'info, Drop>>,
    /// CHECK: the configured treasury, which gets the optional fee.
    #[account(mut, address = config.treasury @ DropsError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct PayoutSol<'info> {
    /// The relayer. Signs, pays the transaction fee and the claim record's rent, and is repaid
    /// from the buffer.
    #[account(mut, address = config.payout_authority @ DropsError::NotPayoutAuthority)]
    pub payout_authority: Signer<'info>,
    #[account(seeds = [DROPS_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, DropsConfig>>,
    #[account(
        mut,
        seeds = [DROP_SEED, drop.creator.as_ref(), &drop.drop_id.to_le_bytes()],
        bump = drop.bump,
        constraint = drop.mint == NATIVE_SOL @ DropsError::WrongAccount
    )]
    pub drop: Box<Account<'info, Drop>>,
    /// CHECK: the claimer, who receives the SOL. Any address except the drop and the relayer; the
    /// claim record is keyed on it.
    #[account(
        mut,
        constraint = wallet.key() != drop.key() && wallet.key() != payout_authority.key() @ DropsError::WrongAccount
    )]
    pub wallet: UncheckedAccount<'info>,
    /// `init` fails when this wallet has already claimed this drop.
    #[account(
        init,
        payer = payout_authority,
        space = 8 + ClaimRecord::INIT_SPACE,
        seeds = [CLAIM_SEED, drop.key().as_ref(), wallet.key().as_ref()],
        bump
    )]
    pub claim_record: Box<Account<'info, ClaimRecord>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CloseSolDrop<'info> {
    /// The creator or the admin.
    #[account(
        mut,
        constraint = authority.key() == drop.creator || authority.key() == config.admin @ DropsError::NotCreatorOrAdmin
    )]
    pub authority: Signer<'info>,
    #[account(seeds = [DROPS_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, DropsConfig>>,
    /// CHECK: the drop's creator. Whoever closes, everything left over goes back here.
    #[account(mut, address = drop.creator @ DropsError::NotCreator)]
    pub creator: UncheckedAccount<'info>,
    /// A SOL drop or an NFT drop. Neither has a vault, so closing works the same way for both.
    #[account(mut, close = creator, constraint = drop.mint == NATIVE_SOL || drop.token_program == MPL_CORE @ DropsError::WrongAccount)]
    pub drop: Box<Account<'info, Drop>>,
}

pub fn create_sol_drop_ix(ctx: Context<CreateSolDrop>, p: CreateDropParams) -> Result<()> {
    let a = &ctx.accounts;
    require!(!a.config.paused, DropsError::Paused);
    require!(p.amount_per_claim > 0 && p.claim_limit > 0, DropsError::BadAmounts);
    // Keep a fresh wallet above the rent minimum.
    require!(p.amount_per_claim >= MIN_SOL_PER_CLAIM, DropsError::TooLittleSol);
    let now = Clock::get()?.unix_timestamp;
    require!(p.expires_at > p.opens_at && p.expires_at > now, DropsError::BadWindow);
    require!(p.expires_at.checked_sub(p.opens_at).ok_or(DropsError::Overflow)? <= MAX_WINDOW_SECS, DropsError::BadWindow);
    let needed = p.amount_per_claim.checked_mul(p.claim_limit as u64).ok_or(DropsError::Overflow)?;
    let buffer = p.buffer_per_claim.checked_mul(p.claim_limit as u64).ok_or(DropsError::Overflow)?;

    if p.fee_lamports > 0 {
        system_program::transfer(
            CpiContext::new(a.system_program.key(), system_program::Transfer { from: a.creator.to_account_info(), to: a.treasury.to_account_info() }),
            p.fee_lamports,
        )?;
    }
    // The prize pool and the rent buffer both live on the drop account, on top of its rent.
    let into_drop = needed.checked_add(buffer).ok_or(DropsError::Overflow)?;
    system_program::transfer(
        CpiContext::new(a.system_program.key(), system_program::Transfer { from: a.creator.to_account_info(), to: a.drop.to_account_info() }),
        into_drop,
    )?;

    let creator = a.creator.key();
    let d = &mut ctx.accounts.drop;
    d.creator = creator;
    d.drop_id = p.drop_id;
    d.mint = NATIVE_SOL;
    d.token_program = NATIVE_SOL;
    d.amount_per_claim = p.amount_per_claim;
    d.claim_limit = p.claim_limit;
    d.claimed = 0;
    d.opens_at = p.opens_at;
    d.expires_at = p.expires_at;
    d.buffer_per_claim = p.buffer_per_claim;
    d.paused = false;
    d.bump = ctx.bumps.drop;
    msg!("sol drop {} created: {} x {} lamports", p.drop_id, p.claim_limit, p.amount_per_claim);
    Ok(())
}

pub fn payout_sol_ix(ctx: Context<PayoutSol>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let d = &a.drop;
    require!(!a.config.paused, DropsError::Paused);
    require!(!d.paused, DropsError::DropPaused);
    require!(now >= d.opens_at, DropsError::NotOpen);
    require!(now <= d.expires_at, DropsError::Expired);
    require!(d.claimed < d.claim_limit, DropsError::LimitReached);

    let drop_key = a.drop.key();
    let wallet = a.wallet.key();
    let amount = d.amount_per_claim;
    let r = &mut ctx.accounts.claim_record;
    r.drop = drop_key;
    r.wallet = wallet;
    r.paid_at = now;
    r.bump = ctx.bumps.claim_record;
    ctx.accounts.drop.claimed += 1;

    // The program owns the drop account, so it can debit it directly. Its rent and the SOL owed to
    // the remaining claims must stay; only buffer above that goes back to the relayer.
    let info = ctx.accounts.drop.to_account_info();
    let left = (ctx.accounts.drop.claim_limit - ctx.accounts.drop.claimed) as u64;
    let floor = Rent::get()?
        .minimum_balance(info.data_len())
        .checked_add(amount.checked_mul(left).ok_or(DropsError::Overflow)?)
        .ok_or(DropsError::Overflow)?;
    require!(info.lamports() >= floor.checked_add(amount).ok_or(DropsError::Overflow)?, DropsError::UnderFunded);
    info.sub_lamports(amount)?;
    ctx.accounts.wallet.add_lamports(amount)?;
    let back = ctx.accounts.drop.buffer_per_claim.min(info.lamports().saturating_sub(floor));
    if back > 0 {
        info.sub_lamports(back)?;
        ctx.accounts.payout_authority.add_lamports(back)?;
    }
    emit_cpi!(Paid { drop: drop_key, wallet, amount });
    Ok(())
}

/// Allowed only once the drop is expired or fully claimed. Everything on it (unclaimed SOL, unused
/// buffer and rent) goes back to the creator.
pub fn close_sol_drop_ix(ctx: Context<CloseSolDrop>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(ctx.accounts.drop.finished(now), DropsError::StillActive);
    msg!("sol drop {} closed: {} of {} claims paid", ctx.accounts.drop.drop_id, ctx.accounts.drop.claimed, ctx.accounts.drop.claim_limit);
    Ok(())
}
