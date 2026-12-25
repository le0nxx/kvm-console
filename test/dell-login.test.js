const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const {
  describeLoginError,
  filledStateScript,
  focusFieldScript,
  isSessionLimitError,
  loginBusyScript,
  loginErrorTextScript,
  loginPageStateScript,
  verifyLoginFieldsScript,
} = require('../dist/main/scripts.js');

/**
 * iDRAC's login form: the inputs stay readonly until a focus handler clears it
 * and the page keeps pulling focus back to the username field.
 */
function page({
  user = '',
  pass = '',
  focusable = { user: true, pw: true },
  body = '',
  spinner = false,
  title = '',
  href = 'https://192.168.8.18/restgui/start.html',
} = {}) {
  const document = { activeElement: null, body: { innerText: body }, title };
  const hash = /#[^\s]*/.exec(href)?.[0] ?? '';
  const location = { href, hash };
  const make = (type, name, value, canFocus) => {
    const el = {
      type,
      name,
      value,
      readOnly: true,
      innerText: '',
      getBoundingClientRect: () => ({ width: 200, height: 24 }),
      getAttribute: () => null,
      removeAttribute: (attr) => {
        if (String(attr).toLowerCase() === 'readonly') el.readOnly = false;
      },
      select: () => {},
      setSelectionRange: () => {},
      focus: () => {
        if (!canFocus) return;
        document.activeElement = el;
        el.readOnly = false;
      },
    };
    return el;
  };
  const elements = [make('text', 'username', user, focusable.user), make('password', 'password', pass, focusable.pw)];
  const spinnerEl = { getBoundingClientRect: () => (spinner ? { width: 60, height: 60 } : { width: 0, height: 0 }) };
  document.querySelectorAll = (selector) => {
    if (selector === 'input[type=password]') return elements.filter((e) => e.type === 'password');
    if (selector === 'input') return elements;
    if (String(selector).includes('spin')) return [spinnerEl];
    return [];
  };
  const env = {
    document,
    location,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    setTimeout: (fn) => setImmediate(fn),
    setImmediate,
    Date,
    Math,
    String,
    console,
  };
  return { env, elements, document };
}

const run = (p, script) => vm.runInNewContext(script, p.env);
// scripts evaluate in another realm, so compare plain copies
const plain = (value) => ({ ...value });

test('exact value check catches text typed into the wrong field', async () => {
  const wrong = page({ user: ' root', pass: 'calvin' });
  assert.deepEqual(plain(await run(wrong, verifyLoginFieldsScript('root', 'calvin'))), { user: false, pw: true });

  const shifted = page({ user: 'rootcalvin', pass: '' });
  assert.deepEqual(plain(await run(shifted, verifyLoginFieldsScript('root', 'calvin'))), { user: false, pw: false });

  const right = page({ user: 'root', pass: 'calvin' });
  assert.deepEqual(plain(await run(right, verifyLoginFieldsScript('root', 'calvin'))), { user: true, pw: true });
});

test('length-only check still accepts whatever is in the fields', async () => {
  const shifted = page({ user: 'rootcalvin', pass: '' });
  assert.deepEqual(plain(await run(shifted, filledStateScript())), { user: true, pw: false });
});

test('focusing unlocks a readonly field and reports failure when focus is stolen', async () => {
  const ok = page({});
  assert.equal(await run(ok, focusFieldScript('pw')), true);
  assert.equal(ok.elements[1].readOnly, false);
  assert.equal(ok.document.activeElement, ok.elements[1]);

  const stolen = page({ focusable: { user: true, pw: false } });
  assert.equal(await run(stolen, focusFieldScript('pw')), false);
});

test('login banner text is read and explained', async () => {
  const limited = page({ body: 'RAC0218: The maximum number of user sessions is reached. Make sure' });
  const limitText = await run(limited, loginErrorTextScript());
  assert.match(limitText, /RAC0218/);
  assert.equal(isSessionLimitError(limitText), true);
  assert.equal(describeLoginError(limitText), '设备会话数已满');

  const bad = page({ body: 'RAC0212: Login failed. Verify that username and password is correct.' });
  const badText = await run(bad, loginErrorTextScript());
  assert.match(badText, /RAC0212/);
  assert.equal(isSessionLimitError(badText), false);
  assert.equal(describeLoginError(badText), '用户名或密码错误');

  const success = page({ body: 'Integrated Dell Remote Access Controller Username: Password:' });
  assert.equal(await run(success, loginErrorTextScript()), '');
});

test('a pending login is recognised as busy only while it really shows a spinner', async () => {
  const verifying = page({ body: 'Welcome, root! Please wait verifying credentials ...' });
  assert.equal(await run(verifying, loginBusyScript()), true);

  const spinning = page({ spinner: true });
  assert.equal(await run(spinning, loginBusyScript()), true);

  const hidden = page({ spinner: false });
  assert.equal(await run(hidden, loginBusyScript()), false);
});

test('a login page without its form is still recognised as a login page', async () => {
  // iDRAC sets <title> only after Angular boots, so the URL has to carry it.
  const bare = page({ title: '', href: 'https://192.168.8.18/restgui/start.html' });
  assert.equal((await run(bare, loginPageStateScript())).looksLogin, true);

  const titled = page({ title: 'idrac-FWHJ0Z3 - iDRAC9 - Login to iDRAC', href: 'https://192.168.8.18/' });
  assert.equal((await run(titled, loginPageStateScript())).looksLogin, true);

  const dashboard = page({
    title: 'idrac-FWHJ0Z3 - iDRAC9',
    href: 'https://192.168.8.18/restgui/index.html?27f00dcef7fe8e7cd2#/',
    body: 'System Overview Power Thermal',
  });
  const state = await run(dashboard, loginPageStateScript());
  assert.equal(state.looksLogin, false);
  assert.equal(state.routed, true);
});

test('an SPA that has not routed yet is neither a login page nor inside the app', async () => {
  // iBMC/xFusion: `https://192.168.8.12/` with an empty body right after load;
  // the form only appears once it routes to `#/login` (~250 ms later).
  const boot = page({ title: 'iBMC 192.168.8.12', href: 'https://192.168.8.12/', body: '' });
  const bootState = await run(boot, loginPageStateScript());
  assert.equal(bootState.looksLogin, false);
  assert.equal(bootState.routed, false);

  const login = page({ title: 'iBMC 192.168.8.12', href: 'https://192.168.8.12/#/login' });
  const loginState = await run(login, loginPageStateScript());
  assert.equal(loginState.looksLogin, true);
  assert.equal(loginState.routed, false);

  const consoleRoute = page({ title: 'iBMC 192.168.8.12', href: 'https://192.168.8.12/#/kvm_h5' });
  const consoleState = await run(consoleRoute, loginPageStateScript());
  assert.equal(consoleState.looksLogin, false);
  assert.equal(consoleState.routed, true);

  // AMI/Inspur uses `#login` and `#dashboard` instead of `#/...`.
  assert.equal((await run(page({ href: 'https://192.168.8.9/#login' }), loginPageStateScript())).looksLogin, true);
  assert.equal((await run(page({ href: 'https://192.168.8.9/#dashboard' }), loginPageStateScript())).routed, true);
});
