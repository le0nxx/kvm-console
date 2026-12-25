const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { dialogBridgeScript } = require('../dist/main/scripts.js');

function page({ bridge = true } = {}) {
  const calls = [];
  const host = bridge
    ? {
        dialog: {
          alert: (message) => calls.push(['alert', message]),
          confirm: (message) => {
            calls.push(['confirm', message]);
            return message !== 'cancel';
          },
          prompt: (message, value) => {
            calls.push(['prompt', message, value]);
            return 'typed';
          },
        },
      }
    : undefined;
  const window = { __kvmHost: host };
  const env = { window, String };
  return { env, window, calls };
}

const run = (p) => vm.runInNewContext(dialogBridgeScript(), p.env);

test('alert/confirm/prompt are routed to the host bridge', () => {
  const p = page();
  assert.equal(run(p), true);
  p.window.alert('saved?');
  assert.equal(p.window.confirm('Save the IP settings?'), true);
  assert.equal(p.window.confirm('cancel'), false);
  assert.equal(p.window.prompt('Name', 'eth0'), 'typed');
  assert.deepEqual(p.calls, [
    ['alert', 'saved?'],
    ['confirm', 'Save the IP settings?'],
    ['confirm', 'cancel'],
    ['prompt', 'Name', 'eth0'],
  ]);
});

test('the bridge is installed once and skipped when the host is absent', () => {
  const p = page();
  run(p);
  const installed = p.window.confirm;
  run(p);
  assert.equal(p.window.confirm, installed);

  const bare = page({ bridge: false });
  assert.equal(run(bare), false);
  // no bridge: keep the previous (disabled) behaviour instead of throwing
  assert.equal(typeof bare.window.confirm, 'undefined');
});

test('a throwing bridge fails safe', () => {
  const window = {
    __kvmHost: {
      dialog: {
        alert: () => {
          throw new Error('gone');
        },
        confirm: () => {
          throw new Error('gone');
        },
        prompt: () => {
          throw new Error('gone');
        },
      },
    },
  };
  vm.runInNewContext(dialogBridgeScript(), { window, String });
  assert.doesNotThrow(() => window.alert('x'));
  assert.equal(window.confirm('x'), false);
  assert.equal(window.prompt('x'), null);
});
