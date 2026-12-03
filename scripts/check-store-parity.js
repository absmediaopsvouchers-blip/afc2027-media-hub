'use strict';

/**
 * Storage adapter parity check.
 *
 * The app's routes are written against one storage interface and the backend is
 * chosen at runtime from DATABASE_URL (src/store/index.js). That only holds if
 * every adapter exposes exactly the same method names — a method added to
 * pg-store but forgotten in file-store is a crash that only shows up on the
 * backend you aren't developing against.
 *
 * This script loads all three adapters WITHOUT connecting to anything (the pg
 * and mongoose drivers are required lazily inside each init(), so importing the
 * module is safe) and diffs their exported surface.
 *
 *   node scripts/check-store-parity.js
 *
 * Exits non-zero on any mismatch so it can gate a commit or CI run.
 */

const path = require('path');

const ADAPTERS = ['file-store', 'pg-store', 'mongo-store'];

/** Exported function names of one adapter, sorted. */
function surfaceOf(name) {
  const mod = require(path.join(__dirname, '..', 'src', 'store', name));
  return Object.keys(mod)
    .filter((k) => typeof mod[k] === 'function')
    .sort();
}

function main() {
  const surfaces = new Map();
  for (const name of ADAPTERS) {
    try {
      surfaces.set(name, surfaceOf(name));
    } catch (err) {
      console.error(`[parity] FAILED to load ${name}: ${err.message}`);
      process.exit(1);
    }
  }

  // Union of every method any adapter exposes.
  const all = [...new Set([...surfaces.values()].flat())].sort();

  const problems = [];
  for (const method of all) {
    const missing = ADAPTERS.filter((a) => !surfaces.get(a).includes(method));
    if (missing.length) problems.push({ method, missing });
  }

  const width = Math.max(...ADAPTERS.map((a) => a.length));
  console.log('Storage adapter surfaces');
  for (const a of ADAPTERS) {
    console.log(`  ${a.padEnd(width)}  ${surfaces.get(a).length} methods`);
  }
  console.log(`  ${'union'.padEnd(width)}  ${all.length} distinct methods\n`);

  if (!problems.length) {
    console.log(`[parity] OK — all ${ADAPTERS.length} adapters implement all ${all.length} methods.`);
    return;
  }

  console.error(`[parity] ${problems.length} method(s) are not implemented everywhere:\n`);
  for (const { method, missing } of problems) {
    console.error(`  ${method}  —  missing from: ${missing.join(', ')}`);
  }
  console.error(
    '\nEvery storage method must exist in file-store.js, pg-store.js AND mongo-store.js\n' +
      'with identical names, argument shapes and return shapes.'
  );
  process.exit(1);
}

main();
