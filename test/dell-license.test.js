const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  installedLicenseVerdict,
  licenseBlocksConsole,
  parseLicense,
} = require('../dist/main/dell-license.js');
const { KvmSession } = require('../dist/main/session.js');

/** Minimal KvmSession: only the pieces the license handling touches. */
function licenseSession(license) {
  const session = Object.create(KvmSession.prototype);
  session.id = 's1';
  session.disposed = false;
  session.device = { id: 's1', vendor: 'dell', host: '192.168.8.12', port: 443, scheme: 'https', license };
  session.state = 'loading';
  session.detail = '';
  session.viewerActive = false;
  session.shownWeb = [];
  session.updates = 0;
  session.hooks = {
    onUpdate: () => {
      session.updates += 1;
    },
    onShowWeb: (id) => session.shownWeb.push(id),
  };
  return session;
}

test('a license iDRAC flags Critical is not usable even without an expiry', () => {
  // Live shape from a PowerEdge R750 whose license is bound to another service
  // tag: installed, no expiry, Status.Health Critical -> console refuses to run.
  const foreign = {
    Description: 'iDRAC9 15g Enterprise License',
    ExpirationDate: null,
    Status: { Health: 'Critical', State: 'Enabled' },
  };
  assert.equal(installedLicenseVerdict(foreign), 'unusable');
});

test('a healthy installed license is usable; expired ones are expired', () => {
  // Live shape of a working iDRAC9 Enterprise license (.251 T440).
  const healthy = {
    Description: 'iDRAC9 Enterprise License',
    ExpirationDate: null,
    Status: { Health: 'OK', State: 'Enabled' },
  };
  assert.equal(installedLicenseVerdict(healthy), 'ok');

  const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  assert.equal(
    installedLicenseVerdict({ ExpirationDate: past, Status: { Health: 'OK' } }),
    'expired',
  );

  const future = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  assert.equal(installedLicenseVerdict({ ExpirationDate: future }), 'ok');
});

test('parseLicense keeps the service tag the license is issued for', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-lic-'));
  const file = path.join(dir, 'test.xml');
  fs.writeFileSync(
    file,
    `<?xml version="1.0"?>
<lns:LicenseClass xmlns:lns="http://www.dell.com/2011/12G/licensing">
  <lns:LicenseData>
    <lns:Schema lns:Vendor="Dell" lns:ID="iDRAC9"/>
    <lns:ServiceTag>42KR604</lns:ServiceTag>
    <lns:lang_en>iDRAC9 15g Enterprise License</lns:lang_en>
  </lns:LicenseData>
</lns:LicenseClass>`,
  );
  const parsed = parseLicense(file);
  assert.ok(parsed);
  assert.equal(parsed.serviceTag, '42KR604');
  assert.equal(parsed.schema, 'iDRAC9');

  // Evaluation licenses carry no service tag and must stay importable anywhere.
  const evalFile = path.join(dir, 'eval.xml');
  fs.writeFileSync(
    evalFile,
    `<lns:LicenseClass xmlns:lns="http://www.dell.com/2011/12G/licensing">
  <lns:LicenseData><lns:Schema lns:ID="iDRAC9"/><lns:Evaluation lns:Duration="P30D"/></lns:LicenseData>
</lns:LicenseClass>`,
  );
  const evalLicense = parseLicense(evalFile);
  assert.ok(evalLicense);
  assert.equal(evalLicense.serviceTag, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only a known-unusable license blocks the console (and stops retries)', () => {
  assert.equal(licenseBlocksConsole(undefined), false);
  assert.equal(licenseBlocksConsole({ state: 'ok', note: '已安装有效许可' }), false);
  assert.equal(licenseBlocksConsole({ state: 'activated', note: '已导入试用许可' }), false);
  // Could-not-check verdicts must not block a console that may well work.
  assert.equal(licenseBlocksConsole({ state: 'none', note: 'Redfish 不可用，跳过许可检查' }), false);
  assert.equal(licenseBlocksConsole({ state: 'none', note: '该设备没有 Redfish 许可服务' }), false);

  assert.equal(
    licenseBlocksConsole({
      state: 'failed',
      note: '许可不适用于本机：已安装的许可绑定服务标签 B8D31M3，本机是 42KR604',
    }),
    true,
  );
  assert.equal(
    licenseBlocksConsole({ state: 'none', note: '未找到 iDRAC9 许可文件（目录：/x）' }),
    true,
  );
});

test('a dead license ends the attempt with the reason and opens the BMC web page', () => {
  const session = licenseSession({
    state: 'failed',
    note: '许可不适用于本机：已安装的许可（iDRAC9 15g Enterprise License）绑定服务标签 B8D31M3，本机是 42KR604',
  });
  session.reportLicenseBlock();
  assert.equal(session.state, 'manual');
  assert.match(session.detail, /虚拟控制台不可用：许可不适用于本机/);
  assert.deepEqual(session.shownWeb, ['s1'], 'web page is surfaced for the manual import');
});

test('a transient console failure retries, a license failure does not', () => {
  const scheduled = [];
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms) => {
    scheduled.push(ms);
    return 0;
  };
  try {
    const broken = licenseSession({ state: 'failed', note: '许可不适用于本机' });
    broken.scheduleAutoRetry('控制台连接失败：VNC 连接已断开');
    assert.equal(scheduled.length, 0, 'no retry scheduled for a dead license');
    assert.equal(broken.detail, '');

    const healthy = licenseSession({ state: 'ok', note: '已安装有效许可' });
    healthy.scheduleAutoRetry('控制台连接失败：VNC 连接已断开');
    assert.equal(scheduled.length, 1);
    assert.match(healthy.detail, /自动重试 1\/3/);
  } finally {
    global.setTimeout = realSetTimeout;
  }
});
