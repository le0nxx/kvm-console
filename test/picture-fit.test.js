const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { CONSOLE_PICTURE_SCRIPT } = require('../dist/main/session.js');

function style() {
  const props = new Map();
  return {
    props,
    setProperty: (name, value) => props.set(name, String(value)),
    removeProperty: (name) => props.delete(name),
    getPropertyValue: (name) => props.get(name) ?? '',
    set display(value) { props.set('display', String(value)); },
    get display() { return props.get('display') ?? ''; },
    set transform(value) { props.set('transform', String(value)); },
    get transform() { return props.get('transform') ?? ''; },
    set transformOrigin(value) { props.set('transform-origin', String(value)); },
  };
}

/** Element with just enough layout for the fit script: hidden → zero rect. */
function element(tag, { id = '', width = 0, height = 0 } = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    id,
    style: style(),
    children: [],
    parentElement: null,
    width,
    height,
    videoWidth: 0,
    isConnected: true,
    matches(selector) {
      return selector.split(',').some((part) => tag.toUpperCase() === part.trim().toUpperCase());
    },
    contains(other) {
      for (let n = other; n; n = n.parentElement) if (n === node) return true;
      return false;
    },
    appendChild(child) {
      child.parentElement = node;
      node.children.push(child);
      return child;
    },
    getBoundingClientRect() {
      for (let n = node; n; n = n.parentElement) {
        if (n.style.getPropertyValue('display') === 'none') {
          return { width: 0, height: 0, top: 0, left: 0 };
        }
      }
      const scale = Number(/scale\(([\d.]+)\)/.exec(node.style.transform)?.[1] ?? 1);
      return { width: width * scale, height: height * scale, top: 0, left: 0 };
    },
  };
  return node;
}

/** Console page: a KVM canvas in a wrapper, plus vendor chrome next to it. */
function consolePage() {
  const body = element('body');
  const wrapper = element('div');
  const kvm = element('canvas', { width: 1024, height: 768 });
  const toolbar = element('div');
  wrapper.appendChild(kvm);
  body.appendChild(wrapper);
  body.appendChild(toolbar);
  const canvases = [kvm];
  const doc = {
    body,
    head: element('head'),
    documentElement: element('html'),
    querySelectorAll(selector) {
      if (selector === 'canvas' || selector === 'canvas, video') return canvases.slice();
      return [];
    },
    getElementById: (id) => doc.head.children.find((c) => c.id === id) ?? null,
    createElement: (tag) => element(tag),
  };
  const sweeps = [];
  const context = {
    document: doc,
    console,
    innerWidth: 1024,
    innerHeight: 768,
    setInterval: (fn) => { sweeps.push(fn); return 1; },
    clearInterval: () => {},
  };
  context.window = context;
  vm.createContext(context);
  return { context, doc, body, kvm, toolbar, canvases, sweeps };
}

test('picture fit hides vendor chrome and scales the framebuffer', () => {
  const page = consolePage();
  vm.runInContext(CONSOLE_PICTURE_SCRIPT, page.context);

  assert.match(page.kvm.style.transform, /scale\(/);
  assert.equal(page.toolbar.style.getPropertyValue('display'), 'none');
  assert.equal(page.context.__kvmPictureCanvas, page.kvm);
});

test('picture fit keeps the pinned framebuffer when another surface appears', () => {
  const page = consolePage();
  vm.runInContext(CONSOLE_PICTURE_SCRIPT, page.context);
  assert.equal(page.sweeps.length, 1, 'the console is re-fitted on a timer');

  // A vendor overlay (cursor surface, restored toolbar canvas) shows up after
  // the first fit and is larger than the scaled framebuffer.
  const overlay = element('canvas', { width: 1600, height: 1200 });
  page.body.appendChild(overlay);
  page.canvases.push(overlay);
  page.sweeps[0]();

  assert.equal(page.context.__kvmPictureCanvas, page.kvm, 'the framebuffer stays pinned');
  assert.match(page.kvm.style.transform, /scale\(/, 'the picture is still fitted');
  assert.equal(overlay.style.transform, '', 'the overlay is not treated as the picture');
  assert.equal(page.kvm.style.getPropertyValue('display'), '', 'the picture is never hidden');
});

test('picture fit parks form controls instead of hiding them', () => {
  const page = consolePage();
  const keybox = element('input', { id: 'kvm_textbox', width: 0, height: 0 });
  page.body.appendChild(keybox);
  vm.runInContext(CONSOLE_PICTURE_SCRIPT, page.context);

  // display:none would make the vendor's key textbox unfocusable.
  assert.equal(keybox.style.getPropertyValue('display'), '');
  assert.equal(keybox.style.getPropertyValue('position'), 'fixed');
  assert.equal(page.toolbar.style.getPropertyValue('display'), 'none');
});

test('picture fit keeps overlay surfaces aligned with the framebuffer', () => {
  const page = consolePage();
  // AMI renders the mouse-capture surface as a same-size canvas next to #kvm.
  const cursor = element('canvas', { width: 1024, height: 768 });
  cursor.id = 'cursor_canvas';
  page.kvm.parentElement.appendChild(cursor);
  page.canvases.push(cursor);

  vm.runInContext(CONSOLE_PICTURE_SCRIPT, page.context);

  assert.equal(cursor.style.getPropertyValue('display'), '', 'the cursor surface stays visible');
  assert.match(cursor.style.transform, /scale\(/, 'and follows the picture scale');
  assert.equal(page.kvm.style.getPropertyValue('display'), '');
});

test('picture fit paints the page itself with the theme backdrop', () => {
  const page = consolePage();
  page.context.__kvmBackdrop = '#07090f';

  vm.runInContext(CONSOLE_PICTURE_SCRIPT, page.context);

  assert.equal(page.doc.documentElement.style.getPropertyValue('background'), '#07090f');
  assert.equal(page.body.style.getPropertyValue('background'), '#07090f');
});
