const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { KvmSession } = require('../dist/main/session.js');

const HIDDEN = { x: 0, y: 0, width: 1, height: 1 };

function style() {
  const props = new Map();
  return {
    setProperty: (name, value) => props.set(name, String(value)),
    getPropertyValue: (name) => props.get(name) ?? '',
  };
}

function fakeView() {
  return {
    webContents: { isDestroyed: () => false },
    bounds: null,
    visible: false,
    setBounds(bounds) {
      this.bounds = bounds;
    },
    setVisible(visible) {
      this.visible = visible;
    },
    getVisible() {
      return this.visible;
    },
    getBounds() {
      return this.bounds ?? HIDDEN;
    },
  };
}

/** KvmSession heavy on Electron; these tests only need its view bookkeeping. */
function sessionWithWebPane() {
  const session = Object.create(KvmSession.prototype);
  session.disposed = false;
  session.visible = false;
  session.expected = undefined;
  session.backdrop = '#07090f';
  session.setPicturePaused = () => {};
  session.lastBounds = { x: 0, y: 0, width: 400, height: 300 };
  session.hiddenBounds = { x: 0, y: 0, width: 1024, height: 768 };
  session.view = fakeView();
  session.webView = fakeView();
  session.viewer = undefined;
  session.viewerActive = false;
  session.webOpen = true;
  session.win = {
    contentView: {
      children: [session.view, session.webView],
      addChildView() {},
    },
  };
  return session;
}

test('grid mode hides an open management web page', () => {
  const session = sessionWithWebPane();
  const rect = { x: 10, y: 20, width: 500, height: 320 };

  session.setWebPaneAllowed(false);
  session.setVisible(true, rect);

  assert.equal(session.webView.visible, false, 'the web page stays off screen');
  assert.deepEqual(session.webView.bounds, HIDDEN);
  assert.equal(session.view.visible, true, 'the console surface takes the tile');
  assert.deepEqual(session.view.bounds, rect);
  assert.equal(session.layoutDrifted(), false, 'the hidden web page is not drift');
});

test('focus mode surfaces the open management web page', () => {
  const session = sessionWithWebPane();
  const rect = { x: 10, y: 20, width: 900, height: 600 };

  session.setWebPaneAllowed(true);
  session.setVisible(true, rect);

  assert.equal(session.webView.visible, true);
  assert.deepEqual(session.webView.bounds, rect);
  assert.equal(session.view.visible, false);
  assert.deepEqual(session.view.bounds, HIDDEN);
});

test('closing the web page returns the console even in focus mode', () => {
  const session = sessionWithWebPane();
  const rect = { x: 10, y: 20, width: 900, height: 600 };

  session.setWebPaneAllowed(true);
  session.webOpen = false;
  session.setVisible(true, rect);

  assert.equal(session.webView.visible, false);
  assert.equal(session.view.visible, true);
  assert.deepEqual(session.view.bounds, rect);
});

test('console pages are painted with the theme backdrop', async () => {
  const session = Object.create(KvmSession.prototype);
  session.backdrop = '#07090f';
  let script = '';
  const wc = {
    isDestroyed: () => false,
    executeJavaScript: async (code) => {
      script = code;
      return true;
    },
  };

  await KvmSession.prototype.paintPageBackdrop.call(session, wc);

  const document = {
    documentElement: { style: style() },
    body: { style: style() },
  };
  vm.runInNewContext(script, { document });

  assert.equal(document.documentElement.style.getPropertyValue('background'), '#07090f');
  assert.equal(document.body.style.getPropertyValue('background'), '#07090f');
});

test('vnc readiness resolves as soon as the page reports connected', async () => {
  const session = Object.create(KvmSession.prototype);
  session.run = async (script) =>
    vm.runInNewContext(script, {
      document: { body: { dataset: { state: 'connected' } } },
      Date,
      setTimeout,
    });

  assert.equal(await KvmSession.prototype.waitForVncState.call(session, 1000), 'connected');
});

test('vnc readiness times out instead of hanging', async () => {
  const session = Object.create(KvmSession.prototype);
  session.run = async (script) =>
    vm.runInNewContext(script, {
      document: { body: { dataset: {} } },
      Date,
      setTimeout,
    });

  assert.equal(await KvmSession.prototype.waitForVncState.call(session, 10), 'timeout');
});
