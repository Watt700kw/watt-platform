/**
 * The standalone verifier, end to end.
 *
 * "Check it yourself" is a claim on the landing page. These tests build a real hour of
 * receipts, seal it on the chain stub, produce a proof in the shape
 * `GET /v1/receipts/{id}/proof` returns, and run `scripts/verify-receipt.ts` against it
 * as a separate process, so the script is tested without importing the server.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildTree, buildProof, hashPair, leafHash, sealPayload, type ReceiptLine } from './merkle.ts';
import { ChainStub, testWallet } from './chain.ts';
import { testClock } from './clock.ts';
import { owed } from './money.ts';
import { machineClass } from './catalog.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TREASURY = '0x00000000000000000000000000000000000000ee';

function receiptLine(index: number): ReceiptLine {
  const rate = machineClass('rtx4090-24').rate_uc_per_hour;
  const seconds = 1 + (index % 60);
  return {
    v: 1,
    receipt_id: `rcp_01JDPQ7W8Z4X0V9M3K2YT6B${String(index).padStart(3, '0').replace(/0/g, '0')}`,
    wallet: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
    kind: 'machine',
    what: `rtx 4090 · ${seconds}s`,
    hour: '2026-11-27T14',
    from: '2026-11-27T14:02:11.004Z',
    to: '2026-11-27T14:02:20.118Z',
    metered_seconds: seconds,
    amount_uc: owed(rate, seconds),
    basis: { unit: 'second', rate_uc_per_hour: rate, seconds },
  };
}

/** An hour sealed on chain, plus a proof for one of its receipts. */
function sealedHour(leafCount: number, index: number) {
  const clock = testClock();
  const chain = new ChainStub({ clock });
  chain.register(testWallet('treasury'));

  const lines = Array.from({ length: leafCount }, (_, i) => receiptLine(i));
  const leaves = lines.map(leafHash);
  const tree = buildTree(leaves);
  const payload = sealPayload('2026-11-27T14', tree.root);
  const tx = chain.writeSeal({ from: TREASURY, payload });
  chain.confirm();

  return {
    chain,
    tx,
    payload,
    proof: {
      receipt_id: lines[index]!.receipt_id,
      line: lines[index]!,
      leaf_hash: leaves[index]!,
      leaf_index: index,
      leaf_count: leafCount,
      hour: '2026-11-27T14',
      merkle_root: tree.root,
      path: buildProof(tree, index),
      seal: {
        hour: '2026-11-27T14',
        merkle_root: tree.root,
        tx_hash: tx.hash,
        state: 'confirmed',
      },
    },
  };
}

function runVerifier(proof: unknown): { status: number; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'watt-verify-'));
  try {
    const file = join(dir, 'proof.json');
    writeFileSync(file, JSON.stringify(proof, null, 2));
    try {
      const stdout = execFileSync(process.execPath, ['scripts/verify-receipt.ts', file], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error: unknown) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the verifier checks the receipt, not the string it was handed', () => {
  /*
   * The path check is computed from the leaf the verifier derives from the line, never
   * from the untrusted `proof.leaf_hash`.
   *
   * `verifyProof` accepts any 32-byte hex as a leaf, so an internal node of the tree
   * verifies against the root with the node's own path. A verifier that trusted the
   * claimed leaf would answer "is this string in the tree" rather than "is this receipt
   * in the tree". The test below asserts that the path check itself fails, independently
   * of the equality check that runs before it.
   */
  test('an internal node offered as a leaf fails the path check, not only the hash check', () => {
    const { proof } = sealedHour(8, 3);

    // A real internal node of this tree: the parent of leaves 0 and 1. It is genuinely
    // in the tree; nothing here is forged.
    const lines = Array.from({ length: 8 }, (_, i) => receiptLine(i));
    const leaves = lines.map(leafHash);
    const node = hashPair(leaves[0] as string, leaves[1] as string);

    // Its path to the root: sibling at depth 1, then the right half of the tree.
    const right01 = hashPair(leaves[2] as string, leaves[3] as string);
    const left47 = hashPair(
      hashPair(leaves[4] as string, leaves[5] as string),
      hashPair(leaves[6] as string, leaves[7] as string),
    );

    const forged = {
      ...proof,
      // The line stays a real receipt line; only the claimed leaf is the node.
      leaf_hash: node,
      leaf_index: 0,
      path: [
        { hash: right01, side: 'right' },
        { hash: left47, side: 'right' },
      ],
    };

    const result = runVerifier(forged);
    assert.equal(result.status, 1, 'the run must fail');

    const output = result.stdout + result.stderr;
    assert.match(
      output,
      /FAIL {2}the receipt line hashes to the stated leaf/,
      'the line does not hash to the node, and the verifier says so',
    );
    // The path check is computed from the line, so it fails too.
    assert.match(
      output,
      /FAIL {2}the path leads from the leaf to the root/,
      'the path check must be about the receipt, not about the string in the file',
    );
  });

  test('and the honest proof still passes both', () => {
    const { proof } = sealedHour(8, 3);
    const result = runVerifier(proof);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ok {4}the path leads from the leaf to the root/);
  });
});

describe('a genuine proof verifies', () => {
  test('and prints the payload to compare on chain', () => {
    const { proof, tx, payload } = sealedHour(1842, 417);
    const result = runVerifier(proof);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ok {4}the receipt line hashes to the stated leaf/);
    assert.match(result.stdout, /ok {4}the path leads from the leaf to the root/);
    assert.match(result.stdout, /ok {4}the root matches the seal for this hour/);
    assert.ok(result.stdout.includes(payload), 'the on-chain payload is printed for the reader');
    assert.ok(result.stdout.includes(tx.hash));
  });

  test('says plainly that the last step is the reader\'s', () => {
    const { proof } = sealedHour(8, 3);
    const { stdout } = runVerifier(proof);
    assert.match(stdout, /confirm that payload is the/);
    assert.match(stdout, /without you having to trust us/);
  });

  test('works for every leaf of a small hour, and for the only leaf of a tiny one', () => {
    for (const count of [1, 2, 3, 5, 8, 13]) {
      for (let i = 0; i < count; i += 1) {
        const { proof } = sealedHour(count, i);
        assert.equal(runVerifier(proof).status, 0, `count=${count} i=${i}`);
      }
    }
  });
});

describe('a tampered proof fails, and says which check failed', () => {
  test('an altered amount breaks the leaf hash', () => {
    const { proof } = sealedHour(64, 10);
    const tampered = { ...proof, line: { ...proof.line, amount_uc: proof.line.amount_uc + 1 } };
    const result = runVerifier(tampered);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL {2}the receipt line hashes to the stated leaf/);
    assert.match(result.stderr, /not in the sealed hour as presented/);
  });

  test('a one-micro-credit change is enough', () => {
    const { proof } = sealedHour(64, 10);
    // The smallest possible lie about a charge still fails.
    const tampered = { ...proof, line: { ...proof.line, amount_uc: proof.line.amount_uc - 1 } };
    assert.equal(runVerifier(tampered).status, 1);
  });

  test('a swapped path step breaks the root', () => {
    const { proof } = sealedHour(64, 10);
    const path = proof.path.slice();
    assert.ok(path.length >= 2);
    [path[0], path[1]] = [path[1]!, path[0]!];
    const result = runVerifier({ ...proof, path });

    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL {2}the path leads from the leaf to the root/);
  });

  test('a root that disagrees with the seal is caught', () => {
    const { proof } = sealedHour(64, 10);
    const result = runVerifier({
      ...proof,
      seal: { ...proof.seal, merkle_root: `0x${'00'.repeat(32)}` },
    });

    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL {2}the root matches the seal for this hour/);
  });

  test('a receipt line with an extra field is refused rather than hashed differently', () => {
    const { proof } = sealedHour(16, 2);
    const result = runVerifier({ ...proof, line: { ...proof.line, provider_cost_uc: 300 } });
    assert.equal(result.status, 2, 'malformed, not merely unverified');
    assert.match(result.stderr, /malformed/);
  });
});

describe('the verifier refuses nonsense', () => {
  test('a missing argument prints usage', () => {
    try {
      execFileSync(process.execPath, ['scripts/verify-receipt.ts'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.fail('should have exited non-zero');
    } catch (error: unknown) {
      const e = error as { status?: number; stderr?: string };
      assert.equal(e.status, 2);
      assert.match(e.stderr ?? '', /usage/);
    }
  });

  test('a proof missing a field says which one', () => {
    const { proof } = sealedHour(4, 1);
    const { path: _path, ...withoutPath } = proof;
    const result = runVerifier(withoutPath);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /missing "path"/);
  });
});
