//! Everything about a token drop except paying out: a team wallet funds it from the treasury (with
//! the server's quote key co-signing), can pause it or end it early, and closes it once it's done.

use anchor_lang::{prelude::*, system_program};
use anchor_spl::{
    associated_token::{self, AssociatedToken},
    token_2022::spl_token_2022,
    token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked},
};

use crate::{constants::*, error::DropsError, state::*, util::token_amounts};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct CreateDropParams {
    pub drop_id: u64,
    pub amount_per_claim: u64,
    pub claim_limit: u32,
    pub opens_at: i64,
    pub expires_at: i64,
    /// Amount moved from the creator into the vault (tokens, or unused for SOL drops). With a
    /// transfer fee, send the gross amount: the vault has to end up with
    /// `amount_per_claim × claim_limit`.
    pub deposit: u64,
    /// Optional lamports sent to the configured treasury. The team's server always passes 0.
    pub fee_lamports: u64,
    pub buffer_per_claim: u64,
}

#[derive(Accounts)]
#[instruction(p: CreateDropParams)]
pub struct CreateDrop<'info> {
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
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = creator, token::token_program = token_program)]
    pub creator_token: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: the drop's associated token account. Created idempotently, since anyone can create an
    /// ATA for any owner and a strict `init` could be front-run.
    #[account(mut, address = associated_token::get_associated_token_address_with_program_id(&drop.key(), &mint.key(), &token_program.key()))]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: the configured treasury, which gets the optional fee.
    #[account(mut, address = config.treasury @ DropsError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Either the drop's creator or the admin.
#[derive(Accounts)]
pub struct PauseDrop<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [DROPS_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, DropsConfig>>,
    #[account(
        mut,
        constraint = authority.key() == drop.creator || authority.key() == config.admin @ DropsError::NotCreatorOrAdmin
    )]
    pub drop: Box<Account<'info, Drop>>,
}

#[derive(Accounts)]
pub struct EndEarly<'info> {
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator @ DropsError::NotCreator)]
    pub drop: Box<Account<'info, Drop>>,
}

#[derive(Accounts)]
pub struct CloseDrop<'info> {
    /// The creator or the admin. Pays to recreate the creator's token account if it's missing.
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
    #[account(mut, close = creator, has_one = mint @ DropsError::WrongAccount)]
    pub drop: Box<Account<'info, Drop>>,
    /// Writable because a Token-2022 vault's withheld fees get harvested to the mint before closing.
    #[account(mut, mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// CHECK: the drop's vault.
    #[account(mut, address = associated_token::get_associated_token_address_with_program_id(&drop.key(), &mint.key(), &token_program.key()))]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: the creator's associated token account, created idempotently if needed.
    #[account(mut, address = associated_token::get_associated_token_address_with_program_id(&creator.key(), &mint.key(), &token_program.key()))]
    pub creator_token: UncheckedAccount<'info>,
    #[account(address = drop.token_program @ DropsError::WrongAccount)]
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn create_drop_ix(ctx: Context<CreateDrop>, p: CreateDropParams) -> Result<()> {
    let a = &ctx.accounts;
    require!(!a.config.paused, DropsError::Paused);
    require!(p.amount_per_claim > 0 && p.claim_limit > 0, DropsError::BadAmounts);
    let now = Clock::get()?.unix_timestamp;
    require!(p.expires_at > p.opens_at && p.expires_at > now, DropsError::BadWindow);
    require!(p.expires_at.checked_sub(p.opens_at).ok_or(DropsError::Overflow)? <= MAX_WINDOW_SECS, DropsError::BadWindow);
    let needed = p.amount_per_claim.checked_mul(p.claim_limit as u64).ok_or(DropsError::Overflow)?;
    let buffer = p.buffer_per_claim.checked_mul(p.claim_limit as u64).ok_or(DropsError::Overflow)?;

    let tp = a.token_program.key();
    associated_token::create_idempotent(CpiContext::new(
        a.associated_token_program.key(),
        associated_token::Create {
            payer: a.creator.to_account_info(),
            associated_token: a.vault.to_account_info(),
            authority: a.drop.to_account_info(),
            mint: a.mint.to_account_info(),
            system_program: a.system_program.to_account_info(),
            token_program: a.token_program.to_account_info(),
        },
    ))?;
    if p.deposit > 0 {
        token_interface::transfer_checked(
            CpiContext::new(
                tp,
                TransferChecked {
                    from: a.creator_token.to_account_info(),
                    mint: a.mint.to_account_info(),
                    to: a.vault.to_account_info(),
                    authority: a.creator.to_account_info(),
                },
            ),
            p.deposit,
            a.mint.decimals,
        )?;
    }
    // Check what actually landed, since a Token-2022 transfer fee may have been taken.
    let (held, _) = token_amounts(&a.vault.to_account_info())?;
    require!(held >= needed, DropsError::UnderFunded);

    if p.fee_lamports > 0 {
        system_program::transfer(
            CpiContext::new(a.system_program.key(), system_program::Transfer { from: a.creator.to_account_info(), to: a.treasury.to_account_info() }),
            p.fee_lamports,
        )?;
    }
    // The rent buffer lives on the drop account on top of its rent. Each payout passes one share
    // to the relayer, and `close_drop` returns whatever is left.
    if buffer > 0 {
        system_program::transfer(
            CpiContext::new(a.system_program.key(), system_program::Transfer { from: a.creator.to_account_info(), to: a.drop.to_account_info() }),
            buffer,
        )?;
    }

    let mint = a.mint.key();
    let creator = a.creator.key();
    let d = &mut ctx.accounts.drop;
    d.creator = creator;
    d.drop_id = p.drop_id;
    d.mint = mint;
    d.token_program = tp;
    d.amount_per_claim = p.amount_per_claim;
    d.claim_limit = p.claim_limit;
    d.claimed = 0;
    d.opens_at = p.opens_at;
    d.expires_at = p.expires_at;
    d.buffer_per_claim = p.buffer_per_claim;
    d.paused = false;
    d.bump = ctx.bumps.drop;
    msg!("drop {} created: {} x {} of {}", p.drop_id, p.claim_limit, p.amount_per_claim, mint);
    Ok(())
}

pub fn pause_drop_ix(ctx: Context<PauseDrop>, paused: bool) -> Result<()> {
    ctx.accounts.drop.paused = paused;
    Ok(())
}

/// Moves expiry up to one hour from now (or to the opening time if that is later) so queued
/// payouts can still go through. It can only shorten a drop, never extend it.
pub fn end_early_ix(ctx: Context<EndEarly>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let d = &mut ctx.accounts.drop;
    let end = now.checked_add(END_EARLY_GRACE_SECS).ok_or(DropsError::Overflow)?.max(d.opens_at);
    require!(end < d.expires_at, DropsError::WouldNotShorten);
    d.expires_at = end;
    Ok(())
}

/// Allowed only once the drop is expired or fully claimed. Leftover tokens go to the creator's
/// token account; the vault's rent and the drop's lamports (rent plus unused buffer) go to the
/// creator.
pub fn close_drop_ix(ctx: Context<CloseDrop>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    require!(a.drop.finished(now), DropsError::StillActive);

    let creator_key = a.drop.creator;
    let id = a.drop.drop_id.to_le_bytes();
    let bump = [a.drop.bump];
    let seeds: [&[u8]; 4] = [DROP_SEED, creator_key.as_ref(), &id, &bump];
    let tp = a.token_program.key();

    let (left, withheld) = token_amounts(&a.vault.to_account_info())?;
    if left > 0 {
        associated_token::create_idempotent(CpiContext::new(
            a.associated_token_program.key(),
            associated_token::Create {
                payer: a.authority.to_account_info(),
                associated_token: a.creator_token.to_account_info(),
                authority: a.creator.to_account_info(),
                mint: a.mint.to_account_info(),
                system_program: a.system_program.to_account_info(),
                token_program: a.token_program.to_account_info(),
            },
        ))?;
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                tp,
                TransferChecked {
                    from: a.vault.to_account_info(),
                    mint: a.mint.to_account_info(),
                    to: a.creator_token.to_account_info(),
                    authority: a.drop.to_account_info(),
                },
                &[&seeds],
            ),
            left,
            a.mint.decimals,
        )?;
    }
    // Token-2022 won't close an account that still holds withheld transfer fees. Anyone may
    // harvest them to the mint, where the mint's fee authority can collect them.
    if withheld > 0 && tp == spl_token_2022::ID {
        token_interface::harvest_withheld_tokens_to_mint(
            CpiContext::new(
                tp,
                token_interface::HarvestWithheldTokensToMint { token_program_id: a.token_program.to_account_info(), mint: a.mint.to_account_info() },
            ),
            vec![a.vault.to_account_info()],
        )?;
    }
    token_interface::close_account(CpiContext::new_with_signer(
        tp,
        token_interface::CloseAccount { account: a.vault.to_account_info(), destination: a.creator.to_account_info(), authority: a.drop.to_account_info() },
        &[&seeds],
    ))?;
    msg!("drop {} closed: {} of {} claims paid, {} tokens returned", a.drop.drop_id, a.drop.claimed, a.drop.claim_limit, left);
    Ok(())
}
