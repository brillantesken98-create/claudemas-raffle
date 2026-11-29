// Hourly creator-fee claim for a pump.fun coin that uses creator fee sharing.
//
// pump.fun keeps a coin's creator fees in a vault. Once the coin has a `sharing_config`, anyone may call
// `distribute_creator_fees_v2`, which pays the vault out to the shareholders fixed in that config, in their
// fixed proportions. This module calls it with the prize wallet as the fee payer. It cannot choose where the
// money goes: the recipients and shares are read from the chain and only passed back in the same order.
// Instruction layouts follow https://github.com/pump-fun/pump-public-docs (docs/instructions/CREATOR_FEE_SHARING.md
// and idl/pump.json, idl/pump_amm.json).
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { connection } from './solana.js';

export const PUMP_PROGRAM = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
export const PUMP_AMM_PROGRAM = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
export const PUMP_FEES_PROGRAM = new PublicKey('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const DISTRIBUTE_V2 = Buffer.from([255, 203, 19, 79, 244, 68, 8, 159]);
const TRANSFER_TO_PUMP_V2 = Buffer.from([1, 33, 78, 185, 33, 67, 44, 92]);
/** Rent-exempt minimum of a zero-data account: the vault keeps this much, the rest can be distributed. */
export const VAULT_RENT_LAMPORTS = 890_880n;
export const DEFAULT_MIN_CLAIM_LAMPORTS = 5_000_000n; // 0.005 SOL
const MIN_PAYER_LAMPORTS = 1_000_000n; // the prize wallet needs a little SOL for the network fee

const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, program)[0];
const ata = (owner, mint, tokenProgram = TOKEN_PROGRAM) =>
  pda([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM);

/** bonding_curve.complete (graduated to the AMM) and bonding_curve.creator. */
export function parseBondingCurve(data) {
  if (!data || data.length < 81) throw new Error('bonding curve account is too short');
  return { complete: data[48] === 1, creator: new PublicKey(data.subarray(49, 81)) };
}

/**
 * SharingConfig: 8 discriminator, 3 flag bytes, mint (32), admin (32), admin_revoked (1), then
 * Vec<{ address: Pubkey, share_bps: u16 }>. Throws unless it is for `mint` and its shares add up to 100%.
 */
export function parseSharingConfig(data, mint) {
  if (!data || data.length < 80) throw new Error('sharing config account is too short');
  if (!new PublicKey(data.subarray(11, 43)).equals(mint)) throw new Error('sharing config is for another mint');
  const n = data.readUInt32LE(76);
  if (n < 1 || n > 10 || data.length < 80 + n * 34) throw new Error('sharing config has an unexpected shareholder count');
  const shareholders = [];
  let total = 0;
  for (let i = 0; i < n; i++) {
    const at = 80 + i * 34;
    const bps = data.readUInt16LE(at + 32);
    shareholders.push({ address: new PublicKey(data.subarray(at, at + 32)), bps });
    total += bps;
  }
  if (total !== 10_000 || shareholders.some((s) => s.bps === 0)) throw new Error('sharing config shares do not add up to 100%');
  return { shareholders };
}

/** distribute_creator_fees_v2 for a SOL-paired coin: remaining accounts are the shareholders, in config order. */
export function distributeInstruction({ payer, mint, sharingConfig, shareholders }) {
  const bondingCurve = pda([Buffer.from('bonding-curve'), mint.toBuffer()], PUMP_PROGRAM);
  const vault = pda([Buffer.from('creator-vault'), sharingConfig.toBuffer()], PUMP_PROGRAM);
  const ro = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
  return new TransactionInstruction({
    programId: PUMP_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      ro(mint),
      ro(bondingCurve),
      ro(sharingConfig),
      rw(vault),
      ro(SystemProgram.programId),
      ro(pda([Buffer.from('__event_authority')], PUMP_PROGRAM)),
      ro(PUMP_PROGRAM),
      rw(ata(vault, WSOL)),
      ro(WSOL),
      ro(TOKEN_PROGRAM),
      ro(ATA_PROGRAM),
      ...shareholders.map((s) => rw(s)),
    ],
    data: Buffer.concat([DISTRIBUTE_V2, Buffer.from([0])]), // initialize_ata = false (ignored for SOL)
  });
}

/** transfer_creator_fees_to_pump_v2: after graduation, moves the AMM-side creator fees into the pump vault. */
export function ammSweepInstruction({ payer, sharingConfig }) {
  const authority = pda([Buffer.from('creator_vault'), sharingConfig.toBuffer()], PUMP_AMM_PROGRAM);
  const pumpVault = pda([Buffer.from('creator-vault'), sharingConfig.toBuffer()], PUMP_PROGRAM);
  const ro = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
  return new TransactionInstruction({
    programId: PUMP_AMM_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      ro(WSOL),
      ro(TOKEN_PROGRAM),
      ro(SystemProgram.programId),
      ro(ATA_PROGRAM),
      ro(sharingConfig),
      rw(authority),
      rw(ata(authority, WSOL)),
      rw(pumpVault),
      rw(ata(pumpVault, WSOL)),
      ro(pda([Buffer.from('__event_authority')], PUMP_AMM_PROGRAM)),
      ro(PUMP_AMM_PROGRAM),
    ],
    data: TRANSFER_TO_PUMP_V2,
  });
}

function minClaimLamports(env) {
  const s = typeof env.FEE_CLAIM_MIN_SOL === 'string' ? env.FEE_CLAIM_MIN_SOL.trim() : '';
  if (!/^\d+(\.\d{1,9})?$/.test(s)) return DEFAULT_MIN_CLAIM_LAMPORTS;
  const [w, f = ''] = s.split('.');
  return BigInt(w) * 1_000_000_000n + BigInt((f + '000000000').slice(0, 9));
}

/**
 * Claims the coin's waiting creator fees if it is worth doing. Never throws for an expected "not now":
 * it returns { claimed: false, reason }. With dryRun it stops after the simulation and sends nothing.
 * @returns {Promise<{claimed:boolean, reason?:string, signature?:string, waitingLamports?:string, prizeShareBps?:number, expectedLamports?:string}>}
 */
export async function claimFees(cfg, { env = process.env, dryRun = false, log = () => {} } = {}) {
  if (env.FEE_CLAIM_ENABLED === 'false') return { claimed: false, reason: 'disabled' };
  if (!cfg.mint || !cfg.prizeWallet) return { claimed: false, reason: 'not configured' };
  if (!dryRun && !cfg.keypair) return { claimed: false, reason: 'no prize wallet key' };
  const conn = connection(cfg);
  const mint = new PublicKey(cfg.mint);
  const payer = new PublicKey(cfg.prizeWallet);

  const curveInfo = await conn.getAccountInfo(pda([Buffer.from('bonding-curve'), mint.toBuffer()], PUMP_PROGRAM));
  if (!curveInfo) return { claimed: false, reason: 'not a pump.fun coin' };
  const curve = parseBondingCurve(curveInfo.data);
  const cfgInfo = await conn.getAccountInfo(curve.creator);
  if (!cfgInfo || !cfgInfo.owner.equals(PUMP_FEES_PROGRAM)) return { claimed: false, reason: 'fee sharing is not set up' };
  const { shareholders } = parseSharingConfig(cfgInfo.data, mint);
  const mine = shareholders.find((s) => s.address.equals(payer));
  if (!mine) return { claimed: false, reason: 'the prize wallet is not a fee recipient' };

  const vault = pda([Buffer.from('creator-vault'), curve.creator.toBuffer()], PUMP_PROGRAM);
  const vaultLamports = BigInt(await conn.getBalance(vault, 'confirmed'));
  let waiting = vaultLamports > VAULT_RENT_LAMPORTS ? vaultLamports - VAULT_RENT_LAMPORTS : 0n;
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })];
  if (curve.complete) {
    // Graduated: fees now accrue on the AMM as wrapped SOL. Sweep them into the pump vault first, if there are any.
    const authority = pda([Buffer.from('creator_vault'), curve.creator.toBuffer()], PUMP_AMM_PROGRAM);
    let ammLamports = 0n;
    try {
      ammLamports = BigInt((await conn.getTokenAccountBalance(ata(authority, WSOL), 'confirmed')).value.amount);
    } catch {
      ammLamports = 0n; // no vault token account yet: nothing has accrued on the AMM
    }
    if (ammLamports > 0n) {
      ixs.push(ammSweepInstruction({ payer, sharingConfig: curve.creator }));
      waiting += ammLamports;
    }
  }
  const base = { waitingLamports: String(waiting), prizeShareBps: mine.bps };
  if (waiting < minClaimLamports(env)) return { claimed: false, reason: 'below the minimum', ...base };
  if (BigInt(await conn.getBalance(payer, 'confirmed')) < MIN_PAYER_LAMPORTS) {
    return { claimed: false, reason: 'the prize wallet has no SOL for the network fee', ...base };
  }

  ixs.push(distributeInstruction({ payer, mint, sharingConfig: curve.creator, shareholders: shareholders.map((s) => s.address) }));
  const latest = await conn.getLatestBlockhash('confirmed');
  const tx = new VersionedTransaction(
    new TransactionMessage({ payerKey: payer, recentBlockhash: latest.blockhash, instructions: ixs }).compileToV0Message(),
  );
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' });
  if (sim.value.err) {
    log(`simulation failed: ${JSON.stringify(sim.value.err).slice(0, 160)}`);
    return { claimed: false, reason: 'simulation failed', ...base };
  }
  const expected = (waiting * BigInt(mine.bps)) / 10_000n;
  if (dryRun) return { claimed: false, reason: 'dry run', expectedLamports: String(expected), ...base };

  tx.sign([cfg.keypair]);
  const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  const done = await conn.confirmTransaction({ signature, ...latest }, 'confirmed');
  if (done.value.err) {
    log(`claim ${signature} failed on chain`);
    return { claimed: false, reason: 'failed on chain', signature, ...base };
  }
  log(`claimed ${signature} waiting=${waiting} prizeShare=${expected}`);
  return { claimed: true, signature, expectedLamports: String(expected), ...base };
}
