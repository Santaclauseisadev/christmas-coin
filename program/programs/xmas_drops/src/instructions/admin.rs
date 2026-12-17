use anchor_lang::prelude::*;

use crate::{constants::*, error::DropsError, state::*};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct ConfigParams {
    /// Passes the admin role on (for example to a multisig). Can't be the default key.
    pub admin: Pubkey,
    pub payout_authority: Pubkey,
    pub quote_authority: Pubkey,
    pub treasury: Pubkey,
    pub paused: bool,
}

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + DropsConfig::INIT_SPACE, seeds = [DROPS_CONFIG_SEED], bump)]
    pub config: Account<'info, DropsConfig>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [DROPS_CONFIG_SEED], bump = config.bump, has_one = admin @ DropsError::NotAdmin)]
    pub config: Account<'info, DropsConfig>,
}

/// Runs once; whoever signs becomes the admin.
pub fn init_config_ix(ctx: Context<InitConfig>, payout_authority: Pubkey, quote_authority: Pubkey, treasury: Pubkey) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.payout_authority = payout_authority;
    c.quote_authority = quote_authority;
    c.treasury = treasury;
    c.paused = false;
    c.bump = ctx.bumps.config;
    Ok(())
}

/// Rotates keys (swap out a compromised relayer key here) and pauses or resumes the program.
pub fn set_config_ix(ctx: Context<SetConfig>, p: ConfigParams) -> Result<()> {
    require!(p.admin != Pubkey::default(), DropsError::WrongAccount);
    let c = &mut ctx.accounts.config;
    c.admin = p.admin;
    c.payout_authority = p.payout_authority;
    c.quote_authority = p.quote_authority;
    c.treasury = p.treasury;
    c.paused = p.paused;
    Ok(())
}
