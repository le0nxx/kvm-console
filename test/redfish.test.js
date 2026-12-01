const test = require('node:test');
const assert = require('node:assert/strict');
const { startMockBmc } = require('../dist/main/mock.js');
const { RedfishClient, serverModel, healthFromSystem } = require('../dist/main/redfish.js');

test('redfish virtual media flow against the mock BMC', async () => {
  const bmc = await startMockBmc();
  try {
    const client = new RedfishClient(`http://127.0.0.1:${bmc.port}`, 'admin', 'admin');
    assert.equal(await client.available(), true);

    const targets = await client.discover();
    assert.ok(targets.manager.includes('/Managers/'));
    assert.ok(targets.system && targets.system.includes('/Systems/'));
    assert.equal(targets.slots.length, 1);

    const slot = client.pickCdSlot(targets);
    assert.ok(slot);
    assert.equal(slot.inserted, false);

    await client.insertMedia(slot, 'http://192.168.1.50:9000/demo.iso');
    let status = await client.status(slot);
    assert.equal(status.inserted, true);
    assert.equal(status.image, 'http://192.168.1.50:9000/demo.iso');

    await client.bootOnce(targets.system, 'Cd');
    await client.ejectMedia(slot);
    status = await client.status(slot);
    assert.equal(status.inserted, false);
  } finally {
    await bmc.close();
  }
});

test('redfish reports a friendly error for a non-redfish endpoint', async () => {
  const bmc = await startMockBmc();
  try {
    const client = new RedfishClient(`http://127.0.0.1:${bmc.port}/nope`, 'admin', 'admin');
    await assert.rejects(() => client.discover());
  } finally {
    await bmc.close();
  }
});

test('server model falls back to the OEM product name', () => {
  // xFusion iBMC leaves Systems/1.Model null on some firmware builds.
  assert.equal(serverModel({ Model: null, Oem: { xFusion: { ProductName: '2288H V6' } } }), '2288H V6');
  assert.equal(serverModel({ Model: '2288H V6', Oem: { xFusion: { ProductName: 'x' } } }), '2288H V6');
  assert.equal(serverModel({ Model: '', Oem: { Huawei: { ProductAlias: '2288H V6-32DIMM' } } }), '2288H V6-32DIMM');
  assert.equal(serverModel({ Model: null, Oem: { xFusion: { OSVersion: null } } }), '');
  assert.equal(serverModel(null), '');
});

test('health rolls Status and OEM alarms into one light', () => {
  const ok = healthFromSystem({ Status: { Health: 'OK' }, Oem: { xFusion: { HealthSummary: { CriticalAlarmCount: 0, MajorAlarmCount: 0, MinorAlarmCount: 0 } } } });
  assert.equal(ok.state, 'ok');

  // A minor alarm downgrades a still-"OK" status to a warning light.
  const warn = healthFromSystem({ Status: { Health: 'OK' }, Oem: { xFusion: { HealthSummary: { MinorAlarmCount: 2 } } } });
  assert.equal(warn.state, 'warn');
  assert.match(warn.note, /2 minor/);

  assert.equal(healthFromSystem({ Status: { Health: 'Warning' } }).state, 'warn');
  assert.equal(healthFromSystem({ Status: { Health: 'Critical' } }).state, 'critical');
  assert.equal(healthFromSystem({ Status: { Health: 'OK' }, Oem: { xFusion: { HealthSummary: { MajorAlarmCount: 1 } } } }).state, 'critical');
  assert.equal(healthFromSystem({}).state, 'unknown');
  assert.equal(healthFromSystem(null).state, 'unknown');
});
