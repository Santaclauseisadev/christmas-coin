//! The only thing the relayer can do: pay a drop's fixed amount to a wallet that hasn't claimed it,
//! while the drop is open and under its limit. Location and the other anti-cheat checks all happen
//! off chain before the relayer signs. On chain only the money rules apply, so a leaked relayer key
//! can never send more than `amount_per_claim` to any one wallet per drop.

use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::{self, AssociatedToken},
    token_interface::{self, Mint, TokenInterface, TransferChecked},
};

use crate::{constants::*, error::DropsError, events::Paid, state::*};

#[event_cpi]
#[derive(Accounts)]
pub struct Payout<'info> {
    /// The relayer. Signs, pays the transaction fee, and fronts rent that the buffer pays back.
    #[account(mut, address = config.payout_authority @ DropsError::NotPayoutAuthority)]
    pub payout_authority: Signer<'info>,
    #[account(seeds = [DROPS_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, DropsConfig>>,
    #[account(
        mut,
        seeds = [DROP_SEED, drop.creator.as_ref(), &drop.drop_id.to_le_bytes()],
        bump = drop.bump,
        has_one = mint @ DropsError::WrongAccount
    )]
    pub drop: Box<Account<'info, Drop>>,
    /// CHECK: the drop's vault.
    #[account(mut, address = associated_token::get_associated_token_address_with_program_id(&drop.key(), &mint.key(), &token_program.key()))]
    pub vault: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// CHECK: the claimer. Can be any address; the claim record is keyed on it.
    #[account(constraint = wallet.key() != drop.key() @ DropsError::WrongAccount)]
    pub wallet: UncheckedAccount<'info>,
    /// CHECK: the claimer's associated token account, created idempotently if needed.
    #[account(mut, address = associated_token::get_associated_token_address_with_program_id(&wallet.key(), &mint.key(), &token_program.key()))]
    pub wallet_token: UncheckedAccount<'info>,
    /// `init` fails when this wallet has already claimed this drop.
    #[account(
        init,
        payer = payout_authority,
        space = 8 + ClaimRecord::INIT_SPACE,
        seeds = [CLAIM_SEED, drop.key().as_ref(), wallet.key().as_ref()],
        bump
    )]
    pub claim_record: Box<Account<'info, ClaimRecord>>,
    #[account(address = drop.token_program @ DropsError::WrongAccount)]
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn payout_ix(ctx: Context<Payout>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let d = &a.drop;
    require!(!a.config.paused, DropsError::Paused);
    require!(!d.paused, DropsError::DropPaused);
    require!(now >= d.opens_at, DropsError::NotOpen);
    require!(now <= d.expires_at, DropsError::Expired);
    require!(d.claimed < d.claim_limit, DropsError::LimitReached);

    associated_token::create_idempotent(CpiContext::new(
        a.associated_token_program.key(),
        associated_token::Create {
            payer: a.payout_authority.to_account_info(),
            associated_token: a.wallet_token.to_account_info(),
            authority: a.wallet.to_account_info(),
            mint: a.mint.to_account_info(),
            system_program: a.system_program.to_account_info(),
            token_program: a.token_program.to_account_info(),
        },
    ))?;
    let id = d.drop_id.to_le_bytes();
    let bump = [d.bump];
    let seeds: [&[u8]; 4] = [DROP_SEED, d.creator.as_ref(), &id, &bump];
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            a.token_program.key(),
            TransferChecked {
                from: a.vault.to_account_info(),
                mint: a.mint.to_account_info(),
                to: a.wallet_token.to_account_info(),
                authority: a.drop.to_account_info(),
            },
            &[&seeds],
        ),
        d.amount_per_claim,
        a.mint.decimals,
    )?;

    let drop_key = a.drop.key();
    let wallet = a.wallet.key();
    let amount = d.amount_per_claim;
    let r = &mut ctx.accounts.claim_record;
    r.drop = drop_key;
    r.wallet = wallet;
    r.paid_at = now;
    r.bump = ctx.bumps.claim_record;
    ctx.accounts.drop.claimed += 1;
    emit_cpi!(Paid { drop: drop_key, wallet, amount });

    // After all CPIs: refund the relayer this claim's share of the buffer, without ever taking the
    // drop below its rent minimum.
    let info = ctx.accounts.drop.to_account_info();
    let floor = Rent::get()?.minimum_balance(info.data_len());
    let back = ctx.accounts.drop.buffer_per_claim.min(info.lamports().saturating_sub(floor));
    if back > 0 {
        info.sub_lamports(back)?;
        ctx.accounts.payout_authority.add_lamports(back)?;
    }
    Ok(())
}
