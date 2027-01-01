'use strict';
const {Decimal128} = require('mongodb');
const money = require('./nito-amount');
const txlib = require('./nito-transaction');
const movementCount = require('./nito-movement-count');
const {COUNT_INDEX} = require('./nito-latest-page');
const MOVEMENT_COUNT_MAX_MS = 15000;
const decimal = value => Decimal128.fromString(String(value));
const HASH_UNIT_DIVISORS = Object.freeze({H: 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18});

function orchardFields(tx) {
  if (tx.privacy !== 'orchard') return {};
  const amount = movementCount.orchardFilterAmount(tx);
  return {orchard_movement: amount == null ? null : decimal(amount)};
}

async function indexOrchardMovements(collection) {
  await collection.createIndex({orchard_movement: 1, total: 1}, {
    name: movementCount.ORCHARD_INDEX, partialFilterExpression: movementCount.ORCHARD_ROWS
  });
  // Existing V4 rows already contain the signed pool delta. Resume interrupted
  // upgrades using the partial index, without replaying blocks or changing total.
  const missing = {...movementCount.ORCHARD_ROWS, orchard_movement: {$exists: false}};
  const rows = collection.find(missing, {
    hint: movementCount.ORCHARD_INDEX, projection: {privacy: 1, orchard: 1, total: 1}
  });
  let batch = [];
  for await (const tx of rows) {
    batch.push({updateOne: {filter: {_id: tx._id, ...missing}, update: {$set: orchardFields(tx)}}});
    if (batch.length === 500) {
      await collection.bulkWrite(batch);
      batch = [];
    }
  }
  if (batch.length) await collection.bulkWrite(batch);
}

function networkHashInUnit(hashesPerSecond, unit = 'H') {
  const value = Number(hashesPerSecond);
  const divisor = HASH_UNIT_DIVISORS[String(unit).toUpperCase()];
  if (!Number.isFinite(value) || value < 0 || !divisor) return null;
  return value / divisor;
}

class Index {
  constructor(client, db, rpc, coin = 'Nito', options = {}) {
    Object.assign(this, {client, db, rpc, coin});
    this.networkHashUnit = String(options.networkHashUnit || 'H').toUpperCase();
    this.networkHistoryLimit = Math.max(1, Number(options.networkHistoryLimit) || 1440);
    this.movementMinimum = movementCount.movementMinimum(options.movementMinimum);
  }
  async init() {
    const hello = await this.db.command({hello: 1});
    if (!hello.setName && hello.msg !== 'isdbgrid') throw Error('Atomic indexing requires a MongoDB replica set');
    const tip = await this.rpc('getblockchaininfo', []);
    if (tip.pruned) throw Error('Full explorer indexing requires an archival Core node');
    const indexes = await this.rpc('getindexinfo', []);
    if (!indexes.txindex || !indexes.txindex.synced) throw Error('A synchronized txindex is required');
    if (!indexes.coinstatsindex || !indexes.coinstatsindex.synced) throw Error('A synchronized coinstatsindex is required');
    const genesis = await this.rpc('getblockhash', [0]);
    let state = await this.db.collection('nito_state').findOne({_id: this.coin});
    if (!state) {
      for (const name of ['txes', 'addresses', 'addresstxes']) {
        if (await this.db.collection(name).findOne({})) throw Error('Legacy index detected; rebuild in a new isolated database');
      }
      state = {_id: this.coin, schema_version: 2, chain: tip.chain, genesis, height: 0, hash: genesis};
      await this.db.collection('nito_state').insertOne(state);
    }
    if (state.schema_version !== 2 || state.chain !== tip.chain || state.genesis !== genesis) throw Error('Index network/schema mismatch');
    for (const name of ['txes', 'addresses', 'addresstxes', 'nito_blocks', 'nito_pools', 'coinstats', 'orphans', 'networkhistories']) {
      try { await this.db.createCollection(name); } catch (e) { if (e.code !== 48) throw e; }
    }
    await this.db.collection('txes').createIndex({txid: 1}, {unique: true});
    await this.db.collection('txes').createIndex({blockindex: -1, block_tx_index: -1, txid: 1});
    await this.db.collection('txes').createIndex({schema_version: 1, total: 1}, {name: COUNT_INDEX});
    await indexOrchardMovements(this.db.collection('txes'));
    await this.db.collection('addresses').createIndex({a_id: 1}, {unique: true});
    await this.db.collection('addresses').createIndex({balance: -1, a_id: 1});
    await this.db.collection('addresses').createIndex({received: -1, a_id: 1});
    await this.db.collection('addresstxes').createIndex({a_id: 1, txid: 1}, {unique: true});
    await this.db.collection('addresstxes').createIndex({a_id: 1, blockindex: -1, block_tx_index: -1, txid: 1});
    await this.db.collection('nito_blocks').createIndex({height: 1}, {unique: true});
    await this.db.collection('networkhistories').createIndex({chain: 1, blockindex: 1},
      {unique: true, name: 'nito_v4_chain_height_unique'});
    await this.db.collection('networkhistories').createIndex({blockhash: 1},
      {unique: true, sparse: true, name: 'nito_v4_blockhash_unique'});
    return state;
  }
  async atomic(fn) {
    const session = this.client.startSession();
    try { return await session.withTransaction(() => fn(session), {readConcern: {level: 'snapshot'}, writeConcern: {w: 'majority'}}); }
    finally { await session.endSession(); }
  }
  async state(session) { return this.db.collection('nito_state').findOne({_id: this.coin}, {session}); }
  async refreshMovementCount() {
    const minimum = this.movementMinimum;
    if (minimum == null || movementCount.countAt(await this.state(), minimum) != null) return;
    const session = this.client.startSession({snapshot: true});
    let state, count;
    try {
      state = await this.state(session);
      if (movementCount.countAt(state, minimum) != null) return;
      const signal = AbortSignal.timeout(MOVEMENT_COUNT_MAX_MS);
      count = await movementCount.countMatches(this.db.collection('txes'), movementCount.filter(decimal(minimum)),
        () => ({session, signal, maxTimeMS: MOVEMENT_COUNT_MAX_MS}));
    } finally { await session.endSession(); }
    // Persist only if the reader's checkpoint is still the indexed tip.
    await this.db.collection('nito_state').updateOne({_id: this.coin, hash: state.hash, schema_version: 2},
      {$set: {movement_count: {scope: movementCount.SCOPE, hash: state.hash, minimum: minimum.toString(), count}}});
  }
  async addressEffects(tx, direction, session) {
    const grouped = new Map();
    for (const [field, rows] of [['sent', tx.vin], ['received', tx.vout]]) {
      for (const row of rows) {
        if (!row.addresses || row.addresses === 'coinbase' || txlib.privateAddress(row.addresses)) continue;
        const sums = grouped.get(row.addresses) || {sent: 0n, received: 0n};
        sums[field] += money.integer(row.amount); grouped.set(row.addresses, sums);
      }
    }
    for (const [address, sums] of grouped) {
      const net = sums.received - sums.sent;
      const inc = {sent: decimal(sums.sent * direction), received: decimal(sums.received * direction), balance: decimal(net * direction)};
      await this.db.collection('addresses').updateOne({a_id: address}, {$inc: inc}, {upsert: direction === 1n, session});
      if (direction === 1n) await this.db.collection('addresstxes').insertOne({a_id: address, txid: tx.txid,
        blockindex: tx.blockindex, block_tx_index: tx.block_tx_index, amount: decimal(net)}, {session});
    }
    if (direction === -1n) await this.db.collection('addresstxes').deleteMany({txid: tx.txid}, {session});
  }
  async connect(block, transactions, fault) {
    return this.atomic(async session => {
      const state = await this.state(session);
      if (state.hash === block.hash) return; // an acknowledged or retried block
      if (state.hash !== block.previousblockhash || state.height + 1 !== block.height) throw Error('Index tip changed; retry sync');
      for (const tx of transactions) {
        if (!tx.metadata_complete) throw Error('Incomplete transaction; index checkpoint not advanced');
        await this.addressEffects(tx, 1n, session);
        if (fault) await fault(tx);
        await this.db.collection('txes').insertOne({...tx, total: decimal(tx.total), ...orchardFields(tx)}, {session});
      }
      await this.db.collection('nito_blocks').insertOne({_id: block.hash, height: block.height, previous: block.previousblockhash}, {session});
      await this.db.collection('orphans').deleteMany({orphan_blockhash: block.hash}, {session});
      await this.db.collection('orphans').updateMany({blockindex: block.height}, {$set: {good_blockhash: block.hash}}, {session});
      await this.db.collection('nito_state').updateOne({_id: this.coin, hash: state.hash},
        {$set: {height: block.height, hash: block.hash, ...movementCount.afterBlock(state, block.hash, transactions, 1)}}, {session});
      await this.db.collection('coinstats').updateOne({coin: this.coin}, {$set: {last: block.height, count: block.height,
        schema_version: 2}, $inc: {txes: transactions.length}}, {upsert: true, session});
    });
  }
  async disconnect() {
    return this.atomic(async session => {
      const state = await this.state(session);
      if (!state.height) throw Error('Cannot disconnect genesis');
      const block = await this.db.collection('nito_blocks').findOne({_id: state.hash}, {session});
      if (!block) throw Error('Index checkpoint has no block');
      const txs = await this.db.collection('txes').find({blockhash: state.hash}, {session}).toArray();
      for (const tx of txs) await this.addressEffects(tx, -1n, session);
      await this.db.collection('txes').deleteMany({blockhash: state.hash}, {session});
      await this.db.collection('nito_blocks').deleteOne({_id: state.hash}, {session});
      await this.db.collection('nito_pools').deleteOne({_id: state.hash}, {session});
      await this.db.collection('networkhistories').deleteMany({chain: state.chain, blockindex: {$gte: state.height}}, {session});
      await this.db.collection('orphans').updateOne({orphan_blockhash: state.hash}, {$set: {orphan_blockhash: state.hash,
        blockindex: state.height, prev_blockhash: block.previous, good_blockhash: null, next_blockhash: null}}, {upsert: true, session});
      await this.db.collection('nito_state').updateOne({_id: this.coin, hash: state.hash},
        {$set: {height: state.height - 1, hash: block.previous, ...movementCount.afterBlock(state, block.previous, txs, -1)}}, {session});
      await this.db.collection('coinstats').updateOne({coin: this.coin}, {$set: {last: state.height - 1, count: state.height - 1,
        schema_version: 2}, $inc: {txes: -txs.length}}, {session});
    });
  }
  async reconcile() {
    while (true) {
      const state = await this.state();
      const tip = await this.rpc('getblockchaininfo', []);
      if (tip.chain !== state.chain) throw Error('Core network changed');
      if (state.height <= tip.blocks && await this.rpc('getblockhash', [state.height]) === state.hash) return;
      await this.disconnect();
    }
  }
  async collectNetworkHistory() {
    const state = await this.state();
    const firstHeight = Math.max(0, state.height - this.networkHistoryLimit + 1);
    const history = this.db.collection('networkhistories');
    await history.deleteMany({$or: [
      {chain: state.chain, blockindex: {$lt: firstHeight}},
      {chain: state.chain, blockindex: {$gt: state.height}}
    ]});
    const existing = new Map((await history.find({chain: state.chain,
      blockindex: {$gte: firstHeight, $lte: state.height}},
    {projection: {blockindex: 1, blockhash: 1, nethash_hps: 1}}).toArray()).map(row => [row.blockindex, row]));
    for (let height = firstHeight; height <= state.height; height++) {
      try {
        const hash = await this.rpc('getblockhash', [height]);
        const saved = existing.get(height);
        if (saved && saved.blockhash === hash && Number.isFinite(saved.nethash_hps)) continue;
        const header = await this.rpc('getblockheader', [hash]);
        const hashesPerSecond = Number(await this.rpc('getnetworkhashps', [120, height]));
        const nethash = networkHashInUnit(hashesPerSecond, this.networkHashUnit);
        const difficulty = typeof header.difficulty === 'object'
          ? Number(header.difficulty['proof-of-work']) : Number(header.difficulty);
        if (nethash == null || !Number.isFinite(difficulty) || !Number.isSafeInteger(header.time)) continue;
        if (await this.rpc('getblockhash', [height]) !== hash) continue;
        await history.replaceOne({chain: state.chain, blockindex: height}, {
          chain: state.chain,
          blockindex: height,
          blockhash: hash,
          nethash_hps: hashesPerSecond,
          nethash,
          nethash_unit: this.networkHashUnit,
          difficulty_pow: difficulty,
          difficulty_pos: 0,
          timestamp: header.time
        }, {upsert: true});
      } catch (_) {
        // Leave a gap rather than turning an unavailable RPC value into zero.
        // The next run retries every missing height.
      }
    }
  }
  async sync(collect, stopped = () => false) {
    await this.init();
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.reconcile();
      const target = await this.rpc('getblockcount', []);
      while (!stopped()) {
        const state = await this.state();
        if (state.height >= target) break;
        const hash = await this.rpc('getblockhash', [state.height + 1]);
        const block = await this.rpc('getblock', [hash, 3]);
        const txs = [];
        for (const raw of block.tx) txs.push({...await txlib.normalize(raw, this.rpc, block), block_tx_index: txs.length});
        if (await this.rpc('getblockhash', [block.height]) !== hash) { await this.reconcile(); continue; }
        await this.connect(block, txs);
      }
      await this.reconcile();
      let state = await this.state();
      if (!stopped() && attempt < 2 && await this.rpc('getblockcount', []) > state.height) continue;
      const pools = await collect();
      await this.atomic(async session => {
        state = await this.state(session);
        const valid = pools.status === 'available' && pools.chain === state.chain && pools.blocks === state.height && pools.bestblockhash === state.hash;
        const fields = {schema_version: 2, last: state.height, count: state.height,
          blockchain_last_updated: Math.floor(Date.now() / 1000)};
        if (valid) Object.assign(fields, {supply: pools.total.chainValue, pools,
          supply_scope: 'confirmed_chain_value_including_immature'});
        await this.db.collection('coinstats').updateOne({coin: this.coin}, {$set: fields,
          $setOnInsert: {txes: 0}}, {upsert: true, session});
        if (valid) await this.db.collection('nito_pools').replaceOne({_id: state.hash}, {_id: state.hash, ...pools}, {upsert: true, session});
      });
      state = await this.state();
      if (stopped() || attempt === 2 || await this.rpc('getblockcount', []) <= state.height) break;
    }
    if (!stopped() && this.movementMinimum != null) {
      try { await this.refreshMovementCount(); } catch (error) {
        console.warn('Movement count refresh will retry:', error.name, error.code || '');
      }
    }
    await this.collectNetworkHistory();
    return this.state();
  }
}
module.exports = {Index, decimal, networkHashInUnit};
