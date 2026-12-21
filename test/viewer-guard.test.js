const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { viewerInputGuardScript } = require('../dist/main/scripts.js');

/**
 * Minimal AMI H5Viewer page: every element the guard touches exists, and
 * `display` decides which ones the firmware is currently showing.
 */
function page({ master = false, display = {}, status = '', reloaded = false, mousemode = 2 } = {}) {
  const clicks = {};
  const elements = {};
  for (const id of [
    'kvm_textbox',
    'master_dialog',
    'part_permission',
    'slave_dialog',
    'status_dialog',
    'status_ok',
    'request_full',
    'absolute_mm',
  ]) {
    elements[id] = {
      id,
      style: { setProperty() {}, display: '' },
      click() {
        clicks[id] = (clicks[id] || 0) + 1;
      },
    };
  }
  const window = { master, mousemode, addEventListener() {} };
  const document = {
    activeElement: null,
    body: {},
    getElementById: (id) => elements[id] || null,
    addEventListener() {},
    hasFocus: () => false,
  };
  const env = {
    window,
    document,
    sessionStorage: {
      getItem: (key) => (key === 'status' ? status : key === 'reloaded' ? (reloaded ? '1' : '0') : null),
    },
    getComputedStyle: (node) => ({ display: display[node.id] ?? 'block', visibility: 'visible' }),
    setTimeout: (fn) => setImmediate(fn),
    setImmediate,
    Date,
    Math,
    Boolean,
    console,
  };
  return { env, clicks, elements, window };
}

const run = (page) => vm.runInNewContext(viewerInputGuardScript(), page.env);

test('Slave Permission dialog is answered with Partial Permission', () => {
  const p = page({ master: true, display: { master_dialog: 'block' } });
  const res = run(p);

  assert.equal(p.clicks.part_permission, 1);
  assert.equal(p.window.__kvmMasterAnswers, 1);
  assert.equal(res.master, true);
});

test('request_full is never clicked while the firmware keeps it hidden', () => {
  // The button exists from page load with display:none; clicking it then asks
  // the BMC for full access on our own behalf and later pops the dialog with
  // our own IP.
  const p = page({ master: false, display: { request_full: 'none' } });
  run(p);

  assert.equal(p.clicks.request_full, undefined);
});

test('request_full is clicked once while partial access is shown, then backs off', () => {
  const p = page({ master: false, display: { request_full: 'inline-block' } });
  run(p);
  run(p);
  run(p);

  assert.equal(p.clicks.request_full, 1);
  assert.equal(p.window.__kvmFullTries, 1);
});

test('a pending request is not repeated', () => {
  const p = page({ master: false, display: { request_full: 'inline-block' } });
  p.env.window._video = { sock: { is_waiting_permission: true } };
  run(p);

  assert.equal(p.clicks.request_full, undefined);
});

test('informational status dialogs are dismissed', () => {
  for (const status of ['slave_permission_full', 'slave_permission_timeout', 'master_reconn']) {
    const p = page({ master: false, status, display: { status_dialog: 'block' } });
    run(p);
    assert.equal(p.clicks.status_ok, 1, `${status} should be dismissed`);
  }
});

test('status dialogs that end the session stay on screen', () => {
  for (const status of ['stop_session', 'slave_permission_none', 'invalid_session', 'connection_failure']) {
    const p = page({ master: false, status, display: { status_dialog: 'block' } });
    run(p);
    assert.equal(p.clicks.status_ok, undefined, `${status} must stay visible`);
  }
});

test('the reloaded-viewer guard is left alone', () => {
  const p = page({ master: false, reloaded: true, display: { status_dialog: 'block' } });
  run(p);

  assert.equal(p.clicks.status_ok, undefined);
});

test('the Permission Requested countdown is hidden while waiting', () => {
  const p = page({ master: false, display: { slave_dialog: 'block' } });
  run(p);

  assert.equal(p.elements.slave_dialog.style.display, 'none');
});

test('master sessions select absolute mouse mode', () => {
  const p = page({ master: true, mousemode: -1 });
  run(p);

  assert.equal(p.clicks.absolute_mm, 1);
});
