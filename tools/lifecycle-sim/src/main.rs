//! Minimal local chain for Fuse's lifecycle simulation: the real PREDICT program (compiled
//! natively) inside solana-program-test, with the bundled SPL Token, Associated Token and Memo
//! programs. Driven by JSON lines on stdin; replies with one JSON line per command.
use base64::Engine;
use serde_json::{json, Value};
use solana_account::{Account, AccountSharedData};
use solana_account_info::AccountInfo;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_program_error::ProgramResult;
use solana_program_test::{processor, ProgramTest, ProgramTestContext};
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::collections::{BTreeSet, HashMap};
use std::str::FromStr;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const TOKEN: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const MUSDC: &str = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const METAPLEX: &str = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";

fn pk(s: &str) -> Pubkey { Pubkey::from_str(s).expect("pubkey") }

fn pm_amm_entry(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // Anchor's entry wants one lifetime for the slice and its items; the runtime outlives this call.
    let accounts: &'static [AccountInfo<'static>] = unsafe { std::mem::transmute(accounts) };
    let program_id: &'static Pubkey = unsafe { std::mem::transmute(program_id) };
    let data: &'static [u8] = unsafe { std::mem::transmute(data) };
    pm_amm::entry(program_id, accounts, data)
}
// Metaplex Token Metadata is only called to name the YES/NO mints; a no-op stands in for it.
fn metaplex_stub(_: &Pubkey, _: &[AccountInfo], _: &[u8]) -> ProgramResult { Ok(()) }

fn mint_data(authority: &Pubkey) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    d[0..4].copy_from_slice(&1u32.to_le_bytes());
    d[4..36].copy_from_slice(authority.as_ref());
    d[44] = 6; // decimals
    d[45] = 1; // initialized
    d
}
fn ata_of(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), pk(TOKEN).as_ref(), mint.as_ref()], &pk(ATA)).0
}

struct Chain {
    ctx: ProgramTestContext,
    keys: HashMap<String, Keypair>,
    mint_authority: Keypair,
    seen: BTreeSet<Pubkey>,
}

impl Chain {
    async fn token_rows(&mut self, keys: &[Pubkey]) -> Vec<Value> {
        let mut rows = vec![];
        for (i, k) in keys.iter().enumerate() {
            if let Ok(Some(acc)) = self.ctx.banks_client.get_account(*k).await {
                if acc.owner == pk(TOKEN) && acc.data.len() == 165 {
                    let mint = Pubkey::try_from(&acc.data[0..32]).unwrap();
                    let owner = Pubkey::try_from(&acc.data[32..64]).unwrap();
                    let amount = u64::from_le_bytes(acc.data[64..72].try_into().unwrap());
                    rows.push(json!({"accountIndex": i, "pubkey": k.to_string(), "mint": mint.to_string(), "owner": owner.to_string(),
                        "uiTokenAmount": {"amount": amount.to_string(), "decimals": 6}}));
                }
            }
        }
        rows
    }
    fn key(&mut self, name: &str) -> &Keypair { self.keys.entry(name.to_string()).or_insert_with(Keypair::new) }

    async fn clock(&mut self) -> Clock { self.ctx.banks_client.get_sysvar::<Clock>().await.unwrap() }

    async fn handle(&mut self, cmd: Value) -> Value {
        match cmd["cmd"].as_str().unwrap_or("") {
            "key" => {
                let name = cmd["name"].as_str().unwrap().to_string();
                let fresh = !self.keys.contains_key(&name);
                let pubkey = self.key(&name).pubkey();
                if fresh {
                    let lamports = cmd["lamports"].as_u64().unwrap_or(5_000_000_000);
                    self.ctx.set_account(&pubkey, &AccountSharedData::from(Account::new(lamports, 0, &Pubkey::default())));
                }
                json!({"pubkey": pubkey.to_string()})
            }
            "blockhash" => {
                let h = self.ctx.get_new_latest_blockhash().await.unwrap();
                self.ctx.last_blockhash = h;
                json!({"blockhash": h.to_string()})
            }
            "clock" => {
                let mut c = self.clock().await;
                if let Some(t) = cmd["unix"].as_i64() { c.unix_timestamp = t; }
                if let Some(s) = cmd["advanceSlots"].as_u64() {
                    let slot = c.slot + s;
                    self.ctx.warp_to_slot(slot).unwrap();
                    c = self.clock().await;
                    if let Some(t) = cmd["unix"].as_i64() { c.unix_timestamp = t; }
                }
                self.ctx.set_sysvar(&c);
                json!({"slot": c.slot, "unix": c.unix_timestamp})
            }
            "now" => { let c = self.clock().await; json!({"slot": c.slot, "unix": c.unix_timestamp}) }
            "account" => {
                let k = pk(cmd["pubkey"].as_str().unwrap());
                match self.ctx.banks_client.get_account(k).await.unwrap() {
                    Some(a) => json!({"lamports": a.lamports, "owner": a.owner.to_string(),
                        "data": base64::engine::general_purpose::STANDARD.encode(&a.data)}),
                    None => Value::Null,
                }
            }
            "tokenAccounts" => {
                let owner = cmd["owner"].as_str().unwrap().to_string();
                let seen: Vec<Pubkey> = self.seen.iter().cloned().collect();
                let rows = self.token_rows(&seen).await;
                json!(rows.into_iter().filter(|r| r["owner"] == owner).collect::<Vec<_>>())
            }
            "fund" => {
                // Mint test mUSDC to an owner's associated account (what the PREDICT faucet does).
                let owner = pk(cmd["owner"].as_str().unwrap());
                let amount = cmd["amount"].as_u64().unwrap();
                let mint = pk(MUSDC);
                let ata = ata_of(&owner, &mint);
                let payer = self.ctx.payer.insecure_clone();
                let create = Instruction { program_id: pk(ATA), data: vec![1], accounts: vec![
                    AccountMeta::new(payer.pubkey(), true), AccountMeta::new(ata, false), AccountMeta::new_readonly(owner, false),
                    AccountMeta::new_readonly(mint, false), AccountMeta::new_readonly(Pubkey::default(), false), AccountMeta::new_readonly(pk(TOKEN), false)] };
                let mut data = vec![7u8]; data.extend_from_slice(&amount.to_le_bytes());
                let mint_to = Instruction { program_id: pk(TOKEN), data, accounts: vec![
                    AccountMeta::new(mint, false), AccountMeta::new(ata, false), AccountMeta::new_readonly(self.mint_authority.pubkey(), true)] };
                let bh = self.ctx.get_new_latest_blockhash().await.unwrap();
                self.ctx.last_blockhash = bh;
                let tx = Transaction::new_signed_with_payer(&[create, mint_to], Some(&payer.pubkey()), &[&payer, &self.mint_authority], bh);
                self.seen.insert(ata);
                match self.ctx.banks_client.process_transaction(tx).await {
                    Ok(()) => json!({"ok": true, "ata": ata.to_string()}),
                    Err(e) => json!({"ok": false, "error": e.to_string()}),
                }
            }
            "send" => {
                let mut ixs = vec![];
                for ix in cmd["ixs"].as_array().unwrap() {
                    let accounts = ix["keys"].as_array().unwrap().iter().map(|k| AccountMeta {
                        pubkey: pk(k["pubkey"].as_str().unwrap()), is_signer: k["isSigner"].as_bool().unwrap(), is_writable: k["isWritable"].as_bool().unwrap() }).collect();
                    let data = base64::engine::general_purpose::STANDARD.decode(ix["data"].as_str().unwrap()).unwrap();
                    ixs.push(Instruction { program_id: pk(ix["programId"].as_str().unwrap()), accounts, data });
                }
                let names: Vec<String> = cmd["signers"].as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect();
                let mut signers: Vec<Keypair> = names.iter().map(|n| self.key(n).insecure_clone()).collect();
                for extra in cmd["extraSigners"].as_array().cloned().unwrap_or_default() {
                    let bytes = bs58::decode(extra.as_str().unwrap()).into_vec().unwrap();
                    signers.push(Keypair::try_from(bytes.as_slice()).expect("extra signer"));
                }
                let refs: Vec<&Keypair> = signers.iter().collect();
                let bh = match cmd["recentBlockhash"].as_str() {
                    Some(h) => solana_hash::Hash::from_str(h).unwrap(),
                    None => { let h = self.ctx.get_new_latest_blockhash().await.unwrap(); self.ctx.last_blockhash = h; h }
                };
                let tx = Transaction::new_signed_with_payer(&ixs, Some(&signers[0].pubkey()), &refs, bh);
                let keys = tx.message.account_keys.clone();
                for k in &keys { self.seen.insert(*k); }
                let pre = self.token_rows(&keys).await;
                let signature = tx.signatures[0].to_string();
                let header = tx.message.header;
                let account_keys: Vec<Value> = keys.iter().enumerate().map(|(i, k)| json!({"pubkey": k.to_string(),
                    "signer": i < header.num_required_signatures as usize, "writable": tx.message.is_maybe_writable(i, None)})).collect();
                let result = self.ctx.banks_client.process_transaction_with_metadata(tx).await;
                let c = self.clock().await;
                match result {
                    Ok(r) => {
                        let logs = r.metadata.map(|m| m.log_messages).unwrap_or_default();
                        let post = self.token_rows(&keys).await;
                        let err = r.result.err().map(|e| format!("{e:?}"));
                        json!({"ok": err.is_none(), "error": err, "logs": logs, "signature": signature, "slot": c.slot, "blockTime": c.unix_timestamp,
                            "recentBlockhash": bh.to_string(), "accountKeys": account_keys, "preTokenBalances": pre, "postTokenBalances": post})
                    }
                    Err(e) => json!({"ok": false, "error": e.to_string(), "signature": signature}),
                }
            }
            other => json!({"error": format!("unknown command {other}")}),
        }
    }
}

#[tokio::main]
async fn main() {
    let mut pt = ProgramTest::default();
    pt.prefer_bpf(false);
    pt.add_program("pm_amm", pm_amm::ID, processor!(pm_amm_entry));
    pt.add_program("mpl_token_metadata", pk(METAPLEX), processor!(metaplex_stub));
    let mint_authority = Keypair::new();
    pt.add_account(pk(MUSDC), Account { lamports: 1_461_600, data: mint_data(&mint_authority.pubkey()), owner: pk(TOKEN), executable: false, rent_epoch: 0 });
    let ctx = pt.start_with_context().await;
    let mut chain = Chain { ctx, keys: HashMap::new(), mint_authority, seen: BTreeSet::new() };
    let c = chain.clock().await;
    let mut out = tokio::io::stdout();
    out.write_all(format!("@@SIM {}\n", json!({"ready": true, "programId": pm_amm::ID.to_string(), "slot": c.slot, "unix": c.unix_timestamp})).as_bytes()).await.unwrap();
    out.flush().await.unwrap();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let reply = match serde_json::from_str::<Value>(&line) { Ok(cmd) => chain.handle(cmd).await, Err(e) => json!({"error": e.to_string()}) };
        out.write_all(format!("@@SIM {reply}\n").as_bytes()).await.unwrap();
        out.flush().await.unwrap();
    }
}
