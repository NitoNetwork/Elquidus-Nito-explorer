'use strict';

const money = require('./nito-amount');
const {poolMovement} = require('./nito-transaction');
const {COUNT_INDEX} = require('./nito-latest-page');

const ORCHARD_INDEX = 'nito_v4_orchard_movement';
const ORCHARD_ROWS = Object.freeze({schema_version: 2, privacy: 'orchard'});
const SCOPE = 'transparent_outputs_or_net_orchard';

function orchardFilterAmount(tx) {
  if (tx.privacy !== 'orchard') return null;
  const movement = poolMovement(tx.orchard);
  if (!movement) return null;
  // An Orchard-only fee is not a public transfer. Zero keeps it out of all
  // positive thresholds and out of the index range for missing filter keys.
  if (movement.direction === 'exit' && money.integer(tx.total) === 0n) return 0n;
  return money.integer(movement.amount_nitoshi);
}

function filter(minimum) {
  // Keep the ranges disjoint: a large change output and a large pool transfer
  // can belong to the same transaction. Never add the two amounts.
  return {$or: [
    {schema_version: 2, total: {$gte: minimum}},
    {...ORCHARD_ROWS, orchard_movement: {$gte: minimum}, total: {$lt: minimum}}
  ]};
}

async function countMatches(collection, query, options) {
  const [transparent, orchard] = query.$or;
  const outputs = await collection.countDocuments(transparent, {...options(), hint: COUNT_INDEX});
  const additional = await collection.countDocuments(orchard, {...options(), hint: ORCHARD_INDEX});
  return outputs + additional;
}

function movementMinimum(coins) {
  try {
    const minimum = money.nitoshi(String(coins));
    return minimum > 0n ? minimum : null;
  } catch (_) {
    return null;
  }
}

function countAt(state, minimum) {
  if (minimum == null) return null;
  const saved = state?.movement_count;
  return saved?.scope === SCOPE && saved.hash === state.hash && saved.minimum === minimum.toString() &&
    Number.isSafeInteger(saved.count) && saved.count >= 0 ? saved.count : null;
}

function afterBlock(state, hash, transactions, direction) {
  const saved = state.movement_count;
  if (typeof saved?.minimum !== 'string' || !/^\d{1,18}$/.test(saved.minimum)) return {};
  const minimum = money.integer(saved.minimum);
  const before = countAt(state, minimum);
  if (before == null) return {};
  let matches = 0;
  for (const tx of transactions) {
    if (money.integer(tx.total) >= minimum || (orchardFilterAmount(tx) ?? 0n) >= minimum) matches++;
  }
  const count = before + direction * matches;
  // Leave the previous hash in place on inconsistency. Readers fall back and
  // the next sync rebuilds the counter instead of using an invalid value.
  if (!Number.isSafeInteger(count) || count < 0) return {};
  return {movement_count: {...saved, hash, count}};
}

module.exports = {ORCHARD_INDEX, ORCHARD_ROWS, SCOPE, orchardFilterAmount, filter, countMatches, movementMinimum, countAt, afterBlock};
