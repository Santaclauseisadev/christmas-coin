//! NFT drops: every claim mints a new Metaplex Core NFT, named "<name> #<n>" and carrying an
//! Edition number, directly to the claimer. The creating wallet sets up the Core collection in the
//! same transaction as the drop and makes the drop (plus any sibling places) the collection's update
//! delegates; that delegation is what allows this program to add assets to it. The `Drop` account is
//! unchanged: `mint` holds the collection and `token_program` holds Metaplex Core's id. The drop only
//! carries the rent buffer (asset rent, claim record rent and the fee); there is no prize to deposit.
//!
//! The Core instruction (CreateV2) is encoded by hand, so the program needs no Metaplex crate.

use anchor_lang::{
    prelude::*,
    solana_program::{instruction::Instruction, program::invoke_signed},
};

use crate::{constants::*, error::DropsError, events::Paid, state::*, CreateDropParams};

#[derive(Accounts)]
#[instruction(p: CreateDropParams)]
pub struct CreateNftDrop<'info> {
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
    /// CHECK: the Core collection the NFTs go into, created earlier in the same transaction.
    #[account(owner = MPL_CORE @ DropsError::WrongAccount)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: the configured treasury, which gets the optional fee.
    #[account(mut, address = config.treasury @ DropsError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct PayoutNft<'info> {
    /// The relayer. Signs, pays the transaction fee and the rents, and is repaid from the buffer.
    #[account(mut, address = config.payout_authority @ DropsError::NotPayoutAuthority)]
    pub payout_authority: Signer<'info>,
    #[account(seeds = [DROPS_CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, DropsConfig>>,
    #[account(
        mut,
        seeds = [DROP_SEED, drop.creator.as_ref(), &drop.drop_id.to_le_bytes()],
        bump = drop.bump,
        constraint = drop.token_program == MPL_CORE @ DropsError::WrongAccount
    )]
    pub drop: Box<Account<'info, Drop>>,
    /// CHECK: the drop's collection.
    #[account(mut, address = drop.mint @ DropsError::WrongAccount)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: the new NFT's account: a fresh keypair that signs, created by Core.
    #[account(mut)]
    pub asset: Signer<'info>,
    /// CHECK: the claimer, who receives the NFT. Any address except the drop and the relayer.
    #[account(constraint = wallet.key() != drop.key() && wallet.key() != payout_authority.key() @ DropsError::WrongAccount)]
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
    /// CHECK: Metaplex Core.
    #[account(address = MPL_CORE)]
    pub mpl_core: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn create_nft_drop_ix(ctx: Context<CreateNftDrop>, p: CreateDropParams) -> Result<()> {
    let a = &ctx.accounts;
    require!(!a.config.paused, DropsError::Paused);
    // Each claim gets exactly one NFT.
    require!(p.amount_per_claim == 1 && p.claim_limit > 0, DropsError::BadAmounts);
    let now = Clock::get()?.unix_timestamp;
    require!(p.expires_at > p.opens_at && p.expires_at > now, DropsError::BadWindow);
    require!(p.expires_at.checked_sub(p.opens_at).ok_or(DropsError::Overflow)? <= MAX_WINDOW_SECS, DropsError::BadWindow);
    let buffer = p.buffer_per_claim.checked_mul(p.claim_limit as u64).ok_or(DropsError::Overflow)?;

    if p.fee_lamports > 0 {
        anchor_lang::system_program::transfer(
            CpiContext::new(a.system_program.key(), anchor_lang::system_program::Transfer { from: a.creator.to_account_info(), to: a.treasury.to_account_info() }),
            p.fee_lamports,
        )?;
    }
    if buffer > 0 {
        anchor_lang::system_program::transfer(
            CpiContext::new(a.system_program.key(), anchor_lang::system_program::Transfer { from: a.creator.to_account_info(), to: a.drop.to_account_info() }),
            buffer,
        )?;
    }

    let creator = a.creator.key();
    let collection = a.collection.key();
    let d = &mut ctx.accounts.drop;
    d.creator = creator;
    d.drop_id = p.drop_id;
    d.mint = collection;
    d.token_program = MPL_CORE;
    d.amount_per_claim = 1;
    d.claim_limit = p.claim_limit;
    d.claimed = 0;
    d.opens_at = p.opens_at;
    d.expires_at = p.expires_at;
    d.buffer_per_claim = p.buffer_per_claim;
    d.paused = false;
    d.bump = ctx.bumps.drop;
    msg!("nft drop {} created: {} claims in collection {}", p.drop_id, p.claim_limit, collection);
    Ok(())
}

fn put_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

/// Builds Core's CreateV2 data: an asset with a single plugin, Edition { number }.
fn create_v2_data(name: &str, uri: &str, edition: u32) -> Vec<u8> {
    let mut d = vec![CORE_CREATE_V2, 0 /* DataState::AccountState */];
    put_str(&mut d, name);
    put_str(&mut d, uri);
    d.push(1); // plugins: Some
    d.extend_from_slice(&1u32.to_le_bytes()); // one
    d.push(CORE_PLUGIN_EDITION);
    d.extend_from_slice(&edition.to_le_bytes());
    d.push(0); // its authority: None (Core's default)
    d.push(0); // external plugin adapters: None
    d
}

pub fn payout_nft_ix(ctx: Context<PayoutNft>, name: String, uri: String) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(name.len() <= MAX_NFT_NAME && uri.len() <= MAX_NFT_URI && !name.is_empty() && !uri.is_empty(), DropsError::BadNftData);
    {
        let a = &ctx.accounts;
        let d = &a.drop;
        require!(!a.config.paused, DropsError::Paused);
        require!(!d.paused, DropsError::DropPaused);
        require!(now >= d.opens_at, DropsError::NotOpen);
        require!(now <= d.expires_at, DropsError::Expired);
        require!(d.claimed < d.claim_limit, DropsError::LimitReached);
    }
    let number = ctx.accounts.drop.claimed + 1;
    let full = format!("{} #{}", name, number);

    let a = &ctx.accounts;
    let none = a.mpl_core.key();
    let ix = Instruction {
        program_id: MPL_CORE,
        accounts: vec![
            AccountMeta::new(a.asset.key(), true),
            AccountMeta::new(a.collection.key(), false),
            AccountMeta::new_readonly(a.drop.key(), true), // authority: the collection's update delegate
            AccountMeta::new(a.payout_authority.key(), true),
            AccountMeta::new_readonly(a.wallet.key(), false), // owner
            AccountMeta::new_readonly(none, false),           // update authority: None (the collection's)
            AccountMeta::new_readonly(a.system_program.key(), false),
            AccountMeta::new_readonly(none, false), // log wrapper: None
        ],
        data: create_v2_data(&full, &uri, number),
    };
    let creator = a.drop.creator;
    let id = a.drop.drop_id.to_le_bytes();
    let bump = [a.drop.bump];
    let seeds: [&[u8]; 4] = [DROP_SEED, creator.as_ref(), &id, &bump];
    invoke_signed(
        &ix,
        &[
            a.asset.to_account_info(),
            a.collection.to_account_info(),
            a.drop.to_account_info(),
            a.payout_authority.to_account_info(),
            a.wallet.to_account_info(),
            a.mpl_core.to_account_info(),
            a.system_program.to_account_info(),
        ],
        &[&seeds],
    )?;

    let drop_key = a.drop.key();
    let wallet = a.wallet.key();
    let r = &mut ctx.accounts.claim_record;
    r.drop = drop_key;
    r.wallet = wallet;
    r.paid_at = now;
    r.bump = ctx.bumps.claim_record;
    ctx.accounts.drop.claimed = number;
    emit_cpi!(Paid { drop: drop_key, wallet, amount: 1 });

    // Refund the relayer this claim's share of the buffer, without taking the drop below its rent.
    let info = ctx.accounts.drop.to_account_info();
    let floor = Rent::get()?.minimum_balance(info.data_len());
    let back = ctx.accounts.drop.buffer_per_claim.min(info.lamports().saturating_sub(floor));
    if back > 0 {
        info.sub_lamports(back)?;
        ctx.accounts.payout_authority.add_lamports(back)?;
    }
    Ok(())
}
