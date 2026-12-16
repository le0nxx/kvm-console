const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../dist/main/store.js');

function device(over) {
  return {
    vendor: 'dell',
    host: '192.168.8.10',
    port: 443,
    scheme: 'https',
    username: 'root',
    password: 'calvin',
    ...over,
  };
}

test('a machine that moves address keeps one record', () => {
  const store = new Store(true);
  const first = store.upsert(device({ serial: '2FJSSJ4', model: 'PowerEdge R6625' }));
  const moved = store.upsert(device({ serial: '2FJSSJ4', host: '192.168.8.44' }));

  assert.equal(moved.id, first.id);
  assert.equal(moved.host, '192.168.8.44');
  assert.equal(store.list().length, 1);
});

test('two machines that share an address keep two records', () => {
  const store = new Store(true);
  const a = store.upsert(device({ serial: 'AAA111', model: 'PowerEdge R660' }));
  const b = store.upsert(device({ serial: 'BBB222', model: 'PowerEdge R6625' }));

  assert.notEqual(a.id, b.id);
  assert.equal(store.list().length, 2);
  assert.equal(store.findIdentity({ serial: 'bbb222', host: '192.168.8.99' }).id, b.id);
});

test('a record keyed by address is upgraded instead of duplicated', () => {
  const store = new Store(true);
  const unknown = store.upsert(device({ model: 'PowerEdge R6625' }));
  const known = store.upsert(device({ serial: '2FJSSJ4', model: 'PowerEdge R6625' }));

  assert.equal(known.id, unknown.id);
  assert.equal(store.list().length, 1);
  assert.equal(store.get(unknown.id).serial, '2FJSSJ4');
});

test('machines without a serial fall back to model + address', () => {
  const store = new Store(true);
  const a = store.upsert(device({ vendor: 'generic', model: 'X11DPH-T' }));
  const again = store.upsert(device({ vendor: 'generic', model: 'X11DPH-T' }));
  const other = store.upsert(device({ vendor: 'generic', model: 'X12DPG-QT' }));

  assert.equal(again.id, a.id);
  assert.notEqual(other.id, a.id);
});

test('discovering another machine on an address keeps the previous one in history', () => {
  const store = new Store(true);
  const r660 = store.upsert(device({ serial: '5XBXB74', model: 'PowerEdge R660' }));
  store.updateMeta(r660.id, { serial: '2FJSSJ4', model: 'PowerEdge R6625' });

  const rows = store.list();
  assert.equal(rows.length, 2);
  assert.equal(store.get(r660.id).serial, '2FJSSJ4');
  assert.equal(store.get(r660.id).model, 'PowerEdge R6625');
  const previous = rows.find((d) => d.id !== r660.id);
  assert.equal(previous.serial, '5XBXB74');
  assert.equal(previous.open, false);
});

test('a serial that already has a record is folded into the open one', () => {
  const store = new Store(true);
  const known = store.upsert(device({ serial: '2FJSSJ4', model: 'PowerEdge R6625', host: '192.168.8.11' }));
  const stale = store.upsert(device({ serial: '5XBXB74', model: 'PowerEdge R660', host: '192.168.8.13' }));

  store.updateMeta(stale.id, { serial: '2FJSSJ4' });

  assert.equal(store.list().length, 1);
  assert.equal(store.findBySerial('2FJSSJ4').id, stale.id);
  assert.notEqual(store.findBySerial('2FJSSJ4').id, known.id);
});

test('a relocated record keeps its saved login', () => {
  const store = new Store(true);
  const first = store.upsert(device({ serial: '2FJSSJ4', model: 'PowerEdge R6625', password: 's3cret!' }));
  const moved = store.upsert(device({ serial: '2FJSSJ4', host: '192.168.8.44', password: '' }));

  assert.equal(moved.id, first.id);
  assert.equal(store.passwordOf(first.id), 's3cret!');
  assert.equal(store.get(first.id).host, '192.168.8.44');
});
