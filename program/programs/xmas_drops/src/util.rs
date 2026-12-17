//! Helpers shared by the instructions. Vaults and claimer token accounts are created idempotently
//! inside the same instruction, so Anchor can't deserialize them up front; this reads them by hand.

use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022::{
    self,
    extension::{transfer_fee::TransferFeeAmount, BaseStateWithExtensions, StateWithExtensions},
};

/// Returns a token account's balance and any Token-2022 transfer fee withheld in it (always zero
/// for classic Token). Token-2022's base layout is the classic 165-byte one, so one parser fits both.
pub fn token_amounts(account: &AccountInfo) -> Result<(u64, u64)> {
    let data = account.try_borrow_data()?;
    let a = StateWithExtensions::<spl_token_2022::state::Account>::unpack(&data)?;
    let withheld = a.get_extension::<TransferFeeAmount>().map(|t| u64::from(t.withheld_amount)).unwrap_or(0);
    Ok((a.base.amount, withheld))
}
