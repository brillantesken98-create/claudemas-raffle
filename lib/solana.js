import { Connection, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from './config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const conns = new Map();
export function connection(cfg) {
  if (!conns.has(cfg.rpcUrl)) conns.set(cfg.rpcUrl, new Connection(cfg.rpcUrl, 'confirmed'));
  return conns.get(cfg.rpcUrl);
}

/** Raw JSON-RPC call (used where web3.js v1 lacks withContext for parsed program accounts). */
export async function rpc(cfg, method, params) {
  const res = await fetch(cfg.rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
  return j.result;
}

export function isOnCurve(owner) {
  try {
    return PublicKey.isOnCurve(new PublicKey(owner).toBytes());
  } catch {
    return false;
  }
}

function parseTokenAccount(item, mint) {
  const parsed = item?.account?.data?.parsed;
  if (!parsed || parsed.type !== 'account') return null;
  const info = parsed.info;
  if (!info || info.mint !== mint) return null;
  return {
    address: item.pubkey,
    owner: info.owner,
    amount: String(info.tokenAmount.amount),
    decimals: Number(info.tokenAmount.decimals),
  };
}

/** All token accounts for the mint across SPL Token and Token-2022, at finalized commitment. */
export async function fetchHolderAccounts(cfg) {
  const calls = [
    [TOKEN_PROGRAM_ID, [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: cfg.mint } }]],
    [TOKEN_2022_PROGRAM_ID, [{ memcmp: { offset: 0, bytes: cfg.mint } }]],
  ];
  const results = await Promise.all(
    calls.map(([program, filters]) =>
      rpc(cfg, 'getProgramAccounts', [
        program,
        { encoding: 'jsonParsed', commitment: 'finalized', withContext: true, filters },
      ]),
    ),
  );
  let slot = 0;
  const accounts = [];
  for (const r of results) {
    slot = Math.max(slot, r.context.slot);
    for (const item of r.value) {
      const a = parseTokenAccount(item, cfg.mint);
      if (a) accounts.push(a);
    }
  }
  return { slot, accounts };
}

/** Current chain tip (processed). Recorded after the snapshot is saved; the seed block must come later. */
export async function getTipSlot(cfg) {
  return connection(cfg).getSlot('processed');
}

/**
 * Seed = blockhash of the first finalized block strictly after `afterSlot`.
 * `afterSlot` is the chain tip recorded once the snapshot was saved (plus a margin), so the seed block
 * did not exist yet when the tickets were fixed and nobody could know it in advance.
 * Polls every 2s for up to maxWaitMs.
 */
export async function waitForSeedBlock(cfg, afterSlot, { maxWaitMs = 120_000, pollMs = 2_000 } = {}) {
  const snapshotSlot = afterSlot;
  const conn = connection(cfg);
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const finalized = await conn.getSlot('finalized');
    if (finalized > snapshotSlot) {
      const blocks = await conn.getBlocks(snapshotSlot + 1, finalized, 'finalized');
      if (blocks.length) {
        const slot = blocks[0];
        const block = await conn.getBlock(slot, {
          transactionDetails: 'none',
          rewards: false,
          maxSupportedTransactionVersion: 0,
          commitment: 'finalized',
        });
        if (!block?.blockhash) throw new Error('seed block missing');
        return { slot, blockhash: block.blockhash };
      }
    }
    if (Date.now() > deadline) throw new Error('timed out waiting for seed block');
    await sleep(pollMs);
  }
}

export async function getFinalizedBalance(cfg, address) {
  return BigInt(await connection(cfg).getBalance(new PublicKey(address), 'finalized'));
}

/**
 * Balance used for the pool: min(finalized, confirmed). Finalized alone still shows SOL from a
 * payout that is confirmed but not yet finalized (marked 'paid'), which would overstate the pool;
 * confirmed alone could count a deposit that is not final yet.
 */
export async function getPoolBalance(cfg, address) {
  const pk = new PublicKey(address);
  const conn = connection(cfg);
  const [fin, conf] = await Promise.all([conn.getBalance(pk, 'finalized'), conn.getBalance(pk, 'confirmed')]);
  return BigInt(Math.min(fin, conf));
}

/** Live mint balance for one wallet (sum over both token programs). */
export async function walletTokenBalance(cfg, address) {
  const conn = connection(cfg);
  const owner = new PublicKey(address);
  // One call filtered by mint (works for either token program) instead of listing every token account.
  const res = [await conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(cfg.mint) }, 'confirmed')];
  let raw = 0n;
  let decimals = null;
  for (const r of res) {
    for (const item of r.value) {
      const a = parseTokenAccount({ pubkey: item.pubkey.toBase58(), account: item.account }, cfg.mint);
      if (!a) continue;
      raw += BigInt(a.amount);
      decimals ??= a.decimals;
    }
  }
  return { raw, decimals };
}

/** Builds and signs a SOL transfer. Returns signature (bs58) and the serialized tx (base64). */
export async function signTransfer(cfg, keypair, to, lamports) {
  const conn = connection(cfg);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: keypair.publicKey, blockhash, lastValidBlockHeight }).add(
    SystemProgram.transfer({ fromPubkey: keypair.publicKey, toPubkey: new PublicKey(to), lamports: BigInt(lamports) }),
  );
  tx.sign(keypair);
  return {
    signature: bs58.encode(tx.signature),
    rawTx: tx.serialize().toString('base64'),
    blockhash,
    lastValidBlockHeight,
  };
}

/**
 * Waits for a stored, signed transaction to land, rebroadcasting the same bytes while its
 * blockhash can still land. Returns 'landed' | 'failed_onchain' | 'expired' | 'pending'.
 * 'expired' is only returned once the FINALIZED block height is past lastValidBlockHeight and the
 * signature is unknown even with searchTransactionHistory, so re-signing cannot double pay.
 */
export async function awaitTransfer(cfg, { signature, rawTx, lastValidBlockHeight }, { maxWaitMs = 90_000 } = {}) {
  const conn = connection(cfg);
  const raw = Buffer.from(rawTx, 'base64');
  const deadline = Date.now() + maxWaitMs;
  let lastSend = 0;
  let firstSend = true;
  for (;;) {
    const { value } = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const st = value[0];
    if (st) {
      if (st.err) return { outcome: 'failed_onchain', error: JSON.stringify(st.err) };
      if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return { outcome: 'landed' };
    }
    const height = await conn.getBlockHeight('finalized');
    if (!st && height > Number(lastValidBlockHeight)) {
      // double-check after the height check to close the race with a late landing
      const again = (await conn.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (!again) return { outcome: 'expired' };
      continue;
    }
    if (!st && Date.now() - lastSend > 4_000) {
      try {
        await conn.sendRawTransaction(raw, { skipPreflight: !firstSend, preflightCommitment: 'confirmed', maxRetries: 0 });
      } catch (e) {
        const msg = String(e?.message || e);
        if (!/already been processed|AlreadyProcessed/i.test(msg)) {
          if (firstSend) throw new Error(`send failed: ${msg.slice(0, 300)}`);
        }
      }
      firstSend = false;
      lastSend = Date.now();
    }
    if (Date.now() > deadline) return { outcome: 'pending' };
    await sleep(2_000);
  }
}
