const test = require('node:test');
const assert = require('node:assert/strict');

const { installWebLoadingCover } = require('../dist/preload/web-loading.js');

class MutationObserverStub {
  constructor(callback) {
    this.callback = callback;
    this.disconnected = false;
    MutationObserverStub.instances.push(this);
  }
  observe() {}
  disconnect() {
    this.disconnected = true;
  }
}
MutationObserverStub.instances = [];
globalThis.MutationObserver = MutationObserverStub;

/** Minimal DOM: enough for the loading cover to mount, lift and be inspected. */
function makeDoc(readyState = 'loading', { withRoot = true } = {}) {
  const byId = new Map();
  const classSet = new Set();
  const attrs = new Map();

  const el = (tag) => ({
    tagName: tag.toUpperCase(),
    id: '',
    style: { cssText: '' },
    textContent: '',
    children: [],
    removed: false,
    append(...nodes) {
      for (const n of nodes) {
        this.children.push(n);
        if (n.id) byId.set(n.id, n);
      }
      return this;
    },
    remove() {
      this.removed = true;
      if (this.id) byId.delete(this.id);
    },
  });

  const mkRoot = () => ({
    classList: {
      add: (...names) => names.forEach((n) => classSet.add(n)),
      remove: (...names) => names.forEach((n) => classSet.delete(n)),
      contains: (n) => classSet.has(n),
    },
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: (name) => attrs.delete(name),
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
  });

  const doc = {
    readyState,
    documentElement: withRoot ? mkRoot() : null,
    __mkRoot: mkRoot,
    head: el('head'),
    createElement: (tag) => el(tag),
    getElementById: (id) => byId.get(id) ?? null,
  };
  doc.__classes = classSet;
  doc.__attrs = attrs;
  return doc;
}

function makeWin() {
  const listeners = new Map();
  return {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    fire: (type) => (listeners.get(type) || []).forEach((fn) => fn()),
  };
}

test('loading cover: shows a themed backdrop with spinner and host label', () => {
  const doc = makeDoc();
  const win = makeWin();

  assert.equal(installWebLoadingCover(doc, win, { theme: 'dark', host: '192.168.8.12' }), 'shown');
  assert.equal(doc.__classes.has('kvm-loading-dark'), true);
  assert.equal(doc.__attrs.get('data-kvm-loading'), 'dark');

  const box = doc.getElementById('__kvm_loading');
  assert.ok(box, 'the cover is mounted');
  assert.match(box.style.cssText, /background:#07090f/);
  assert.match(box.style.cssText, /pointer-events:none/);
  const label = box.children[1];
  assert.equal(label.textContent, '正在打开管理网页 · 192.168.8.12');
  assert.match(doc.getElementById('__kvm_loading_style').textContent, /kvm_loading_spin/);
  assert.equal(win.fire('load'), undefined);
});

test('loading cover: light theme paints the light backdrop', () => {
  const doc = makeDoc();
  const win = makeWin();

  installWebLoadingCover(doc, win, { theme: 'light', host: 'bmc.local' });

  assert.match(doc.getElementById('__kvm_loading').style.cssText, /background:#f4f6fb/);
  assert.equal(doc.__classes.has('kvm-loading-light'), true);
});

test('loading cover: an already loaded document is left alone', () => {
  const doc = makeDoc('complete');
  const win = makeWin();

  assert.equal(installWebLoadingCover(doc, win, { theme: 'dark', host: 'x' }), 'gone');
  assert.equal(doc.getElementById('__kvm_loading'), null);
  assert.equal(doc.__classes.has('kvm-loading-dark'), false);
});

test('loading cover: lifts itself when the document finishes loading', () => {
  const doc = makeDoc();
  const win = makeWin();
  installWebLoadingCover(doc, win, { theme: 'dark', host: 'x' });

  win.fire('load');

  assert.equal(doc.getElementById('__kvm_loading'), null);
  assert.equal(doc.getElementById('__kvm_loading_style'), null);
  assert.equal(doc.__classes.has('kvm-loading-dark'), false);
  assert.equal(doc.__attrs.has('data-kvm-loading'), false);
});

test('loading cover: waits for <html> and mounts the moment it exists', () => {
  MutationObserverStub.instances = [];
  const doc = makeDoc('loading', { withRoot: false });
  const win = makeWin();

  assert.equal(installWebLoadingCover(doc, win, { theme: 'dark', host: 'bmc' }), 'pending');
  assert.equal(doc.getElementById('__kvm_loading'), null, 'nothing to attach to yet');

  // The parser creates <html>; the observer mounts the cover before any paint.
  doc.documentElement = doc.__mkRoot();
  MutationObserverStub.instances[0].callback();

  assert.ok(doc.getElementById('__kvm_loading'), 'cover mounted once <html> exists');
  assert.equal(doc.__classes.has('kvm-loading-dark'), true);
});

test('loading cover: never mounts if the document finished loading first', () => {
  MutationObserverStub.instances = [];
  const doc = makeDoc('loading', { withRoot: false });
  const win = makeWin();

  installWebLoadingCover(doc, win, { theme: 'dark', host: 'bmc' });
  doc.readyState = 'complete';
  doc.documentElement = doc.__mkRoot();
  MutationObserverStub.instances[0].callback();

  assert.equal(doc.getElementById('__kvm_loading'), null);
  assert.equal(doc.__classes.has('kvm-loading-dark'), false);
});
