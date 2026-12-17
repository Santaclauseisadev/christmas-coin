// One-time setup of the drops program: node program/scripts/init-config.mjs <rpc> <admin-keypair.json> <payout> <quote> <treasury>
// Run from worker/ (or anywhere @solana/web3.js resolves). The admin keypair signs and pays.
import {readFileSync} from "node:fs";
import {Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction} from "@solana/web3.js";

const [rpc, adminPath, payout, quote, treasury] = process.argv.slice(2);
if (!treasury) throw new Error("usage: init-config.mjs <rpc> <admin-keypair.json> <payout> <quote> <treasury>");
const programId = new PublicKey(readFileSync(new URL("../PROGRAM_ID", import.meta.url), "utf8").trim());
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(adminPath, "utf8"))));
const [config] = PublicKey.findProgramAddressSync([Buffer.from("drops_config")], programId);
const data = Buffer.concat([Buffer.from([23, 235, 115, 232, 168, 96, 1, 231]), ...[payout, quote, treasury].map((k) => new PublicKey(k).toBuffer())]);
const ix = new TransactionInstruction({programId, data, keys: [
  {pubkey: admin.publicKey, isSigner: true, isWritable: true},
  {pubkey: config, isSigner: false, isWritable: true},
  {pubkey: SystemProgram.programId, isSigner: false, isWritable: false},
]});
const conn = new Connection(rpc, "confirmed");
const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [admin]);
console.log(JSON.stringify({config: config.toBase58(), admin: admin.publicKey.toBase58(), signature: sig}));
