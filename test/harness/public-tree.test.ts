/**
 * This tree names no supplier.
 *
 * Which companies a deployment rents from is the deployment's business
 * (`src/providers/README.md`), and an adapter or a comment that names one does not belong
 * here. This test reads every tracked text file and fails on a word from a short list.
 *
 * The list is kept as SHA-256 digests, so that the file holding the rule does not break
 * it. To add a name: `printf %s the-name-in-lowercase | sha256sum`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const REFUSED = new Set([
  '31d1b3d540ecf85228db7797efbe7d198ec5406abd3f6e64f27f684e9a312d29',
  'b0fecae0f6ed6f03b98f987c4e6002aa9a7418f527ea70e34a90191f39b0b13e',
  '2785bccae6f4ccc10e0008ac4b42414edb79c242e56e6a9575dc37dc16a97f74',
  '3442bf51fd24a4457c51967f96b1a38bc4e07e249e76aa7a4ead25930f921fd2',
  '1ef78c7481c28547a7a0cf6f9e4a99c91d7a450f37b3b7247e676e96b29d33ae',
  'b23b068c8142639b4246e0e924954869cb48a4de5fa9b73935a4c47231ce84a3',
  '9076e9cb3c2bf56d8136dd73fb8647ee11289b87a3b7ddbb240e32701a0bf2c6',
  '375eca5944bc3c25474069b7d151fd48788a4d63f1298f1dc49dd79bc6d4dd72',
]);

/**
 * The one place a refused word may stand: the public container image community hosts
 * run is published under its author's name, and the agent pins it by that name and a
 * digest. It names an image, not a company this platform rents from.
 */
const EXEMPT = new Set(['host-agent/src/image.ts']);

function tracked(): string[] {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

test('no tracked file names a supplier', { skip: tracked().length === 0 ? 'not a git checkout' : false }, () => {
  const found: string[] = [];
  for (const file of tracked()) {
    if (EXEMPT.has(file) || file === 'package-lock.json') continue;
    let text: string;
    try {
      text = readFileSync(`${ROOT}${file}`, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    const words = new Set(`${file}\n${text}`.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []);
    for (const word of words) {
      if (REFUSED.has(createHash('sha256').update(word).digest('hex'))) found.push(`${file}: a refused name`);
    }
  }
  assert.deepEqual(found, []);
});
