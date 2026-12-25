const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseArpTable,
  cidrFromInterface,
  detectVendor,
  hostCount,
  hostsInCidr,
  matchKnown,
  redfishHostIdentity,
} = require('../dist/main/scanner.js');

test('parseArpTable reads ip neigh output', () => {
  const text = [
    '192.168.10.11 dev eth0 lladdr aa:bb:cc:dd:ee:01 REACHABLE',
    '192.168.10.12 dev eth0 lladdr aa:bb:cc:dd:ee:02 STALE',
    '192.168.10.13 dev eth0 FAILED',
  ].join('\n');
  const table = parseArpTable(text);
  assert.equal(table['192.168.10.11'], 'aa:bb:cc:dd:ee:01');
  assert.equal(table['192.168.10.12'], 'aa:bb:cc:dd:ee:02');
  assert.equal(table['192.168.10.13'], undefined);
});

test('parseArpTable also understands arp -an', () => {
  const table = parseArpTable('? (192.168.1.5) at 00:11:22:33:44:55 [ether] on eth0');
  assert.equal(table['192.168.1.5'], '00:11:22:33:44:55');
});

test('cidrFromInterface computes the network', () => {
  assert.equal(cidrFromInterface('192.168.10.37', '255.255.255.0'), '192.168.10.0/24');
  assert.equal(cidrFromInterface('10.1.2.3', '255.255.0.0'), '10.1.0.0/16');
});

test('hostCount caps huge ranges at one /24', () => {
  assert.equal(hostCount('192.168.10.0/24'), 254);
  assert.equal(hostCount('10.0.0.0/16'), 254);
});

test('hostsInCidr honours the network address', () => {
  assert.deepEqual(hostsInCidr('192.168.8.12/30'), ['192.168.8.13', '192.168.8.14']);
  assert.equal(hostsInCidr('192.168.8.0/24').length, 254);
  assert.equal(hostsInCidr('192.168.8.0/24')[0], '192.168.8.1');
  assert.equal(hostsInCidr('192.168.8.0/24').at(-1), '192.168.8.254');
});

test('detectVendor recognises the big four', () => {
  assert.equal(detectVendor('Huawei iBMC'), 'huawei');
  assert.equal(detectVendor('xFusion FusionServer'), 'xfusion');
  assert.equal(detectVendor('Dell Inc. PowerEdge R750'), 'dell');
  assert.equal(detectVendor('Inspur NF5280M6'), 'inspur');
  assert.equal(detectVendor('IEIT SYSTEMS NF5280-A7-A0-R0-00'), 'inspur');
  assert.equal(detectVendor('unknown vendor'), undefined);
});

test('matchKnown finds a saved record by serial after the machine moved', () => {
  const known = [
    { host: '192.168.8.50', port: 443, username: 'root', password: 'p1', serial: '43NVKB4' },
    { host: '192.168.8.11', port: 443, username: 'root', password: 'calvin', serial: '1FJSSJ4' },
  ];
  const matched = matchKnown(known, { serial: '43NVKB4' }, '192.168.8.11', 443);
  assert.deepEqual(
    matched.map((k) => k.serial),
    ['43NVKB4'],
  );
});

test('matchKnown never hands out another machine\'s record', () => {
  const known = [
    { host: '192.168.8.11', port: 443, username: 'root', password: 'calvin', serial: '1FJSSJ4' },
  ];
  assert.deepEqual(matchKnown(known, { serial: 'ZZZZZZ' }, '192.168.8.11', 443), []);
});

test('matchKnown falls back to the address when the host has no serial', () => {
  const known = [{ host: '192.168.8.11', port: 443, username: 'root', password: 'x', serial: '2FJSSJ4' }];
  assert.equal(matchKnown(known, {}, '192.168.8.11', 443).length, 1);
  assert.equal(matchKnown(known, {}, '192.168.8.12', 443).length, 0);
});

test('matchKnown ignores an address record that names another model', () => {
  const known = [
    { host: '192.168.8.11', port: 443, username: 'root', password: 'old', model: 'PowerEdge R660' },
  ];
  // Same address, no serial reported, but the model says it is another machine.
  assert.deepEqual(matchKnown(known, { model: 'PowerEdge R760xa' }, '192.168.8.11', 443), []);
  // Same model and address: still a candidate.
  assert.equal(matchKnown(known, { model: 'PowerEdge R660' }, '192.168.8.11', 443).length, 1);
});

test('redfishHostIdentity reads IEIT/Inspur identity out of the OEM Public block', () => {
  // Live /redfish/v1 of an NF5280-A7 (IEIT SYSTEMS, Redfish 1.13): no Vendor,
  // no Product, no top-level SerialNumber.
  const root = {
    RedfishVersion: '1.13.0',
    Oem: {
      Public: {
        ManagementIPv4: '192.168.8.9',
        Manufacturer: 'IEIT SYSTEMS',
        Model: 'NF5280-A7-A0-R0-00',
        SerialNumber: '28DB15993',
      },
    },
  };
  assert.deepEqual(redfishHostIdentity(root), {
    vendor: 'inspur',
    model: 'NF5280-A7-A0-R0-00',
    serial: '28DB15993',
  });
});

test('redfishHostIdentity keeps the Huawei/xFusion and Dell shapes', () => {
  const huawei = {
    RedfishVersion: '1.8.0',
    Vendor: 'Huawei',
    Product: 'iBMC',
    SerialNumber: '2106186291X3S4000265',
    Oem: { Huawei: { ProductName: '2288H V6', SerialNumber: '2106186291X3S4000265' } },
  };
  assert.deepEqual(redfishHostIdentity(huawei), {
    vendor: 'huawei',
    model: '2288H V6',
    serial: '2106186291X3S4000265',
  });

  const dell = {
    RedfishVersion: '1.15.0',
    Vendor: 'Dell',
    Product: 'Integrated Dell Remote Access Controller',
    Oem: { Dell: { ServiceTag: '6GPHJ23' } },
  };
  assert.deepEqual(redfishHostIdentity(dell), { vendor: 'dell', serial: '6GPHJ23' });
});
