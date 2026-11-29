import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import {
  PUMP_AMM_PROGRAM,
  PUMP_PROGRAM,
  ammSweepInstruction,
  distributeInstruction,
  parseBondingCurve,
  parseSharingConfig,
} from '../lib/fees.js';

const MINT = new PublicKey('8iJLsyTCfEiJjareRFXARNiy2HcQG1b5jFytAbW4pump');
const PRIZE = new PublicKey('AR9Xd3V4MgTJk8t3fWwvgVQomGUANdgovbiFBww5xNkH');
const OTHER = new PublicKey('C3Lj413BtajrbYY3XniXy3MnXYF4RSeYBXYMbCrXQUfA');
const CONFIG = new PublicKey('98q4d5FSYDSXgNTu7cNeAicckWW5HaemZjedwNZGTAnz');
// The live sharing config of this coin as read from mainnet on 2026-11-29 (first 148 bytes; the rest is zero).
const LIVE_CONFIG_HEX =
  'd84a0900388c5d4bfe020172963b2ce57ab6e04eb2338e9cb429a2ec8b4221f8' +
  '84c155dd9e8f5bca231b1f2216e7a1c092c1b74a74af7c0ee149fdea1a9c6fb1' +
  '67ee2d7bd7e3118aa28b4c01020000008be8c3ac200eef0903f3ded05a2fb0c4' +
  '60faa38842ed78a02e479e2b3bffc2da2823a40a055e51f0d9d24b2a9d4bbaf4' +
  'b05ba55055bb665123cf4f9a15486adc2c49e80300000000';

function liveConfig() {
  const data = Buffer.alloc(1024);
  Buffer.from(LIVE_CONFIG_HEX, 'hex').copy(data);
  return data;
}

test('sharing config: reads the two live shareholders and their shares', () => {
  const { shareholders } = parseSharingConfig(liveConfig(), MINT);
  assert.deepEqual(
    shareholders.map((s) => [s.address.toBase58(), s.bps]),
    [[PRIZE.toBase58(), 9000], [OTHER.toBase58(), 1000]],
  );
});

test('sharing config: refuses another mint, a bad count and shares that do not add up', () => {
  assert.throws(() => parseSharingConfig(liveConfig(), PRIZE), /another mint/);
  const count = liveConfig();
  count.writeUInt32LE(11, 76);
  assert.throws(() => parseSharingConfig(count, MINT), /shareholder count/);
  const zero = liveConfig();
  zero.writeUInt32LE(0, 76);
  assert.throws(() => parseSharingConfig(zero, MINT), /shareholder count/);
  const sum = liveConfig();
  sum.writeUInt16LE(8999, 80 + 32);
  assert.throws(() => parseSharingConfig(sum, MINT), /100%/);
  assert.throws(() => parseSharingConfig(Buffer.alloc(40), MINT), /too short/);
});

test('bonding curve: reads complete and creator', () => {
  const data = Buffer.alloc(206);
  CONFIG.toBuffer().copy(data, 49);
  assert.deepEqual(parseBondingCurve(data), { complete: false, creator: CONFIG });
  data[48] = 1;
  assert.equal(parseBondingCurve(data).complete, true);
  assert.throws(() => parseBondingCurve(Buffer.alloc(50)), /too short/);
});

test('distribute instruction: account order, flags and data match the published layout', () => {
  const ix = distributeInstruction({ payer: PRIZE, mint: MINT, sharingConfig: CONFIG, shareholders: [PRIZE, OTHER] });
  assert.equal(ix.programId.toBase58(), PUMP_PROGRAM.toBase58());
  assert.deepEqual([...ix.data], [255, 203, 19, 79, 244, 68, 8, 159, 0]);
  assert.equal(ix.keys.length, 14);
  assert.deepEqual(ix.keys[0], { pubkey: PRIZE, isSigner: true, isWritable: true });
  assert.equal(ix.keys[1].pubkey.toBase58(), MINT.toBase58());
  assert.equal(ix.keys[2].pubkey.toBase58(), 'Bss9udvzbiehaKv6VkA3VpHsfLpXn5ed1GegfmBDaA4a'); // bonding curve, as on chain
  assert.equal(ix.keys[3].pubkey.toBase58(), CONFIG.toBase58());
  assert.equal(ix.keys[4].pubkey.toBase58(), 'GCYVngdvHYNQV1VHUCSKcSC9Yck2xhnJzz6fkMbDHcpY'); // creator vault, as on chain
  assert.equal(ix.keys[4].isWritable, true);
  assert.equal(ix.keys[7].pubkey.toBase58(), PUMP_PROGRAM.toBase58());
  assert.equal(ix.keys[9].pubkey.toBase58(), 'So11111111111111111111111111111111111111112');
  // Only the payer signs, and the shareholders come last, writable, in config order.
  assert.equal(ix.keys.filter((k) => k.isSigner).length, 1);
  assert.deepEqual(ix.keys.slice(12).map((k) => [k.pubkey.toBase58(), k.isWritable]), [[PRIZE.toBase58(), true], [OTHER.toBase58(), true]]);
});

test('AMM sweep instruction: 12 accounts, payer is the only signer', () => {
  const ix = ammSweepInstruction({ payer: PRIZE, sharingConfig: CONFIG });
  assert.equal(ix.programId.toBase58(), PUMP_AMM_PROGRAM.toBase58());
  assert.deepEqual([...ix.data], [1, 33, 78, 185, 33, 67, 44, 92]);
  assert.equal(ix.keys.length, 12);
  assert.equal(ix.keys.filter((k) => k.isSigner).length, 1);
  assert.equal(ix.keys[5].pubkey.toBase58(), CONFIG.toBase58());
  assert.equal(ix.keys[8].pubkey.toBase58(), 'GCYVngdvHYNQV1VHUCSKcSC9Yck2xhnJzz6fkMbDHcpY');
});
