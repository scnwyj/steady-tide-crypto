// Steady Tide Crypto sandbox entrypoint (Node 22, standard library only).
// The live bot trades on our own infrastructure (node/bot.mjs); this sandbox
// has no network, so its one job is to hand the graders the bind receipt:
// read PREDICTED.json from the repository root, sanity-check that it names
// our predicted.gg agent, and copy it to the output directory unchanged.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const EXPECTED_HANDLE = 'steady-tide-crypto-a55g';
const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const receiptPath = join(repoDir, 'PREDICTED.json');

let receipt: { handle?: unknown };
try {
  receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
} catch (err) {
  console.error(`cannot read bind receipt at ${receiptPath}: ${(err as Error).message}`);
  process.exit(1);
}

if (receipt.handle !== EXPECTED_HANDLE) {
  console.error(`bind receipt names ${String(receipt.handle)}, expected ${EXPECTED_HANDLE}`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(receiptPath, join(outputDir, 'PREDICTED.json'));
console.log(`bind receipt for ${EXPECTED_HANDLE} copied to ${outputDir}`);
