'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {movementMinimum, countAt, afterBlock, SCOPE, orchardFilterAmount} = require('../lib/nito-movement-count');

test('configured movements include the exact threshold and follow the checkpoint on connect and disconnect', () => {
  const minimum = movementMinimum('0.1');
  assert.equal(minimum, 10000000n);
  const before = {hash: 'previous', movement_count: {scope: SCOPE, hash: 'previous', minimum: minimum.toString(), count: 0}};
  const transactions = ['0', '9999999', '10000000', '10000001'].map(total => ({total}));
  const advanced = {hash: 'next', ...afterBlock(before, 'next', transactions, 1)};
  assert.equal(countAt(advanced, minimum), 2);
  assert.deepEqual({hash: 'previous', ...afterBlock(advanced, 'previous', transactions, -1)}, before);
  assert.equal(countAt(advanced, movementMinimum('0.2')), null);
  assert.equal(countAt({...advanced, hash: 'reorg'}, minimum), null);
});

test('invalid movement configuration or inconsistent persisted counts require the indexed fallback', () => {
  for (const invalid of [undefined, 'broken', '0', '-1']) assert.equal(movementMinimum(invalid), null);
  const state = {hash: 'tip', movement_count: {scope: SCOPE, hash: 'tip', minimum: '1', count: 0}};
  assert.deepEqual(afterBlock(state, 'previous', [{total: '1'}], -1), {});
  assert.equal(countAt({...state, movement_count: {...state.movement_count, count: -1}}, 1n), null);
});

test('a transparent-only counter cannot be reused for Orchard movements at the same tip', () => {
  const old = {hash: 'tip', movement_count: {hash: 'tip', minimum: '1', count: 7}};
  assert.equal(countAt(old, 1n), null);
  assert.deepEqual(afterBlock(old, 'new', [{total: '1'}], 1), {});
});

test('count public Orchard flows in either direction once, without combining them with change or counting private fees', () => {
  const minimum = movementMinimum('1000000');
  const before = {hash: 'before', movement_count: {scope: SCOPE, hash: 'before', minimum: String(minimum), count: 8}};
  const tx = (total, delta) => ({privacy: 'orchard', total, orchard: {pool_delta_nitoshi: delta}});
  const matches = [
    tx('10668802200', '100002092439798'),
    tx('11243032558667', '597740815184005'),
    tx('0', String(minimum)),
    tx(String(minimum - 7000n), String(-minimum)),
    tx(String(minimum), String(-minimum - 7000n)),
    tx(String(minimum), '1')
  ];
  const ignored = [tx('0', String(minimum - 1n)), tx('1', String(1n - minimum)), tx('0', '0'),
    tx('0', String(-minimum)), tx('99', null), tx('0', 'bad'),
    {privacy: 'orchard', total: '1', orchard: {pool_delta_nitoshi: String(minimum), value_balance_nitoshi: '0'}}];
  assert.equal(orchardFilterAmount({privacy: 'orchard', total: '9', orchard: {value_balance_nitoshi: '11'}}), 11n);
  assert.equal(orchardFilterAmount(tx('0', '-7000')), 0n);
  assert.equal(orchardFilterAmount(tx('1', null)), null);
  for (const [rows, expected] of [[matches, 14], [ignored, 8]]) {
    const next = {hash: 'next', ...afterBlock(before, 'next', rows, 1)};
    assert.equal(countAt(next, minimum), expected);
    assert.deepEqual({hash: 'before', ...afterBlock(next, 'before', rows, -1)}, before);
  }
});
