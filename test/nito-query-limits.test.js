'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {MAX_TIME_MS, COUNT_INDEX} = require('../lib/nito-latest-page');
const {Index} = require('../lib/nito-index');
const store = require('../lib/nito-store');

function mockDatabase(t, collections) {
  const previous = mongoose.connection.db;
  const db = {collection: name => collections[name]};
  const endSession = t.mock.fn();
  const client = {startSession: () => ({endSession})};
  t.mock.method(mongoose.connection, 'getClient', () => client);
  mongoose.connection.db = db;
  t.after(() => { mongoose.connection.db = previous; });
  return {db, client, endSession};
}

test('a transaction page shares one client deadline and only gives MongoDB the remaining time', async t => {
  let now = 0, statsOptions;
  t.mock.method(performance, 'now', () => now);
  const {endSession} = mockDatabase(t, {
    coinstats: {findOne(query, options) {
      statsOptions = options;
      now += 100;
      return {txes: 1};
    }},
    txes: {find(query, options) {
      assert.equal(options.session, statsOptions.session);
      assert.equal(options.signal, statsOptions.signal);
      assert.equal(options.maxTimeMS, MAX_TIME_MS - 100);
      return {sort() { return this; }, limit() { return this; }, skip() { return this; }, toArray: async () => []};
    }}
  });
  await store.lastTransactions({start: 0, length: 10, min: 0n, internal: true});
  assert.ok(statsOptions.signal instanceof AbortSignal);
  assert.equal(statsOptions.maxTimeMS, MAX_TIME_MS);
  assert.equal(endSession.mock.callCount(), 1);
});

test('an address page can stop waiting without evicting or cancelling a shared count', async t => {
  const controllers = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, MAX_TIME_MS);
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  });
  const count = Promise.withResolvers();
  const countDocuments = t.mock.fn(() => count.promise);
  const {endSession} = mockDatabase(t, {
    nito_state: {findOne: () => ({hash: 'tip'})},
    addresses: {findOne: () => ({balance: '0'})},
    addresstxes: {countDocuments}
  });
  const page = () => store.addressTransactions('addr', 0, 10, true);
  const first = page();
  const second = page();
  await new Promise(setImmediate);
  controllers[1].abort(new Error('deadline'));
  await assert.rejects(second, /deadline/);
  assert.equal(endSession.mock.callCount(), 1);
  assert.equal(countDocuments.mock.calls[0].arguments[1].signal.aborted, false);
  count.resolve(0);
  assert.equal((await first).count, 0);
  assert.equal((await page()).count, 0);
  assert.equal(countDocuments.mock.callCount(), 1);
  assert.equal(endSession.mock.callCount(), 3);
});

test('the movement rebuild limits the indexed count and releases its snapshot on timeout', async t => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 15000);
    return controller.signal;
  });
  const {client, db, endSession} = mockDatabase(t, {
    nito_state: {findOne: () => ({hash: 'tip'})},
    txes: {countDocuments(query, options) {
      assert.equal(options.hint, COUNT_INDEX);
      assert.equal(options.maxTimeMS, 15000);
      controller.abort(new Error('deadline'));
      options.signal.throwIfAborted();
    }}
  });
  const index = new Index(client, db, null, 'Nito', {movementMinimum: '0.2'});
  await assert.rejects(index.refreshMovementCount(), /deadline/);
  assert.equal(endSession.mock.callCount(), 1);
});
