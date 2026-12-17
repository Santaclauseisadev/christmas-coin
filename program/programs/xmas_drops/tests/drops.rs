//! End-to-end tests for the drops program in LiteSVM: drop creation needing the quote key's
//! co-signature, funding with Token and with Token-2022 (including a transfer fee), payouts with
//! their limits and the relayer's rent refund, pausing, ending early, closing, SOL drops, and NFT drops minted with
//! Metaplex Core (loaded from `tests/fixtures/mpl_core.so`).
//! Build first (`anchor build` from `program/`): the tests load the compiled program from
//! `target/deploy`.

use anchor_lang::{
    prelude::{Clock, Pubkey},
    solana_program::{instruction::Instruction, system_instruction},
    AccountDeserialize, InstructionData, Space, ToAccountMetas,
};
use anchor_spl::{associated_token::spl_associated_token_account, token::spl_token, token_2022::spl_token_2022};
use xmas_drops::{
    constants::*,
    error::DropsError,
    state::{ClaimRecord, Drop, DropsConfig},
    ConfigParams, CreateDropParams,
};
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use spl_token_2022::extension::{
    transfer_fee::TransferFeeAmount, BaseStateWithExtensions, ExtensionType, StateWithExtensions,
};

const SOL: u64 = 1_000_000_000;
const DROPS: Pubkey = xmas_drops::ID;
const TOKEN: Pubkey = spl_token::ID;
const T22: Pubkey = spl_token_2022::ID;
const T0: i64 = 1_790_000_000;
const DAY: i64 = 86_400;
/// Covers a claimer's token account (2,039,280 lamports on Token) plus the claim record
/// (1,454,640): about 0.0035 SOL a claim.
const BUFFER: u64 = 4_000_000;
/// One signature, no priority fee.
const TX_FEE: u64 = 5_000;
/// Anchor's "account not signed".
const NOT_SIGNED: u32 = 3010;
/// The system program's "account already in use", from `init` on an existing claim record.
const ALREADY_IN_USE: u32 = 0;

type TxResult = Result<(), u32>;

fn code(e: DropsError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

fn send(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> TxResult {
    let mut signers: Vec<&Keypair> = vec![payer];
    signers.extend_from_slice(extra);
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &svm.latest_blockhash());
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &signers).unwrap();
    let res = svm.send_transaction(tx);
    svm.expire_blockhash();
    match res {
        Ok(_) => Ok(()),
        Err(e) => {
            let text = format!("{:?}", e.err);
            if std::env::var("DROPS_LOGS").is_ok() {
                eprintln!("{}\n{}", text, e.meta.logs.join("\n"));
            }
            Err(text
                .find("Custom(")
                .and_then(|i| text[i + 7..].split(')').next()?.parse::<u32>().ok())
                .unwrap_or_else(|| {
                    eprintln!("{}\n{}", text, e.meta.logs.join("\n"));
                    u32::MAX
                }))
        }
    }
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &DROPS).0
}

fn ata(owner: &Pubkey, mint: &Pubkey, program: &Pubkey) -> Pubkey {
    anchor_spl::associated_token::get_associated_token_address_with_program_id(owner, mint, program)
}

fn config_pda() -> Pubkey {
    pda(&[DROPS_CONFIG_SEED])
}

fn drop_pda(creator: &Pubkey, id: u64) -> Pubkey {
    pda(&[DROP_SEED, creator.as_ref(), &id.to_le_bytes()])
}

fn claim_pda(drop: &Pubkey, wallet: &Pubkey) -> Pubkey {
    pda(&[CLAIM_SEED, drop.as_ref(), wallet.as_ref()])
}

/// A token account's amount and the Token-2022 fee withheld in it.
fn balance(svm: &LiteSVM, address: &Pubkey) -> (u64, u64) {
    let acc = svm.get_account(address).unwrap();
    let s = StateWithExtensions::<spl_token_2022::state::Account>::unpack(&acc.data).unwrap();
    (s.base.amount, s.get_extension::<TransferFeeAmount>().map(|t| u64::from(t.withheld_amount)).unwrap_or(0))
}

fn lamports(svm: &LiteSVM, address: &Pubkey) -> u64 {
    svm.get_account(address).map(|a| a.lamports).unwrap_or(0)
}

fn exists(svm: &LiteSVM, address: &Pubkey) -> bool {
    svm.get_account(address).map(|a| a.lamports > 0).unwrap_or(false)
}

fn read<T: AccountDeserialize>(svm: &LiteSVM, address: &Pubkey) -> T {
    T::try_deserialize(&mut svm.get_account(address).unwrap().data.as_slice()).unwrap()
}

fn set_time(svm: &mut LiteSVM, t: i64) {
    let mut c = svm.get_sysvar::<Clock>();
    c.unix_timestamp = t;
    svm.set_sysvar::<Clock>(&c);
}

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    relayer: Keypair,
    quote: Keypair,
    treasury: Pubkey,
    creator: Keypair,
}

/// Six decimals, `fee_bps` as a Token-2022 transfer fee when given; 1e12 minted to the creator.
fn make_mint(env: &mut Env, program: Pubkey, fee_bps: Option<u16>) -> Pubkey {
    let mint = Keypair::new();
    let auth = env.admin.pubkey();
    let len = match fee_bps {
        Some(_) => ExtensionType::try_calculate_account_len::<spl_token_2022::state::Mint>(&[ExtensionType::TransferFeeConfig]).unwrap(),
        None => 82,
    };
    let rent = env.svm.minimum_balance_for_rent_exemption(len);
    let mut ixs = vec![system_instruction::create_account(&auth, &mint.pubkey(), rent, len as u64, &program)];
    if let Some(bps) = fee_bps {
        ixs.push(
            spl_token_2022::extension::transfer_fee::instruction::initialize_transfer_fee_config(&T22, &mint.pubkey(), Some(&auth), Some(&auth), bps, u64::MAX)
                .unwrap(),
        );
    }
    ixs.push(spl_token_2022::instruction::initialize_mint2(&program, &mint.pubkey(), &auth, None, 6).unwrap());
    let creator_ata = ata(&env.creator.pubkey(), &mint.pubkey(), &program);
    ixs.push(spl_associated_token_account::instruction::create_associated_token_account(&auth, &env.creator.pubkey(), &mint.pubkey(), &program));
    ixs.push(spl_token_2022::instruction::mint_to(&program, &mint.pubkey(), &creator_ata, &auth, &[], 1_000_000_000_000).unwrap());
    let admin = env.admin.insecure_clone();
    send(&mut env.svm, &ixs, &admin, &[&mint]).expect("mint");
    mint.pubkey()
}

fn setup() -> Env {
    let mut svm = LiteSVM::new();
    svm.add_program(DROPS, include_bytes!("../../../target/deploy/xmas_drops.so")).unwrap();
    let (admin, relayer, quote, creator) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
    for k in [&admin, &relayer, &quote, &creator] {
        svm.airdrop(&k.pubkey(), 1_000 * SOL).unwrap();
    }
    set_time(&mut svm, T0);
    let treasury = Keypair::new().pubkey();
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::InitConfig { payout_authority: relayer.pubkey(), quote_authority: quote.pubkey(), treasury }.data(),
        xmas_drops::accounts::InitConfig { admin: admin.pubkey(), config: config_pda(), system_program: anchor_lang::system_program::ID }
            .to_account_metas(None),
    );
    send(&mut svm, &[ix], &admin, &[]).expect("init config");
    Env { svm, admin, relayer, quote, treasury, creator }
}

/// Opens now, a week long, `limit` claims of `amount`, funded exactly.
fn params(id: u64, amount: u64, limit: u32) -> CreateDropParams {
    CreateDropParams {
        drop_id: id,
        amount_per_claim: amount,
        claim_limit: limit,
        opens_at: T0,
        expires_at: T0 + 7 * DAY,
        deposit: amount * limit as u64,
        fee_lamports: SOL / 10,
        buffer_per_claim: BUFFER,
    }
}

fn create_ix(env: &Env, mint: Pubkey, program: Pubkey, p: CreateDropParams, quote: Pubkey, quote_signs: bool) -> Instruction {
    let creator = env.creator.pubkey();
    let drop = drop_pda(&creator, p.drop_id);
    let mut metas = xmas_drops::accounts::CreateDrop {
        creator,
        quote_authority: quote,
        config: config_pda(),
        drop,
        mint,
        creator_token: ata(&creator, &mint, &program),
        vault: ata(&drop, &mint, &program),
        treasury: env.treasury,
        token_program: program,
        associated_token_program: spl_associated_token_account::program::ID,
        system_program: anchor_lang::system_program::ID,
    }
    .to_account_metas(None);
    if !quote_signs {
        metas[1].is_signer = false;
    }
    Instruction::new_with_bytes(DROPS, &xmas_drops::instruction::CreateDrop { params: p }.data(), metas)
}

fn create(env: &mut Env, mint: Pubkey, program: Pubkey, p: CreateDropParams) -> TxResult {
    let ix = create_ix(env, mint, program, p, env.quote.pubkey(), true);
    let (creator, quote) = (env.creator.insecure_clone(), env.quote.insecure_clone());
    send(&mut env.svm, &[ix], &creator, &[&quote])
}

fn payout_ix(drop: Pubkey, mint: Pubkey, program: Pubkey, wallet: Pubkey, signer: Pubkey) -> Instruction {
    Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::Payout {}.data(),
        xmas_drops::accounts::Payout {
            payout_authority: signer,
            config: config_pda(),
            drop,
            vault: ata(&drop, &mint, &program),
            mint,
            wallet,
            wallet_token: ata(&wallet, &mint, &program),
            claim_record: claim_pda(&drop, &wallet),
            token_program: program,
            associated_token_program: spl_associated_token_account::program::ID,
            system_program: anchor_lang::system_program::ID,
            event_authority: pda(&[b"__event_authority"]),
            program: DROPS,
        }
        .to_account_metas(None),
    )
}

fn pay(env: &mut Env, drop: Pubkey, mint: Pubkey, program: Pubkey, wallet: Pubkey) -> TxResult {
    let ix = payout_ix(drop, mint, program, wallet, env.relayer.pubkey());
    let relayer = env.relayer.insecure_clone();
    send(&mut env.svm, &[ix], &relayer, &[])
}

fn pause(env: &mut Env, drop: Pubkey, who: &Keypair, paused: bool) -> TxResult {
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::PauseDrop { paused }.data(),
        xmas_drops::accounts::PauseDrop { authority: who.pubkey(), config: config_pda(), drop }.to_account_metas(None),
    );
    send(&mut env.svm, &[ix], who, &[])
}

fn end_early(env: &mut Env, drop: Pubkey, who: &Keypair) -> TxResult {
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::EndEarly {}.data(),
        xmas_drops::accounts::EndEarly { creator: who.pubkey(), drop }.to_account_metas(None),
    );
    send(&mut env.svm, &[ix], who, &[])
}

fn close(env: &mut Env, drop: Pubkey, mint: Pubkey, program: Pubkey, who: &Keypair) -> TxResult {
    let creator = env.creator.pubkey();
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::CloseDrop {}.data(),
        xmas_drops::accounts::CloseDrop {
            authority: who.pubkey(),
            config: config_pda(),
            creator,
            drop,
            mint,
            vault: ata(&drop, &mint, &program),
            creator_token: ata(&creator, &mint, &program),
            token_program: program,
            associated_token_program: spl_associated_token_account::program::ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut env.svm, &[ix], who, &[])
}

fn set_config(env: &mut Env, who: &Keypair, p: ConfigParams) -> TxResult {
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::SetConfig { params: p }.data(),
        xmas_drops::accounts::SetConfig { admin: who.pubkey(), config: config_pda() }.to_account_metas(None),
    );
    send(&mut env.svm, &[ix], who, &[])
}

fn current_config(env: &Env) -> ConfigParams {
    let c: DropsConfig = read(&env.svm, &config_pda());
    ConfigParams { admin: c.admin, payout_authority: c.payout_authority, quote_authority: c.quote_authority, treasury: c.treasury, paused: c.paused }
}

/// A Token drop of `limit` claims of 1,000 tokens, created and funded.
fn token_drop(env: &mut Env, id: u64, limit: u32) -> (Pubkey, Pubkey) {
    let mint = make_mint(env, TOKEN, None);
    create(env, mint, TOKEN, params(id, 1_000, limit)).expect("create");
    (drop_pda(&env.creator.pubkey(), id), mint)
}

#[test]
fn create_needs_the_quote_cosignature() {
    let mut env = setup();
    let mint = make_mint(&mut env, TOKEN, None);
    let creator = env.creator.insecure_clone();

    // The quote key's account passed but not signed.
    let ix = create_ix(&env, mint, TOKEN, params(1, 1_000, 10), env.quote.pubkey(), false);
    assert_eq!(send(&mut env.svm, &[ix], &creator, &[]), Err(NOT_SIGNED));
    // Someone else's key in its place.
    let fake = Keypair::new();
    let ix = create_ix(&env, mint, TOKEN, params(1, 1_000, 10), fake.pubkey(), true);
    assert_eq!(send(&mut env.svm, &[ix], &creator, &[&fake]), Err(code(DropsError::NotQuoteAuthority)));

    let treasury_before = lamports(&env.svm, &env.treasury);
    let creator_before = balance(&env.svm, &ata(&creator.pubkey(), &mint, &TOKEN)).0;
    create(&mut env, mint, TOKEN, params(1, 1_000, 10)).expect("create with both signatures");
    let drop = drop_pda(&creator.pubkey(), 1);
    let d: Drop = read(&env.svm, &drop);
    assert_eq!((d.creator, d.drop_id, d.mint, d.token_program), (creator.pubkey(), 1, mint, TOKEN));
    assert_eq!((d.amount_per_claim, d.claim_limit, d.claimed, d.opens_at, d.expires_at), (1_000, 10, 0, T0, T0 + 7 * DAY));
    assert_eq!(d.buffer_per_claim, BUFFER);
    assert_eq!(balance(&env.svm, &ata(&drop, &mint, &TOKEN)).0, 10_000);
    assert_eq!(balance(&env.svm, &ata(&creator.pubkey(), &mint, &TOKEN)).0, creator_before - 10_000);
    assert_eq!(lamports(&env.svm, &env.treasury), treasury_before + SOL / 10);
    let drop_rent = env.svm.minimum_balance_for_rent_exemption(8 + Drop::INIT_SPACE);
    assert_eq!(lamports(&env.svm, &drop), drop_rent + 10 * BUFFER);

    // The same id again: the drop already exists.
    assert_eq!(create(&mut env, mint, TOKEN, params(1, 1_000, 10)), Err(ALREADY_IN_USE));
}

#[test]
fn create_checks_terms_and_funding() {
    let mut env = setup();
    let mint = make_mint(&mut env, TOKEN, None);
    let bad = |f: &dyn Fn(&mut CreateDropParams)| {
        let mut p = params(2, 1_000, 10);
        f(&mut p);
        p
    };
    assert_eq!(create(&mut env, mint, TOKEN, bad(&|p| p.amount_per_claim = 0)), Err(code(DropsError::BadAmounts)));
    assert_eq!(create(&mut env, mint, TOKEN, bad(&|p| p.claim_limit = 0)), Err(code(DropsError::BadAmounts)));
    assert_eq!(create(&mut env, mint, TOKEN, bad(&|p| p.expires_at = p.opens_at)), Err(code(DropsError::BadWindow)));
    assert_eq!(
        create(&mut env, mint, TOKEN, bad(&|p| {
            p.opens_at = T0 - 2 * DAY;
            p.expires_at = T0;
        })),
        Err(code(DropsError::BadWindow))
    );
    assert_eq!(create(&mut env, mint, TOKEN, bad(&|p| p.expires_at = p.opens_at + MAX_WINDOW_SECS + 1)), Err(code(DropsError::BadWindow)));
    assert_eq!(create(&mut env, mint, TOKEN, bad(&|p| p.deposit -= 1)), Err(code(DropsError::UnderFunded)));
    assert_eq!(create(&mut env, mint, TOKEN, bad(&|p| p.amount_per_claim = u64::MAX)), Err(code(DropsError::Overflow)));

    // Exactly 31 days is fine; so is an opening in the future.
    create(&mut env, mint, TOKEN, bad(&|p| p.expires_at = p.opens_at + MAX_WINDOW_SECS)).expect("31 days");
    create(&mut env, mint, TOKEN, {
        let mut p = params(3, 1_000, 10);
        p.opens_at = T0 + DAY;
        p.expires_at = T0 + 2 * DAY;
        p
    })
    .expect("future opening");

    // Paused config: no new drops.
    let admin = env.admin.insecure_clone();
    let mut c = current_config(&env);
    c.paused = true;
    set_config(&mut env, &admin, c).unwrap();
    assert_eq!(create(&mut env, mint, TOKEN, params(4, 1_000, 10)), Err(code(DropsError::Paused)));
}

#[test]
fn token_2022_transfer_fee_deposit_must_be_gross() {
    let mut env = setup();
    // 1%: 99,000 × 10 needs 990,000 in the vault, which a 1,000,000 deposit leaves exactly.
    let mint = make_mint(&mut env, T22, Some(100));
    let mut p = params(5, 99_000, 10);
    p.deposit = 990_000;
    assert_eq!(create(&mut env, mint, T22, p), Err(code(DropsError::UnderFunded)), "net amount sent");
    p.deposit = 999_999;
    assert_eq!(create(&mut env, mint, T22, p), Err(code(DropsError::UnderFunded)), "one short of gross");
    p.deposit = 1_000_000;
    create(&mut env, mint, T22, p).expect("gross deposit");
    let drop = drop_pda(&env.creator.pubkey(), 5);
    let vault = ata(&drop, &mint, &T22);
    assert_eq!(balance(&env.svm, &vault), (990_000, 10_000));

    // A payout takes the fee from what the claimer gets.
    let wallet = Keypair::new().pubkey();
    pay(&mut env, drop, mint, T22, wallet).expect("payout");
    assert_eq!(balance(&env.svm, &ata(&wallet, &mint, &T22)), (99_000 - 990, 990));
    assert_eq!(balance(&env.svm, &vault).0, 891_000);

    // Close after expiry: the vault's withheld fee is harvested so it can close; the rest returns.
    let creator = env.creator.insecure_clone();
    let creator_ata = ata(&creator.pubkey(), &mint, &T22);
    let before = balance(&env.svm, &creator_ata).0;
    set_time(&mut env.svm, T0 + 7 * DAY + 1);
    close(&mut env, drop, mint, T22, &creator).expect("close token-2022 drop");
    assert_eq!(balance(&env.svm, &creator_ata).0, before + 891_000 - 8_910);
    assert!(!exists(&env.svm, &vault) && !exists(&env.svm, &drop));
}

#[test]
fn payout_pays_creates_the_account_and_refunds_the_buffer() {
    let mut env = setup();
    let (drop, mint) = token_drop(&mut env, 7, 10);
    let wallet = Keypair::new().pubkey();
    let wallet_ata = ata(&wallet, &mint, &TOKEN);
    assert!(!exists(&env.svm, &wallet_ata));
    let relayer = env.relayer.pubkey();
    let (relayer_before, drop_before) = (lamports(&env.svm, &relayer), lamports(&env.svm, &drop));

    pay(&mut env, drop, mint, TOKEN, wallet).expect("payout");
    assert_eq!(balance(&env.svm, &wallet_ata).0, 1_000);
    assert_eq!(balance(&env.svm, &ata(&drop, &mint, &TOKEN)).0, 9_000);
    let d: Drop = read(&env.svm, &drop);
    assert_eq!(d.claimed, 1);
    let r: ClaimRecord = read(&env.svm, &claim_pda(&drop, &wallet));
    assert_eq!((r.drop, r.wallet, r.paid_at), (drop, wallet, T0));
    // The relayer fronted the token account and the record, and got the buffer back.
    let rent = lamports(&env.svm, &wallet_ata) + lamports(&env.svm, &claim_pda(&drop, &wallet));
    assert_eq!(lamports(&env.svm, &relayer), relayer_before - TX_FEE - rent + BUFFER);
    assert!(BUFFER >= rent, "the test buffer covers the rent");
    assert_eq!(lamports(&env.svm, &drop), drop_before - BUFFER);

    // A wallet whose token account already exists is paid too.
    let ix = spl_associated_token_account::instruction::create_associated_token_account(&env.admin.pubkey(), &env.admin.pubkey(), &mint, &TOKEN);
    let admin = env.admin.insecure_clone();
    send(&mut env.svm, &[ix], &admin, &[]).unwrap();
    pay(&mut env, drop, mint, TOKEN, admin.pubkey()).expect("payout to an existing account");
    assert_eq!(balance(&env.svm, &ata(&admin.pubkey(), &mint, &TOKEN)).0, 1_000);
}

#[test]
fn one_claim_per_wallet_and_only_the_relayer_pays() {
    let mut env = setup();
    let (drop, mint) = token_drop(&mut env, 8, 10);
    let wallet = Keypair::new().pubkey();
    pay(&mut env, drop, mint, TOKEN, wallet).expect("first claim");
    assert_eq!(pay(&mut env, drop, mint, TOKEN, wallet), Err(ALREADY_IN_USE), "second claim");
    assert_eq!(balance(&env.svm, &ata(&wallet, &mint, &TOKEN)).0, 1_000);

    // Anyone else signing as payout authority.
    let thief = Keypair::new();
    env.svm.airdrop(&thief.pubkey(), SOL).unwrap();
    let ix = payout_ix(drop, mint, TOKEN, thief.pubkey(), thief.pubkey());
    assert_eq!(send(&mut env.svm, &[ix], &thief, &[]), Err(code(DropsError::NotPayoutAuthority)));
    // Nor the creator.
    let creator = env.creator.insecure_clone();
    let ix = payout_ix(drop, mint, TOKEN, creator.pubkey(), creator.pubkey());
    assert_eq!(send(&mut env.svm, &[ix], &creator, &[]), Err(code(DropsError::NotPayoutAuthority)));

    // A rotated relayer key: the old one stops, the new one pays.
    let new_relayer = Keypair::new();
    env.svm.airdrop(&new_relayer.pubkey(), SOL).unwrap();
    let admin = env.admin.insecure_clone();
    let mut c = current_config(&env);
    c.payout_authority = new_relayer.pubkey();
    assert_eq!(set_config(&mut env, &thief, c), Err(code(DropsError::NotAdmin)));
    set_config(&mut env, &admin, c).unwrap();
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::NotPayoutAuthority)));
    let ix = payout_ix(drop, mint, TOKEN, Keypair::new().pubkey(), new_relayer.pubkey());
    send(&mut env.svm, &[ix], &new_relayer, &[]).expect("new relayer pays");
}

#[test]
fn payout_only_inside_the_window() {
    let mut env = setup();
    let mint = make_mint(&mut env, TOKEN, None);
    let mut p = params(9, 1_000, 10);
    p.opens_at = T0 + DAY;
    p.expires_at = T0 + 2 * DAY;
    create(&mut env, mint, TOKEN, p).unwrap();
    let drop = drop_pda(&env.creator.pubkey(), 9);
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::NotOpen)));
    set_time(&mut env.svm, T0 + DAY);
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).expect("at opening");
    set_time(&mut env.svm, T0 + 2 * DAY);
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).expect("at expiry");
    set_time(&mut env.svm, T0 + 2 * DAY + 1);
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::Expired)));
}

#[test]
fn payout_stops_at_the_limit() {
    let mut env = setup();
    let (drop, mint) = token_drop(&mut env, 10, 2);
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).unwrap();
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).unwrap();
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::LimitReached)));
    assert_eq!(balance(&env.svm, &ata(&drop, &mint, &TOKEN)).0, 0);
    // The whole buffer went to the relayer; the drop keeps just its rent.
    let drop_rent = env.svm.minimum_balance_for_rent_exemption(8 + Drop::INIT_SPACE);
    assert_eq!(lamports(&env.svm, &drop), drop_rent);
}

#[test]
fn pauses_block_payouts() {
    let mut env = setup();
    let (drop, mint) = token_drop(&mut env, 11, 10);
    let (creator, admin) = (env.creator.insecure_clone(), env.admin.insecure_clone());
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    assert_eq!(pause(&mut env, drop, &stranger, true), Err(code(DropsError::NotCreatorOrAdmin)));

    pause(&mut env, drop, &creator, true).unwrap();
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::DropPaused)));
    pause(&mut env, drop, &creator, false).unwrap();
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).expect("unpaused by creator");

    pause(&mut env, drop, &admin, true).unwrap();
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::DropPaused)));
    pause(&mut env, drop, &admin, false).unwrap();

    // The whole program.
    let mut c = current_config(&env);
    c.paused = true;
    set_config(&mut env, &admin, c).unwrap();
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::Paused)));
    c.paused = false;
    set_config(&mut env, &admin, c).unwrap();
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).expect("unpaused config");
    assert_eq!(read::<Drop>(&env.svm, &drop).claimed, 2);
}

#[test]
fn end_early_only_shortens_and_keeps_an_hour() {
    let mut env = setup();
    let (drop, mint) = token_drop(&mut env, 12, 10);
    let creator = env.creator.insecure_clone();
    let admin = env.admin.insecure_clone();
    assert_eq!(end_early(&mut env, drop, &admin), Err(code(DropsError::NotCreator)));

    set_time(&mut env.svm, T0 + DAY);
    end_early(&mut env, drop, &creator).expect("end early");
    assert_eq!(read::<Drop>(&env.svm, &drop).expires_at, T0 + DAY + END_EARLY_GRACE_SECS);
    // Not again: it would not shorten.
    set_time(&mut env.svm, T0 + DAY + 60);
    assert_eq!(end_early(&mut env, drop, &creator), Err(code(DropsError::WouldNotShorten)));
    // Queued payouts still land inside the hour; after it, none.
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).expect("inside the hour");
    set_time(&mut env.svm, T0 + DAY + END_EARLY_GRACE_SECS + 1);
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(code(DropsError::Expired)));

    // A drop ending in 30 minutes cannot be "ended early" to an hour from now.
    let mut p = params(13, 1_000, 10);
    let now = T0 + 2 * DAY;
    set_time(&mut env.svm, now);
    p.opens_at = now;
    p.expires_at = now + 1_800;
    create(&mut env, mint, TOKEN, p).unwrap();
    assert_eq!(end_early(&mut env, drop_pda(&creator.pubkey(), 13), &creator), Err(code(DropsError::WouldNotShorten)));

    // Not yet open: expiry moves to the opening at the earliest.
    let mut p = params(14, 1_000, 10);
    p.opens_at = now + 5 * 3_600;
    p.expires_at = now + 10 * DAY;
    create(&mut env, mint, TOKEN, p).unwrap();
    let d14 = drop_pda(&creator.pubkey(), 14);
    end_early(&mut env, d14, &creator).unwrap();
    assert_eq!(read::<Drop>(&env.svm, &d14).expires_at, now + 5 * 3_600);
}

#[test]
fn close_only_when_it_can_no_longer_pay() {
    let mut env = setup();
    let (drop, mint) = token_drop(&mut env, 15, 10);
    let creator = env.creator.insecure_clone();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).unwrap();

    assert_eq!(close(&mut env, drop, mint, TOKEN, &creator), Err(code(DropsError::StillActive)));
    set_time(&mut env.svm, T0 + 7 * DAY);
    assert_eq!(close(&mut env, drop, mint, TOKEN, &creator), Err(code(DropsError::StillActive)), "at expiry it can still pay");
    // Paused drops are still active: a pause is not a way out.
    pause(&mut env, drop, &creator, true).unwrap();
    assert_eq!(close(&mut env, drop, mint, TOKEN, &creator), Err(code(DropsError::StillActive)));

    set_time(&mut env.svm, T0 + 7 * DAY + 1);
    assert_eq!(close(&mut env, drop, mint, TOKEN, &stranger), Err(code(DropsError::NotCreatorOrAdmin)));
    let vault = ata(&drop, &mint, &TOKEN);
    let creator_ata = ata(&creator.pubkey(), &mint, &TOKEN);
    let tokens_before = balance(&env.svm, &creator_ata).0;
    let sol_before = lamports(&env.svm, &creator.pubkey());
    let (drop_lamports, vault_lamports) = (lamports(&env.svm, &drop), lamports(&env.svm, &vault));
    // 9 unused buffers sit on the drop above its rent.
    assert_eq!(drop_lamports, env.svm.minimum_balance_for_rent_exemption(8 + Drop::INIT_SPACE) + 9 * BUFFER);
    close(&mut env, drop, mint, TOKEN, &creator).expect("close after expiry");
    assert_eq!(balance(&env.svm, &creator_ata).0, tokens_before + 9_000);
    assert_eq!(lamports(&env.svm, &creator.pubkey()), sol_before - TX_FEE + drop_lamports + vault_lamports);
    assert!(!exists(&env.svm, &vault) && !exists(&env.svm, &drop));
}

#[test]
fn close_when_full_and_by_the_admin() {
    let mut env = setup();
    let (drop, mint) = token_drop(&mut env, 16, 2);
    let admin = env.admin.insecure_clone();
    let creator = env.creator.pubkey();
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).unwrap();
    assert_eq!(close(&mut env, drop, mint, TOKEN, &admin), Err(code(DropsError::StillActive)));
    pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()).unwrap();

    // Full before expiry: closable, and by the admin everything still returns to the creator.
    let sol_before = lamports(&env.svm, &creator);
    let total = lamports(&env.svm, &drop) + lamports(&env.svm, &ata(&drop, &mint, &TOKEN));
    close(&mut env, drop, mint, TOKEN, &admin).expect("admin closes a full drop");
    assert_eq!(lamports(&env.svm, &creator), sol_before + total);
    assert!(!exists(&env.svm, &drop));

    // A closed drop pays nothing.
    assert_eq!(pay(&mut env, drop, mint, TOKEN, Keypair::new().pubkey()), Err(3012), "account not initialized");
}

#[test]
fn config_is_one_time_and_admin_only() {
    let mut env = setup();
    let other = Keypair::new();
    env.svm.airdrop(&other.pubkey(), SOL).unwrap();
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::InitConfig { payout_authority: other.pubkey(), quote_authority: other.pubkey(), treasury: other.pubkey() }.data(),
        xmas_drops::accounts::InitConfig { admin: other.pubkey(), config: config_pda(), system_program: anchor_lang::system_program::ID }
            .to_account_metas(None),
    );
    assert_eq!(send(&mut env.svm, &[ix], &other, &[]), Err(ALREADY_IN_USE));

    // Handing over the admin role, never to the default key.
    let admin = env.admin.insecure_clone();
    let mut c = current_config(&env);
    c.admin = Pubkey::default();
    assert_eq!(set_config(&mut env, &admin, c), Err(code(DropsError::WrongAccount)));
    c.admin = other.pubkey();
    set_config(&mut env, &admin, c).unwrap();
    assert_eq!(set_config(&mut env, &admin, c), Err(code(DropsError::NotAdmin)));
    set_config(&mut env, &other, c).unwrap();

    // A new treasury: the fee must go there.
    let new_treasury = Keypair::new().pubkey();
    c.treasury = new_treasury;
    env.treasury = new_treasury;
    set_config(&mut env, &other, c).unwrap();
    let mint = make_mint(&mut env, TOKEN, None);
    create(&mut env, mint, TOKEN, params(17, 1_000, 1)).unwrap();
    assert_eq!(lamports(&env.svm, &new_treasury), SOL / 10);
}

// --- Native SOL drops -------------------------------------------------------------------------

/// What a SOL drop sets aside per claim: the claim record's rent and the payout's fee.
const SOL_BUFFER: u64 = 1_500_000;

fn sol_params(id: u64, amount: u64, limit: u32) -> CreateDropParams {
    CreateDropParams { buffer_per_claim: SOL_BUFFER, deposit: 0, ..params(id, amount, limit) }
}

fn create_sol(env: &mut Env, p: CreateDropParams, quote_signs: bool) -> TxResult {
    let creator = env.creator.pubkey();
    let mut metas = xmas_drops::accounts::CreateSolDrop {
        creator,
        quote_authority: env.quote.pubkey(),
        config: config_pda(),
        drop: drop_pda(&creator, p.drop_id),
        treasury: env.treasury,
        system_program: anchor_lang::system_program::ID,
    }
    .to_account_metas(None);
    if !quote_signs {
        metas[1].is_signer = false;
    }
    let ix = Instruction::new_with_bytes(DROPS, &xmas_drops::instruction::CreateSolDrop { params: p }.data(), metas);
    let (c, q) = (env.creator.insecure_clone(), env.quote.insecure_clone());
    if quote_signs {
        send(&mut env.svm, &[ix], &c, &[&q])
    } else {
        send(&mut env.svm, &[ix], &c, &[])
    }
}

fn pay_sol(env: &mut Env, drop: Pubkey, wallet: Pubkey) -> TxResult {
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::PayoutSol {}.data(),
        xmas_drops::accounts::PayoutSol {
            payout_authority: env.relayer.pubkey(),
            config: config_pda(),
            drop,
            wallet,
            claim_record: claim_pda(&drop, &wallet),
            system_program: anchor_lang::system_program::ID,
            event_authority: pda(&[b"__event_authority"]),
            program: DROPS,
        }
        .to_account_metas(None),
    );
    let relayer = env.relayer.insecure_clone();
    send(&mut env.svm, &[ix], &relayer, &[])
}

fn close_sol(env: &mut Env, drop: Pubkey, who: &Keypair) -> TxResult {
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::CloseSolDrop {}.data(),
        xmas_drops::accounts::CloseSolDrop { authority: who.pubkey(), config: config_pda(), creator: env.creator.pubkey(), drop }.to_account_metas(None),
    );
    send(&mut env.svm, &[ix], who, &[])
}

#[test]
fn sol_drop_holds_the_deposit_and_pays_plain_sol() {
    let mut env = setup();
    let creator = env.creator.pubkey();
    let amount = SOL / 100; // 0.01 SOL a claim
    assert_eq!(create_sol(&mut env, sol_params(20, amount, 3), false), Err(NOT_SIGNED));
    let (creator_before, treasury_before) = (lamports(&env.svm, &creator), lamports(&env.svm, &env.treasury));
    create_sol(&mut env, sol_params(20, amount, 3), true).expect("create sol drop");
    let drop = drop_pda(&creator, 20);
    let d: Drop = read(&env.svm, &drop);
    assert_eq!((d.mint, d.token_program, d.amount_per_claim, d.claim_limit), (NATIVE_SOL, NATIVE_SOL, amount, 3));
    let rent = env.svm.minimum_balance_for_rent_exemption(8 + Drop::INIT_SPACE);
    assert_eq!(lamports(&env.svm, &drop), rent + 3 * amount + 3 * SOL_BUFFER);
    assert_eq!(lamports(&env.svm, &env.treasury), treasury_before + SOL / 10);
    // The creator paid the fee, the deposit, the buffer, the drop's rent and the network fee (two signatures).
    assert_eq!(creator_before - lamports(&env.svm, &creator), SOL / 10 + 3 * amount + 3 * SOL_BUFFER + rent + 2 * TX_FEE);

    // A brand-new wallet (no account yet) gets exactly the amount; the relayer ends up with the buffer
    // less the claim record's rent and the fee.
    let wallet = Keypair::new().pubkey();
    let relayer = env.relayer.pubkey();
    let relayer_before = lamports(&env.svm, &relayer);
    pay_sol(&mut env, drop, wallet).expect("payout");
    assert_eq!(lamports(&env.svm, &wallet), amount);
    let record_rent = env.svm.minimum_balance_for_rent_exemption(8 + ClaimRecord::INIT_SPACE);
    assert_eq!(lamports(&env.svm, &relayer), relayer_before + SOL_BUFFER - record_rent - TX_FEE);
    assert_eq!(lamports(&env.svm, &drop), rent + 2 * amount + 2 * SOL_BUFFER);
    let r: ClaimRecord = read(&env.svm, &claim_pda(&drop, &wallet));
    assert_eq!((r.drop, r.wallet), (drop, wallet));

    // Once per wallet.
    assert_eq!(pay_sol(&mut env, drop, wallet), Err(ALREADY_IN_USE));
    // Never to the drop itself or the relayer.
    assert_eq!(pay_sol(&mut env, drop, drop), Err(code(DropsError::WrongAccount)));
    assert_eq!(pay_sol(&mut env, drop, relayer), Err(code(DropsError::WrongAccount)));

    // Up to the limit, and the drop never goes below its rent.
    pay_sol(&mut env, drop, Keypair::new().pubkey()).expect("second");
    pay_sol(&mut env, drop, Keypair::new().pubkey()).expect("third");
    assert_eq!(pay_sol(&mut env, drop, Keypair::new().pubkey()), Err(code(DropsError::LimitReached)));
    assert_eq!(lamports(&env.svm, &drop), rent);
    let d: Drop = read(&env.svm, &drop);
    assert_eq!(d.claimed, 3);
}

#[test]
fn sol_drop_limits_pause_expiry_and_close() {
    let mut env = setup();
    let creator = env.creator.insecure_clone();
    // At least 0.001 SOL a claim.
    assert_eq!(create_sol(&mut env, sol_params(21, MIN_SOL_PER_CLAIM - 1, 5), true), Err(code(DropsError::TooLittleSol)));
    create_sol(&mut env, sol_params(21, MIN_SOL_PER_CLAIM, 5), true).expect("minimum");
    let drop = drop_pda(&creator.pubkey(), 21);

    // Pause and end early work as on token drops.
    pause(&mut env, drop, &creator, true).unwrap();
    assert_eq!(pay_sol(&mut env, drop, Keypair::new().pubkey()), Err(code(DropsError::DropPaused)));
    pause(&mut env, drop, &creator, false).unwrap();
    pay_sol(&mut env, drop, Keypair::new().pubkey()).expect("pay one");

    // Not closable while it can pay; not by a stranger.
    assert_eq!(close_sol(&mut env, drop, &creator), Err(code(DropsError::StillActive)));
    end_early(&mut env, drop, &creator).unwrap();
    set_time(&mut env.svm, T0 + 3_601);
    assert_eq!(pay_sol(&mut env, drop, Keypair::new().pubkey()), Err(code(DropsError::Expired)));
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    assert_eq!(close_sol(&mut env, drop, &stranger), Err(code(DropsError::NotCreatorOrAdmin)));

    // Closed by the creator: the 4 unclaimed payouts, their buffer and the rent all come back.
    let rent = env.svm.minimum_balance_for_rent_exemption(8 + Drop::INIT_SPACE);
    let before = lamports(&env.svm, &creator.pubkey());
    close_sol(&mut env, drop, &creator).expect("close");
    assert_eq!(lamports(&env.svm, &creator.pubkey()), before + 4 * MIN_SOL_PER_CLAIM + 4 * SOL_BUFFER + rent - TX_FEE);
    assert!(!exists(&env.svm, &drop));
}

#[test]
fn sol_and_token_drops_never_mix() {
    let mut env = setup();
    let creator = env.creator.insecure_clone();
    let (token_drop_key, mint) = token_drop(&mut env, 22, 5);
    create_sol(&mut env, sol_params(23, SOL / 100, 5), true).expect("sol drop");
    let sol_drop = drop_pda(&creator.pubkey(), 23);

    // SOL payout or close on a token drop: refused.
    assert_eq!(pay_sol(&mut env, token_drop_key, Keypair::new().pubkey()), Err(code(DropsError::WrongAccount)));
    set_time(&mut env.svm, T0 + 7 * DAY + 1);
    assert_eq!(close_sol(&mut env, token_drop_key, &creator), Err(code(DropsError::WrongAccount)));
    // Token payout or close on a SOL drop: refused (its "mint" is no mint).
    set_time(&mut env.svm, T0);
    assert!(pay(&mut env, sol_drop, mint, TOKEN, Keypair::new().pubkey()).is_err());
    set_time(&mut env.svm, T0 + 7 * DAY + 1);
    assert!(close(&mut env, sol_drop, mint, TOKEN, &creator).is_err());
    // Both still close their own way.
    close(&mut env, token_drop_key, mint, TOKEN, &creator).expect("token close");
    close_sol(&mut env, sol_drop, &creator).expect("sol close");
}

// --- NFT drops (Metaplex Core) -----------------------------------------------------------------

const CORE: Pubkey = xmas_drops::constants::MPL_CORE;
/// Enough for the asset's rent, the claim record's rent and a fee.
const NFT_BUFFER: u64 = 5_000_000;

fn core_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

/// Core's CreateCollectionV2 with `delegates` (the drop's places) allowed to add assets, and a
/// MasterEdition capped at `max`.
fn create_collection_ix(collection: Pubkey, creator: Pubkey, delegates: &[Pubkey], max: u32) -> Instruction {
    let mut d = vec![21u8];
    core_str(&mut d, "Free coffee");
    core_str(&mut d, "https://example.com/c.json");
    d.push(1);
    d.extend_from_slice(&2u32.to_le_bytes());
    // UpdateDelegate { additional_delegates: rest }, authority Address(first)
    d.push(4);
    d.extend_from_slice(&((delegates.len() - 1) as u32).to_le_bytes());
    for k in &delegates[1..] {
        d.extend_from_slice(k.as_ref());
    }
    d.push(1);
    d.push(3);
    d.extend_from_slice(delegates[0].as_ref());
    // MasterEdition { max_supply: Some(max), name: None, uri: None }, authority None
    d.push(10);
    d.push(1);
    d.extend_from_slice(&max.to_le_bytes());
    d.push(0);
    d.push(0);
    d.push(0);
    d.push(0); // external plugin adapters: None
    Instruction {
        program_id: CORE,
        accounts: vec![
            anchor_lang::prelude::AccountMeta::new(collection, true),
            anchor_lang::prelude::AccountMeta::new_readonly(creator, false),
            anchor_lang::prelude::AccountMeta::new(creator, true),
            anchor_lang::prelude::AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
        ],
        data: d,
    }
}

fn nft_setup() -> (Env, Keypair) {
    let mut env = setup();
    env.svm.add_program(CORE, include_bytes!("../../../tests/fixtures/mpl_core.so")).unwrap();
    (env, Keypair::new())
}

/// Creates the collection and then the drop, in one transaction signed by the creator.
fn create_nft(env: &mut Env, collection: &Keypair, id: u64, limit: u32, amount: u64) -> TxResult {
    let creator = env.creator.pubkey();
    let drop = drop_pda(&creator, id);
    let mut p = CreateDropParams { buffer_per_claim: NFT_BUFFER, deposit: 0, ..params(id, amount, limit) };
    p.amount_per_claim = amount;
    let make = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::CreateNftDrop { params: p }.data(),
        xmas_drops::accounts::CreateNftDrop {
            creator,
            quote_authority: env.quote.pubkey(),
            config: config_pda(),
            drop,
            collection: collection.pubkey(),
            treasury: env.treasury,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
    );
    let (c, q) = (env.creator.insecure_clone(), env.quote.insecure_clone());
    send(&mut env.svm, &[create_collection_ix(collection.pubkey(), creator, &[drop], limit), make], &c, &[&q, collection])
}

fn pay_nft(env: &mut Env, drop: Pubkey, collection: Pubkey, wallet: Pubkey, name: &str) -> (TxResult, Pubkey) {
    let asset = Keypair::new();
    let ix = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::PayoutNft { name: name.to_string(), uri: "https://example.com/n.json".to_string() }.data(),
        xmas_drops::accounts::PayoutNft {
            payout_authority: env.relayer.pubkey(),
            config: config_pda(),
            drop,
            collection,
            asset: asset.pubkey(),
            wallet,
            claim_record: claim_pda(&drop, &wallet),
            mpl_core: CORE,
            system_program: anchor_lang::system_program::ID,
            event_authority: pda(&[b"__event_authority"]),
            program: DROPS,
        }
        .to_account_metas(None),
    );
    let relayer = env.relayer.insecure_clone();
    (send(&mut env.svm, &[ix], &relayer, &[&asset]), asset.pubkey())
}

/// Reads a Core asset's owner (at offset 1) and its name (after the update authority).
fn core_asset(env: &Env, asset: &Pubkey) -> (Pubkey, String) {
    let data = env.svm.get_account(asset).unwrap().data;
    assert_eq!(data[0], 1, "Core AssetV1 key");
    let owner = Pubkey::new_from_array(data[1..33].try_into().unwrap());
    // update authority: enum tag + optional 32 bytes
    let mut o = 33;
    o += if data[o] == 0 { 1 } else { 33 };
    let len = u32::from_le_bytes(data[o..o + 4].try_into().unwrap()) as usize;
    (owner, String::from_utf8(data[o + 4..o + 4 + len].to_vec()).unwrap())
}

#[test]
fn nft_drop_mints_numbered_editions_to_claimers() {
    let (mut env, collection) = nft_setup();
    // Exactly one NFT per claim.
    assert_eq!(create_nft(&mut env, &collection, 30, 3, 5), Err(code(DropsError::BadAmounts)));
    let (mut env, collection) = nft_setup();
    let creator = env.creator.insecure_clone();
    create_nft(&mut env, &collection, 30, 3, 1).expect("collection and drop");
    let drop = drop_pda(&creator.pubkey(), 30);
    let d: Drop = read(&env.svm, &drop);
    assert_eq!((d.mint, d.token_program, d.amount_per_claim, d.claim_limit), (collection.pubkey(), CORE, 1, 3));

    let w1 = Keypair::new().pubkey();
    let relayer_before = lamports(&env.svm, &env.relayer.pubkey());
    let (r, a1) = pay_nft(&mut env, drop, collection.pubkey(), w1, "Free coffee");
    r.expect("first NFT");
    assert_eq!(core_asset(&env, &a1), (w1, "Free coffee #1".to_string()));
    // The buffer pays back the asset rent, the claim record rent and both signatures.
    assert!(lamports(&env.svm, &env.relayer.pubkey()) + 100_000 >= relayer_before, "relayer is repaid");

    assert_eq!(pay_nft(&mut env, drop, collection.pubkey(), w1, "Free coffee").0, Err(ALREADY_IN_USE));
    let w2 = Keypair::new().pubkey();
    let (r, a2) = pay_nft(&mut env, drop, collection.pubkey(), w2, "Free coffee");
    r.expect("second NFT");
    assert_eq!(core_asset(&env, &a2).1, "Free coffee #2");
    pay_nft(&mut env, drop, collection.pubkey(), Keypair::new().pubkey(), "Free coffee").0.expect("third");
    assert_eq!(pay_nft(&mut env, drop, collection.pubkey(), Keypair::new().pubkey(), "Free coffee").0, Err(code(DropsError::LimitReached)));

    // Over-long names and a different collection are both refused.
    let (mut env2, col2) = nft_setup();
    create_nft(&mut env2, &col2, 31, 3, 1).unwrap();
    let drop2 = drop_pda(&env2.creator.pubkey(), 31);
    assert_eq!(pay_nft(&mut env2, drop2, col2.pubkey(), Keypair::new().pubkey(), &"x".repeat(25)).0, Err(code(DropsError::BadNftData)));
    assert_eq!(pay_nft(&mut env2, drop2, Keypair::new().pubkey(), Keypair::new().pubkey(), "x").0, Err(code(DropsError::WrongAccount)));

    // After expiry it closes like a SOL drop; leftover buffer and rent return to the creator.
    set_time(&mut env.svm, T0 + 7 * DAY + 1);
    close_sol(&mut env, drop, &creator).expect("close nft drop");
    assert!(!exists(&env.svm, &drop));
}

#[test]
fn nft_drop_needs_the_collection_to_name_it_as_delegate() {
    let (mut env, collection) = nft_setup();
    let creator = env.creator.pubkey();
    let drop = drop_pda(&creator, 32);
    // When the collection delegates to some other address, the drop can't mint into it.
    let stranger = Keypair::new().pubkey();
    let mut p = CreateDropParams { buffer_per_claim: NFT_BUFFER, deposit: 0, ..params(32, 1, 2) };
    p.amount_per_claim = 1;
    let make = Instruction::new_with_bytes(
        DROPS,
        &xmas_drops::instruction::CreateNftDrop { params: p }.data(),
        xmas_drops::accounts::CreateNftDrop { creator, quote_authority: env.quote.pubkey(), config: config_pda(), drop, collection: collection.pubkey(), treasury: env.treasury, system_program: anchor_lang::system_program::ID }
            .to_account_metas(None),
    );
    let (c, q) = (env.creator.insecure_clone(), env.quote.insecure_clone());
    send(&mut env.svm, &[create_collection_ix(collection.pubkey(), creator, &[stranger], 2), make], &c, &[&q, &collection]).expect("created");
    assert!(pay_nft(&mut env, drop, collection.pubkey(), Keypair::new().pubkey(), "x").0.is_err());
}
