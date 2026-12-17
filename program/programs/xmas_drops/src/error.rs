use anchor_lang::prelude::*;

#[error_code]
pub enum DropsError {
    #[msg("Drops are paused")]
    Paused,
    #[msg("This drop is paused")]
    DropPaused,
    #[msg("This drop has not opened yet")]
    NotOpen,
    #[msg("This drop has expired")]
    Expired,
    #[msg("This drop has paid its last claim")]
    LimitReached,
    #[msg("Only the drop's creator can do this")]
    NotCreator,
    #[msg("Only the admin can do this")]
    NotAdmin,
    #[msg("Only the drop's creator or the admin can do this")]
    NotCreatorOrAdmin,
    #[msg("Only the payout authority can do this")]
    NotPayoutAuthority,
    #[msg("The quote authority must co-sign")]
    NotQuoteAuthority,
    #[msg("The window must close after it opens, in the future, and within 31 days")]
    BadWindow,
    #[msg("The amount per claim and the claim limit must be above zero")]
    BadAmounts,
    #[msg("The vault holds less than the amount per claim times the claim limit")]
    UnderFunded,
    #[msg("The drop can still pay: wait for expiry or its last claim")]
    StillActive,
    #[msg("That would not end the drop any earlier")]
    WouldNotShorten,
    #[msg("Wrong treasury")]
    WrongTreasury,
    #[msg("Wrong account")]
    WrongAccount,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("A SOL drop pays at least 0.001 SOL a claim")]
    TooLittleSol,
    #[msg("An NFT's name or metadata address is empty or too long")]
    BadNftData,
}
