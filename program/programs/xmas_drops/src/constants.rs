//! PDA seeds and the fixed rules every drop follows.

/// The single `DropsConfig` account, `["drops_config"]`.
pub const DROPS_CONFIG_SEED: &[u8] = b"drops_config";
/// A drop, `["drop", creator, drop_id as u64 LE]`. For token prizes it is the authority of the
/// vault (its associated token account for the mint); it also carries the relayer's rent buffer as
/// lamports on top of its own rent.
pub const DROP_SEED: &[u8] = b"drop";
/// One wallet's claim on one drop, `["claim", drop, wallet]`. The account existing is the record.
pub const CLAIM_SEED: &[u8] = b"claim";

/// The longest a drop can run, from opening to expiry: 31 days.
pub const MAX_WINDOW_SECS: i64 = 31 * 24 * 3_600;
/// `end_early` keeps the drop open one more hour so payouts already queued by the relayer land.
pub const END_EARLY_GRACE_SECS: i64 = 3_600;

/// Marks a drop that pays plain SOL: its `mint` and `token_program` are both set to the system
/// program's address, which can never be a token mint.
pub const NATIVE_SOL: anchor_lang::prelude::Pubkey = anchor_lang::solana_program::system_program::ID;
/// SOL drops pay at least 0.001 SOL per claim, so a fresh wallet ends up above the rent minimum
/// (890,880 lamports).
pub const MIN_SOL_PER_CLAIM: u64 = 1_000_000;

/// Metaplex Core, the program NFT drops mint with.
pub const MPL_CORE: anchor_lang::prelude::Pubkey = anchor_lang::prelude::pubkey!("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
/// Core's `CreateV2` instruction and `Edition` plugin, as their enum positions.
pub const CORE_CREATE_V2: u8 = 20;
pub const CORE_PLUGIN_EDITION: u8 = 9;
/// Longest NFT name (before the " #<n>" suffix) and metadata URI.
pub const MAX_NFT_NAME: usize = 24;
pub const MAX_NFT_URI: usize = 200;
