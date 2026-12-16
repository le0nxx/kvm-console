const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

test('an address that changed hands never lends its connection method', () => {
  const store = new Store(true);
  const a = store.upsert(
    device({
      vendor: 'huawei',
      model: '2288H V6',
      serial: 'AAA111',
      username: 'Administrator',
      password: 'A-pass',
      mode: 'vnc',
    }),
  );
  store.updateMeta(a.id, { vnc: { enabled: true, port: 5900, verifiedAt: 1 } });

  // Same address, different machine (different serial, different model, other vendor).
  const b = store.upsert(
    device({ vendor: 'dell', model: 'PowerEdge R660', serial: 'BBB222', username: 'root', password: 'B-pass' }),
  );

  assert.notEqual(b.id, a.id);
  const kept = store.get(b.id);
  assert.equal(kept.vendor, 'dell');
  assert.equal(kept.username, 'root');
  assert.equal(store.passwordOf(b.id), 'B-pass');
  assert.equal(kept.vnc, undefined);
  assert.equal(kept.mode, undefined);
  // The previous machine's record is untouched.
  assert.equal(store.get(a.id).vendor, 'huawei');
  assert.equal(store.get(a.id).mode, 'vnc');
  assert.equal(store.passwordOf(a.id), 'A-pass');
});

test('another model at the same address is a separate record', () => {
  const store = new Store(true);
  const a = store.upsert(device({ serial: 'AAA111', model: 'PowerEdge R660' }));
  // No serial on the new machine: only the model distinguishes it.
  const b = store.upsert(device({ vendor: 'inspur', model: 'NF5280M6' }));

  assert.notEqual(b.id, a.id);
  assert.equal(store.list().length, 2);
});

test('one-time migrations do not re-run on the next launch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-store-'));
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      migrations: { dellVncToWeb: true, vendorNameFix: true },
      devices: [
        {
          id: 'a1',
          vendor: 'dell',
          model: 'PowerEdge R660',
          host: '192.168.8.13',
          port: 443,
          scheme: 'https',
          username: 'root',
          secret: '',
          enc: 'plain',
          serial: '5XBXB74',
          mode: 'vnc',
          createdAt: 1,
        },
      ],
    }),
  );

  const store = new Store(false, file);
  // A Dell the user deliberately switched to VNC must stay on VNC.
  assert.equal(store.get('a1').mode, 'vnc');
  fs.rmSync(dir, { recursive: true, force: true });
});
