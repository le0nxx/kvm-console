const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { vendorThemeSyncScript } = require('../dist/main/scripts.js');

class MutationObserverStub {
  constructor(callback) {
    this.callback = callback;
    MutationObserverStub.instances.push(this);
  }
  observe() {}
}
MutationObserverStub.instances = [];

/** html stub with just the attributes the theme sync reads and writes. */
function html({ cls = '', theme = null } = {}) {
  const attrs = new Map();
  if (cls !== null) attrs.set('class', cls);
  if (theme !== null) attrs.set('data-theme', theme);
  return {
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, String(value)),
    classList: {
      add: (...names) => {
        const set = new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        attrs.set('class', [...set].join(' '));
      },
      remove: (...names) => {
        const set = new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        attrs.set('class', [...set].join(' '));
      },
    },
  };
}

function run(documentElement, wantLight, sharedWindow = {}) {
  return vm.runInNewContext(vendorThemeSyncScript(wantLight), {
    document: { documentElement },
    window: sharedWindow,
    MutationObserver: MutationObserverStub,
    console,
  });
}

test('theme sync: a themed page is switched to the app mode', () => {
  const de = html({ cls: 'light-theme', theme: 'light' });

  assert.equal(run(de, false), 'applied:dark');
  assert.equal(de.getAttribute('data-theme'), 'dark');
  assert.equal(de.getAttribute('class'), 'dark-theme');
});

test('theme sync: a matching page is left as it is', () => {
  const de = html({ cls: 'dark-theme', theme: 'dark' });

  assert.equal(run(de, false), 'ok:dark');
  assert.equal(de.getAttribute('class'), 'dark-theme');
});

test('theme sync: pages without the vendor theme convention are untouched', () => {
  const de = html({ cls: 'app-root i18n-en', theme: null });

  assert.equal(run(de, true), null);
  assert.equal(de.getAttribute('data-theme'), null);
  assert.equal(de.getAttribute('class'), 'app-root i18n-en');
});

test('theme sync: unrelated classes survive the swap', () => {
  const de = html({ cls: 'app-root light-theme wide', theme: 'light' });

  assert.equal(run(de, false), 'applied:dark');
  assert.equal(de.getAttribute('class'), 'app-root wide dark-theme');
});

test('theme sync: light mode is applied too', () => {
  const de = html({ cls: 'dark-theme', theme: 'dark' });

  assert.equal(run(de, true), 'applied:light');
  assert.equal(de.getAttribute('data-theme'), 'light');
  assert.equal(de.getAttribute('class'), 'light-theme');
});
