/**
 * Scripts injected into vendor BMC pages. They must stay dependency-free and
 * defensive: every vendor renders a different DOM and we never want an
 * exception to break the session.
 */

const HELPERS = `
const __vis = (el) => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const s = getComputedStyle(el);
  return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
};
const __text = (el) => ((el.innerText || el.value || el.getAttribute('aria-label') || el.title || '') + '').trim();
const __sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const __setValue = (el, v) => {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc && desc.set) desc.set.call(el, v); else el.value = v;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const __clickables = 'a,button,[role=button],[onclick],input[type=button],input[type=submit],li';
`;

/** click a cookie/privacy consent button, if the BMC shows one before login */
export function consentScript(): string {
  return `(() => {
    ${HELPERS}
    const RE = /^(继续|同意|接受|我已知晓|我知道了|继续访问|Continue|Accept|Agree|I Agree|Got it)$/i;
    const btns = [...document.querySelectorAll('button,a,[role=button],input[type=button]')]
      .filter(__vis)
      .filter((b) => RE.test(__text(b).trim()));
    if (btns.length) { btns[0].click(); return __text(btns[0]).trim(); }
    return null;
  })()`;
}

/**
 * Re-enable alert()/confirm()/prompt() on firmware pages. Electron dialogs are
 * disabled in these views (a modal from a view child never paints, it merely
 * freezes the page), so AMI/Inspur's Save button — `confirm(msg) && save()` —
 * silently did nothing. The preload exposes a synchronous bridge to a real
 * message box owned by the main process.
 */
export function dialogBridgeScript(): string {
  return `(() => {
    const host = window.__kvmHost;
    if (!host || !host.dialog) return false;
    if (window.__kvmDialogBridge) return true;
    window.__kvmDialogBridge = true;
    const bridge = host.dialog;
    const text = (v) => (v === undefined || v === null ? '' : String(v));
    window.alert = function (message) {
      try { bridge.alert(text(message)); } catch (e) {}
    };
    window.confirm = function (message) {
      try { return bridge.confirm(text(message)) === true; } catch (e) { return false; }
    };
    window.prompt = function (message, value) {
      try {
        const answer = bridge.prompt(text(message), text(value));
        return typeof answer === 'string' ? answer : null;
      } catch (e) { return null; }
    };
    return true;
  })()`;
}

/** returns { hasForm: boolean, hasPassword: boolean, title, url } */
export function probeScript(): string {
  return `(() => {
    ${HELPERS}
    const pw = [...document.querySelectorAll('input[type=password]')].filter(__vis);
    const body = (document.body && document.body.innerText || '').slice(0, 4000);
    return {
      hasPassword: pw.length > 0,
      title: document.title,
      url: location.href,
      locked: /(锁定|已锁定|locked|too many|尝试次数)/i.test(body),
      forceChange: /(修改密码|密码已过期|初始密码|首次登录|change password|password expired|must change)/i.test(body),
      ready: document.readyState
    };
  })()`;
}

/**
 * Is the current document a login page — including one whose form has not been
 * rendered yet? iDRAC builds its login form from Angular, so on a slow BMC the
 * page can sit there without any input for many seconds; treating "no password
 * field" as "already logged in" sends us to the console with no session.
 */
export function loginPageStateScript(): string {
  return `(() => {
    const title = document.title || '';
    const href = location.href || '';
    const hash = location.hash || '';
    const looksLogin = /login|sign[\\s-]?in|登录|登陆/i.test(title) ||
      /start[.]html|[/#]login/i.test(href);
    // A hash route inside the app (iBMC \`#/navigate/home\`, AMI \`#dashboard\`,
    // iDRAC \`#/\`) is positive evidence the SPA is past its login screen.
    const routed = hash.length > 1 && !/^#\\/?login/i.test(hash);
    return { looksLogin, routed, title, url: href };
  })()`;
}

/** Has someone typed into the login form (a user filling it in by hand)? */
export function loginFormTypedScript(): string {
  return `(() => [...document.querySelectorAll('input[type=password]')].some((e) => String(e.value || '').length > 0))()`;
}

/** fill + submit the login form. returns { status } */
export function loginScript(user: string, pass: string): string {
  const U = JSON.stringify(user);
  const P = JSON.stringify(pass);
  return `(async () => {
    ${HELPERS}
    const U = ${U}, P = ${P};
    const pw = [...document.querySelectorAll('input[type=password]')].filter(__vis)[0];
    if (!pw) return { status: 'no-form' };

    const inputs = [...document.querySelectorAll('input')].filter(__vis);
    const idx = inputs.indexOf(pw);
    let userEl = null;
    for (let i = idx - 1; i >= 0; i--) {
      const t = (inputs[i].type || 'text').toLowerCase();
      if (t === 'text' || t === 'email' || t === 'tel' || t === '') { userEl = inputs[i]; break; }
    }
    if (!userEl) {
      userEl = inputs.find((el) => el !== pw && /user|name|account|登录名|用户名/i.test((el.name || '') + (el.id || '')));
    }
    if (userEl) __setValue(userEl, U);
    __setValue(pw, P);
    await __sleep(150);

    const btns = [...document.querySelectorAll('button,input[type=submit],input[type=button],a,[role=button],.el-button')]
      .filter(__vis)
      .filter((b) => /登录|登 录|登陆|sign\\s*in|log\\s*in|logon|submit|确定|ok/i.test(__text(b)));
    let submitted = false;
    if (btns.length) { btns[0].click(); submitted = true; }
    if (!submitted && pw.form) {
      try { pw.form.requestSubmit(); submitted = true; } catch (e) {}
    }
    if (!submitted) {
      pw.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      pw.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      submitted = true;
    }
    return { status: 'submitted', userField: !!userEl, button: btns.length ? __text(btns[0]).slice(0, 30) : 'enter' };
  })()`;
}

/**
 * Find and click the KVM entry. Tries a direct match first, then opens a
 * "remote control" menu and retries. Returns { ok, label }.
 */
export function launchKvmScript(): string {
  return `(async () => {
    ${HELPERS}
    const KVM = /(KVM|虚拟控制台|远程控制台|远程会话|虚拟终端|Virtual\\s*Console|Remote\\s*Console|iKVM|Console\\s*Redirection)/i;
    const MENU = /(远程控制|远程管理|远程运维|控制台|Remote\\s*Control|Remote\\s*Management|Console)/i;
    // Java entries only download kvm.jnlp, so they are never selected; HTML5
    // entries win over anything else when both are listed.
    const JAVA = /\\bjava\\b|jnlp/i;
    const HTML5 = /html\\s*5|\\bh5\\b/i;
    const off = (el) => Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true' ||
      /itemDisable|\\bdisabled\\b/i.test(String(el.className || ''));
    const pick = (re) => {
      const all = [...document.querySelectorAll(__clickables + ',[aria-label],[title]')]
        .filter((el) => __vis(el) && re.test(__text(el)) && __text(el).length < 48 && !JAVA.test(__text(el)) && !off(el));
      all.sort((a, b) => {
        const score = (el) => (HTML5.test(__text(el)) ? 0 : 4)
          + (el.matches('a,button,[role=button],[onclick]') ? 0 : 1)
          + (el.children.length > 3 ? 1 : 0);
        return score(a) - score(b);
      });
      return all[0] || null;
    };

    // AMI MegaRAC dashboards expose a quick-launch KVM button with a fixed id
    // and no readable text; click it directly before text matching.
    const quick = document.getElementById('id_ql_kvm') || document.getElementById('h5kvm');
    if (quick && __vis(quick) && !off(quick)) {
      quick.click();
      await __sleep(600);
      return { ok: true, label: 'KVM', viaMenu: false, url: location.href };
    }

    // IEIT/Inspur (AMI-branded and newer SPA) label the HTML5 console button
    // "Launch H5Viewer"; the menu label above it ("KVM") is not a link, so a
    // text match there only expands a submenu and never starts the console.
    const LAUNCH = /^(launch|start|open)\\s+(h5\\s*viewer|html\\s*5|kvm)\\b/i;
    const launchEntry = () => [...document.querySelectorAll('button,a,[role=button],input[type=button]')]
      .filter((el) => __vis(el) && !off(el))
      .filter((el) => !JAVA.test(__text(el)))
      .find((el) => LAUNCH.test(__text(el).trim()));
    const started = async (el) => {
      const label = __text(el).trim().slice(0, 40);
      el.click();
      await __sleep(600);
      return { ok: true, label, viaMenu: false, url: location.href };
    };
    const launch = launchEntry();
    if (launch) return started(launch);

    // The console page may sit behind a route whose menu entry is collapsed:
    // AMI uses #remote_control/kvm, the newer SPA uses #/service/kvm.
    // Follow the link when the page exposes one, otherwise try those routes.
    const ROUTE = /(?:^|[/#])(remote_control\\/kvm|service\\/kvm)(?:$|[?#/])/i;
    const hrefs = [...document.querySelectorAll('a[href]')]
      .map((a) => String(a.getAttribute('href') || ''))
      .filter((href) => ROUTE.test(href));
    // AMI uses #remote_control/kvm, the newer single-page UI #/service/kvm.
    // Visiting the other one paints that UI's 404 page, so order by which UI
    // this is instead of always trying the same route first.
    const spa = Boolean(document.getElementById('app') ||
      (typeof window !== 'undefined' && window.__VUE__));
    const fallbacks = spa
      ? ['#/service/kvm', '#remote_control/kvm']
      : ['#remote_control/kvm', '#/service/kvm'];
    for (const href of [...new Set([...hrefs, ...fallbacks])]) {
      const next = href.includes('#') ? href.slice(href.indexOf('#')) : href;
      if (location.hash === next) continue;
      try { location.hash = next; } catch (e) { continue; }
      for (let i = 0; i < 6; i++) {
        await __sleep(400);
        const btn = launchEntry();
        if (btn) return { ...(await started(btn)), viaMenu: true };
        // Unmatched route: the SPA is showing its 404 page, stop waiting.
        if (document.querySelector && document.querySelector('.no-page, .page-not-found')) break;
      }
    }

    let el = pick(/^start\\s+(the\\s+)?virtual\\s+console$/i) || pick(KVM);
    let viaMenu = false;
    if (!el) {
      const menu = pick(MENU);
      if (menu) {
        menu.click();
        viaMenu = true;
        await __sleep(800);
        el = pick(KVM);
      }
    }
    if (!el) return { ok: false, reason: 'not-found', title: document.title };

    const label = __text(el).slice(0, 40);
    el.click();
    await __sleep(500);
    return { ok: true, label, viaMenu, url: location.href };
  })()`;
}

/**
 * iBMC/xFusion: enter the HTML5 console and verify it renders. `#/kvm_h5` is
 * the HTML5 route; when the firmware ignores it, the home page's "Start" menu
 * lists HTML5 and Java entries, so click the HTML5 one by id or label. Java
 * entries are never clicked: they only download kvm.jnlp.
 */
export function ibmcHtml5Script(): string {
  return `(async () => {
    ${HELPERS}
    const JAVA = /\\bjava\\b|jnlp/i;
    const HTML5 = /html\\s*5|\\bh5\\b/i;
    const hasCanvas = () => [...document.querySelectorAll('canvas')]
      .some((c) => c.width >= 160 && c.height >= 120) ||
      [...document.querySelectorAll('video')].some((v) => v.videoWidth > 0);
    const waitCanvas = async (ms) => {
      for (let t = 0; t < ms; t += 400) {
        if (hasCanvas()) return true;
        await __sleep(400);
      }
      return hasCanvas();
    };
    const limit = () => /reached the limit|forced to log out|Failed to open the console|达到.{0,4}上限|强制注销/i
      .test((document.body && document.body.innerText) || '');

    if ([...document.querySelectorAll('input[type=password]')].some(__vis)) {
      return { ok: false, reason: 'login' };
    }
    try { sessionStorage.setItem('kvmConnect', '1'); } catch (e) {}
    try { localStorage.setItem('H5ClientModel', 'Private'); } catch (e) {}
    if (/#\\/kvm_h5/i.test(location.hash)) {
      location.hash = '#/navigate/home';
      await __sleep(600);
    }
    location.hash = '#/kvm_h5';
    // Poll the route instead of sleeping a fixed time: the lazy-loaded console
    // chunk can be slow, while a firmware without HTML5 redirects immediately.
    const started = Date.now();
    while (Date.now() - started < 12000) {
      if (hasCanvas()) return { ok: true, via: 'route' };
      if (limit()) return { ok: false, reason: 'busy' };
      if (!/#\\/kvm_h5/i.test(location.hash)) break;
      await __sleep(400);
    }
    // Still on the route: waitForFrame keeps waiting for the canvas.
    if (/#\\/kvm_h5/i.test(location.hash)) return { ok: true, via: 'route' };

    const off = (el) => Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true' ||
      /itemDisable|\\bdisabled\\b/i.test(String(el.className || ''));
    const entry = () => {
      const titled = [...document.querySelectorAll('#h5Only, #h5Share')];
      const candidates = titled.length ? titled : [...document.querySelectorAll(__clickables + ',[title]')];
      return candidates.find((el) => {
        if (el.id === 'javaOnly' || el.id === 'javaShare') return false;
        const text = (el.getAttribute('title') || '') + ' ' + __text(el);
        return HTML5.test(text) && !JAVA.test(text) && !off(el);
      }) || null;
    };

    // The home card renders after the route redirect; poll for its entry.
    let item = null;
    for (let i = 0; i < 8 && !item; i++) {
      item = entry();
      if (!item) await __sleep(500);
    }
    if (!item) return { ok: false, reason: limit() ? 'busy' : 'no-h5' };
    const label = __text(item).slice(0, 40);
    item.click();
    if (await waitCanvas(12000)) return { ok: true, via: 'entry', label };
    return { ok: false, reason: 'no-canvas', label };
  })()`;
}

/** returns { ok, w, h } when a console surface is present */
export function frameProbeScript(): string {
  return `(() => {
    const canvases = [...document.querySelectorAll('canvas')].filter((c) => c.width >= 160 && c.height >= 120);
    if (canvases.length) {
      canvases.sort((a, b) => b.width * b.height - a.width * a.height);
      return { ok: true, kind: 'canvas', w: canvases[0].width, h: canvases[0].height };
    }
    const videos = [...document.querySelectorAll('video')].filter((v) => v.videoWidth > 0);
    if (videos.length) return { ok: true, kind: 'video', w: videos[0].videoWidth, h: videos[0].videoHeight };
    return { ok: false };
  })()`;
}

/** health probe: logged out? timeout dialog? console present? */
export function healthScript(): string {
  return `(() => {
    ${HELPERS}
    const pw = [...document.querySelectorAll('input[type=password]')].filter(__vis);
    const body = (document.body && document.body.innerText || '').slice(0, 6000);
    const timeout = /(会话.{0,6}(超时|过期|失效)|session.{0,12}(timeout|expired|invalid)|请重新登录|重新登录)/i.test(body);
    const canvases = [...document.querySelectorAll('canvas')].filter((c) => c.width >= 160 && c.height >= 120);
    return {
      hasPassword: pw.length > 0,
      timeout,
      hasCanvas: canvases.length > 0,
      title: document.title,
      url: location.href
    };
  })()`;
}

/** dismiss a "session expired" modal by clicking its confirm button */
export function dismissDialogScript(): string {
  return `(() => {
    ${HELPERS}
    const btns = [...document.querySelectorAll('button,a,[role=button],input[type=button]')]
      .filter(__vis)
      .filter((b) => /^(确定|确认|好的|OK|Ok|ok|知道了|重新登录)$/.test(__text(b)));
    if (btns.length) { btns[0].click(); return true; }
    return false;
  })()`;
}

/** click the virtual media entry so the technician can use the vendor dialog */
export function openMediaPanelScript(): string {
  return `(async () => {
    ${HELPERS}
    const RE = /(虚拟介质|虚拟光驱|Virtual\\s*Media|Virtual\\s*CD|镜像挂载)/i;
    const all = [...document.querySelectorAll(__clickables + ',[aria-label],[title]')]
      .filter((el) => __vis(el) && RE.test(__text(el)) && __text(el).length < 48);
    if (!all.length) return { ok: false };
    all[0].click();
    return { ok: true, label: __text(all[0]).slice(0, 40) };
  })()`;
}

/**
 * Put a local file into a vendor <input type="file"> without opening the OS
 * picker. Runs in the page, returns how many inputs were found.
 */
export function fileInputTargetsScript(): string {
  return `(() => {
    const inputs = [...document.querySelectorAll('input[type=file]')];
    return inputs.map((el, i) => ({ i, accept: el.accept || '', name: el.name || '', id: el.id || '' }));
  })()`;
}

/* ---------------- trusted-input login (iframe + framework safe) ---------------- */

const LOGIN_RESOLVER = `
const __area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
const __resolveLogin = () => {
  const pws = [...document.querySelectorAll('input[type=password]')]
    .filter(__vis)
    .sort((a, b) => __area(b) - __area(a));
  const pw = pws[0] || null;
  if (!pw) return { pw: null, user: null, btn: null };
  const inputs = [...document.querySelectorAll('input')].filter(__vis);
  const idx = inputs.indexOf(pw);
  let user = null;
  for (let i = idx - 1; i >= 0; i--) {
    const t = (inputs[i].type || 'text').toLowerCase();
    if (t === 'text' || t === 'email' || t === 'tel' || t === '') { user = inputs[i]; break; }
  }
  if (!user) {
    user = inputs.find((el) => el !== pw && /user|name|account|登录名|用户名/i.test((el.name || '') + (el.id || ''))) || null;
  }
  const btn = [...document.querySelectorAll('button,input[type=submit],input[type=button],a,[role=button],.el-button')]
    .filter(__vis)
    .filter((b) => /登录|登 录|登陆|sign\\s*in|log\\s*in|logon|submit/i.test(__text(b)))[0] || null;
  return { pw, user, btn };
};
`;

export function prepareLoginScript(): string {
  return `(() => {
    ${HELPERS}
    ${LOGIN_RESOLVER}
    const r = __resolveLogin();
    window.__kvmLogin = r;
    return { ok: !!r.pw, hasUser: !!r.user, hasBtn: !!r.btn };
  })()`;
}

export function focusFieldScript(which: 'user' | 'pw'): string {
  return `(async () => {
    ${HELPERS}
    ${LOGIN_RESOLVER}
    const r = __resolveLogin();
    const el = r.${which};
    if (!el) return false;
    try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
    // Login forms keep their inputs readonly until the focus handler flips
    // them (iDRAC) and may pull focus elsewhere right after load, so only
    // report success once the field is really focused and editable.
    for (let i = 0; i < 4; i++) {
      try { el.focus(); } catch (e) {}
      if (el.readOnly) el.removeAttribute('readonly');
      if (document.activeElement === el && !el.readOnly) break;
      await __sleep(60);
    }
    if (document.activeElement !== el) return false;
    try {
      if (el.select) el.select();
      else if (el.setSelectionRange) el.setSelectionRange(0, String(el.value || '').length);
    } catch (e) {}
    return !el.readOnly;
  })()`;
}

/**
 * Trusted typing can land in the other field or be dropped when the form
 * steals focus, so compare what the inputs really hold with what we meant to
 * send before clicking Log In.
 */
export function verifyLoginFieldsScript(user: string, pass: string): string {
  const U = JSON.stringify(user);
  const P = JSON.stringify(pass);
  return `(() => {
    ${HELPERS}
    ${LOGIN_RESOLVER}
    const r = __resolveLogin();
    if (!r.pw) return { user: false, pw: false };
    return {
      user: r.user ? String(r.user.value || '') === ${U} : true,
      pw: String(r.pw.value || '') === ${P}
    };
  })()`;
}

export function filledStateScript(): string {
  return `(() => {
    ${HELPERS}
    ${LOGIN_RESOLVER}
    const r = __resolveLogin();
    return {
      user: r.user ? String(r.user.value || '').length > 0 : true,
      pw: r.pw ? String(r.pw.value || '').length > 0 : false
    };
  })()`;
}

/** fallback when trusted typing did not reach a framework-controlled field */
export function fallbackFillScript(user: string, pass: string): string {
  const U = JSON.stringify(user);
  const P = JSON.stringify(pass);
  return `(() => {
    ${HELPERS}
    ${LOGIN_RESOLVER}
    const r = __resolveLogin();
    if (!r.pw) return { user: false, pw: false };
    if (r.user) __setValue(r.user, ${U});
    __setValue(r.pw, ${P});
    return {
      user: r.user ? String(r.user.value || '').length > 0 : true,
      pw: String(r.pw.value || '').length > 0
    };
  })()`;
}

export function submitLoginScript(): string {
  return `(async () => {
    ${HELPERS}
    ${LOGIN_RESOLVER}
    const r = __resolveLogin();
    if (!r.pw) return 'none';
    if (r.btn && r.btn.disabled) {
      r.pw.dispatchEvent(new Event('input', { bubbles: true }));
      r.pw.dispatchEvent(new Event('change', { bubbles: true }));
      await __sleep(350);
    }
    const again = __resolveLogin();
    if (again.btn) {
      again.btn.click();
      return 'click';
    }
    // Some SPAs (iDRAC) only wire ng-click on the submit button; requestSubmit
    // would silently do nothing. Click the real submit control instead.
    const submitBtn = [...document.querySelectorAll('button[type=submit],input[type=submit]')]
      .filter(__vis)
      .find((b) => !b.disabled);
    if (submitBtn) {
      submitBtn.click();
      return 'click-submit';
    }
    try {
      if (again.pw.form && again.pw.form.requestSubmit) { again.pw.form.requestSubmit(); return 'submit'; }
    } catch (e) {}
    again.pw.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    again.pw.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return 'enter';
  })()`;
}

export function loginErrorTextScript(): string {
  return `(() => {
    const body = (document.body && document.body.innerText || '').slice(0, 4000);
    const m = body.match(/RAC0218[^\\n]{0,90}|RAC0212[^\\n]{0,90}|maximum number of user sessions[^\\n]{0,60}|user already logged in[^\\n]{0,60}|The user name or password is empty|Login failed[^\\n]{0,60}|user name or password[^\\n]{0,40}|account[^\\n]{0,20}(?:locked|disabled)[^\\n]{0,20}|用户名或密码[^\\n]{0,20}|密码错误|账号[^\\n]{0,10}(?:锁定|停用)/i);
    return m ? m[0].trim().slice(0, 120) : '';
  })()`;
}

/** iDRAC/iBMC cap concurrent web sessions; a login can only fail on this. */
export function isSessionLimitError(text: string): boolean {
  return /RAC0218|maximum number of user sessions|user already logged in|会话数已满/i.test(text);
}

/**
 * Firmware keeps the login request pending while it verifies credentials —
 * iDRAC can take half a minute — and shows a spinner meanwhile. Giving up on
 * the fixed timeout there just makes the user click 重连.
 */
export function loginBusyScript(): string {
  return `(() => {
    const body = (document.body && document.body.innerText || '');
    if (/verifying credentials|please wait|正在验证|请稍候|正在登录/i.test(body)) return true;
    return [...document.querySelectorAll('.cui-spinner, .spinner, [class*=spin], [class*=loading]')]
      .some((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 8 && r.height > 8;
      });
  })()`;
}

/** Turn a firmware banner into something a technician can act on. */
export function describeLoginError(text: string): string {
  if (isSessionLimitError(text)) return '设备会话数已满';
  if (/RAC0212|Login failed|user name or password/i.test(text)) return '用户名或密码错误';
  if (/locked|disabled|锁定|停用/i.test(text)) return '账号已被锁定或停用';
  return text.trim().slice(0, 80);
}

/** iBMC/xFusion show a "your account has security risks" notice after login */
export function dismissPostLoginScript(): string {
  return `(() => {
    ${HELPERS}
    // Firmware words these differently across versions; match the intent, and
    // never touch a real password-change form.
    const warn = /default password|initial password|password.{0,30}(default|initial)|change.{0,20}password|security risk|默认密码|初始密码|出厂密码|首次登录|修改密码|安全风险/i;
    // "Change later" only navigates home. "Do not show this again" posts an
    // opt-out with the login password held in page memory; if that request
    // fails the button stays disabled, so it is only the fallback.
    const later = [
      /^change\\s*later$/i,
      /^later$/i,
      /^remind me (later|next time)$/i,
      /稍后/,
      /以后/,
      /下次/,
      /暂不/
    ];
    const never = [
      /^(do not|don.t) show (this )?again$/i,
      /不再提示/,
      /不再显示/,
      /不再提醒/
    ];
    const generic = /^(ok|i understand|got it|continue|close|confirm|确定|确认|知道了|我已知晓|关闭|取消|继续)$/i;
    const unsafe = [/change password/i, /change\\s*now/i, /^设置/, /^保存/, /^提交/, /立即/];
    // The login page keeps its own password input in the same subtree while
    // the notice is up, so only a field the user could type into counts. A
    // dialog only owns the fields inside it — the login form behind the
    // overlay is not part of the notice.
    const dialogOf = (el) => {
      for (let p = el; p && p !== document.body; p = p.parentElement) {
        if (p.matches && p.matches('.el-dialog,.el-message-box,[role=dialog],.modal,.ant-modal')) return p;
      }
      return null;
    };
    const hasPasswordField = (el) => {
      const visible = (root) =>
        [...root.querySelectorAll('input[type=password]')].some(__vis);
      const dialog = dialogOf(el);
      if (dialog) return visible(dialog);
      let p = el;
      for (let d = 0; d < 6 && p; d++, p = p.parentElement) {
        if (p.querySelectorAll && visible(p)) return true;
      }
      return false;
    };
    const warnNearby = (el) => {
      let p = el;
      for (let d = 0; d < 6 && p; d++, p = p.parentElement) {
        if (warn.test((p.innerText || '').slice(0, 800))) return true;
      }
      return false;
    };
    const rank = (text) => {
      if (later.some((re) => re.test(text))) return 0;
      if (never.some((re) => re.test(text))) return 1;
      if (generic.test(text)) return 2;
      return -1;
    };
    const pick = [...document.querySelectorAll('button,a,[role=button],input[type=button],label')]
      .filter((el) => __vis(el))
      .map((el) => ({ el, text: __text(el) }))
      .filter((x) => x.text.length > 0 && x.text.length < 30)
      .filter((x) => !unsafe.some((re) => re.test(x.text)))
      .map((x) => ({ ...x, rank: rank(x.text) }))
      .filter((x) => x.rank >= 0)
      .filter((x) => warnNearby(x.el))
      // A plain "OK" can submit a real password-change panel; the notice's
      // own "later"/"never" buttons cannot change anything, so they pass even
      // when the (hidden) login form is still mounted around them.
      .filter((x) => x.rank < 2 || !hasPasswordField(x.el))
      .sort((a, b) => a.rank - b.rank);
    if (!pick.length) return null;
    pick[0].el.click();
    return pick[0].text;
  })()`;
}

/**
 * Keep a vendor management page's own light/dark presentation in step with the
 * app theme. iDRAC 9 keys its whole stylesheet off `html[data-theme]` plus a
 * `light-theme`/`dark-theme` class, so write those directly instead of driving
 * its header button: one attribute write restyles the page instantly and does
 * not depend on vendor chrome that renders late or only on hover. Pages
 * without the convention are left untouched. Returns 'applied:<mode>',
 * 'ok:<mode>' when the page already matches, or null when the page has no
 * theme support (the caller then retries while a slow SPA is still booting).
 */
export function vendorThemeSyncScript(wantLight: boolean): string {
  return `(() => {
    const de = document.documentElement;
    const known = (v) => v === 'light' || v === 'dark';
    const has = /(^|\\s)(light|dark)-theme(\\s|$)/.test(de.getAttribute('class') || '')
      || known(de.getAttribute('data-theme'));
    if (!has) return null;
    const want = ${wantLight ? "'light'" : "'dark'"};
    const before = de.getAttribute('data-theme');
    // One-shot write: the vendor stylesheet follows these attributes
    // immediately. No watcher stays behind — the SPA rewrites classes during
    // boot and a persistent observer can fight it into an unresponsive page.
    de.setAttribute('data-theme', want);
    de.classList.remove('light-theme', 'dark-theme');
    de.classList.add(want + '-theme');
    return (before === want ? 'ok:' : 'applied:') + want;
  })()`;
}

export function kvmLimitScript(): string {
  return `(() => {
    const t = (document.body && document.body.innerText) || '';
    return /reached the limit|forced to log out|达到.{0,4}上限|强制注销/i.test(t);
  })()`;
}

/** second stage for consoles that need "Virtual Console" -> "Launch" */
export function launchConsoleScript(): string {
  return `(() => {
    ${HELPERS}
    const RE = /^(Start( the)? Virtual Console|Launch Virtual Console|Launch Console|Start Console|Launch|Start|启动虚拟控制台|启动|打开控制台)$/i;
    const btns = [...document.querySelectorAll('button,a,[role=button],input[type=button]')]
      .filter(__vis)
      .filter((b) => RE.test(__text(b).trim()));
    if (!btns.length) return { ok: false };
    const label = __text(btns[0]).trim();
    btns[0].click();
    return { ok: true, label };
  })()`;
}

/** iDRAC refuses logins when all GUI sessions are occupied */
export function sessionLimitScript(): string {
  return `(() => {
    const text = (document.body && document.body.innerText) || '';
    return /maximum number of (user )?sessions|number of sessions[^\\n]{0,20}reached|会话数.{0,6}(上限|达到)/i.test(text);
  })()`;
}

/** click the dashboard's "Start the Virtual Console" style action, not the nav item */
export function startConsoleScript(): string {
  return `(() => {
    ${HELPERS}
    const RE = /^(start|launch|open)\\b[^\\n]{0,40}console|^(启动|打开)[^\\n]{0,12}(控制台|虚拟)/i;
    const els = [...document.querySelectorAll('button,a,[role=button],div,span')]
      .filter((el) => __vis(el))
      .map((el) => ({ el, t: __text(el).trim() }))
      .filter((x) => x.t.length > 0 && x.t.length < 60 && RE.test(x.t) && !/\\bjava\\b|jnlp/i.test(x.t));
    if (!els.length) return { ok: false };
    els[0].el.click();
    return { ok: true, label: els[0].t };
  })()`;
}


/**
 * Watchdog injected into the embedded AMI MegaRAC HTML5 viewer. The firmware
 * reads keyboard/mouse only from a hidden textbox and blocks the picture with
 * permission modals (Slave Permission, Permission Requested, Status) until a
 * human clicks them; this keeps the console usable unattended.
 */
export function viewerInputGuardScript(): string {
  return `(() => {
  const box = document.getElementById('kvm_textbox');
  if (box && !window.__kvmTextboxReady) {
    window.__kvmTextboxReady = true;
    box.style.setProperty('position', 'fixed');
    box.style.setProperty('left', '-4000px');
    box.style.setProperty('top', '0');
    box.style.setProperty('opacity', '0');
    box.style.setProperty('display', 'block');
  }
  // Keystrokes only reach the firmware through that textbox: take focus
  // back after the vendor handles a click, and whenever it drifts away.
  const focusBox = () => {
    if (!box) return;
    if (document.activeElement === box) return;
    const active = document.activeElement;
    const idle = !active || active === document.body || active.tagName === 'CANVAS';
    if (!idle && document.activeElement !== document.body) return;
    try { box.focus(); } catch (e) { /* ignore */ }
  };
  if (!window.__kvmFocusHook) {
    window.__kvmFocusHook = true;
    for (const type of ['pointerdown', 'pointerup', 'click', 'wheel']) {
      document.addEventListener(type, () => setTimeout(focusBox, 0), true);
    }
    window.addEventListener('focus', () => setTimeout(focusBox, 0));
  }
  const shown = (id) => {
    const el = document.getElementById(id);
    if (!el) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  };
  // MegaRAC asks the master session (us) to answer every other session's
  // full-access request with a modal that waits 30 s for a human. Answer
  // "Partial Permission" (video only): the request can never time out,
  // because a timeout would hand the console over to the requesting session
  // and leave this tile unable to type.
  if (shown('master_dialog')) {
    const part = document.getElementById('part_permission');
    if (part) {
      part.click();
      window.__kvmMasterAnswers = (window.__kvmMasterAnswers || 0) + 1;
    }
  }
  // While the master decides on our own request the firmware shows a
  // "Permission Requested" countdown; the outcome arrives as a status, so
  // hide it instead of covering the picture.
  if (shown('slave_dialog')) {
    const slave = document.getElementById('slave_dialog');
    if (slave) slave.style.display = 'none';
  }
  // Informational status modals ("Partial access privilege ...", "Full
  // access privilege received due to timeout") also wait for an Ok click.
  // Dismiss them, except the ones that say the session ended (or the reload
  // guard the firmware shows for a reloaded viewer).
  let statusKey = '';
  let reloaded = false;
  try {
    statusKey = sessionStorage.getItem('status') || '';
    reloaded = sessionStorage.getItem('reloaded') === '1';
  } catch (e) { /* storage can be blocked */ }
  const FINAL = ['conf_error', 'stop_session', 'slave_permission_none',
    'master_blocked_request_denied', 'invalid_session', 'connection_failure'];
  if (shown('status_dialog') && !reloaded && FINAL.indexOf(statusKey) < 0) {
    const ok = document.getElementById('status_ok');
    if (ok) ok.click();
  }
  // #request_full exists from page load and is only *shown* while we really
  // are a slave. Clicking it while hidden queues a request from us to
  // ourselves: the moment we become master, that request pops the "Slave
  // Permission" dialog with our own IP over the picture. Ask again with a
  // growing delay: a request is answered within 30 s (or handed over on
  // timeout), so hammering the master only spams whoever holds it.
  const full = document.getElementById('request_full');
  const waiting = Boolean(window._video && window._video.sock && window._video.sock.is_waiting_permission);
  if (window.master) {
    window.__kvmFullTries = 0;
    window.__kvmFullNext = 0;
  } else if (full && !waiting && shown('request_full')) {
    const now = Date.now();
    const tries = window.__kvmFullTries || 0;
    const due = window.__kvmFullNext || 0;
    if (tries < 4 && now >= due) {
      window.__kvmFullTries = tries + 1;
      window.__kvmFullNext = now + Math.min(60000, 20000 * Math.pow(2, tries));
      window.__kvmFullAt = now;
      window.__kvmFullRequests = (window.__kvmFullRequests || 0) + 1;
      full.click();
    }
  }
  // Absolute mode is what a graphical guest expects; the firmware only sends
  // the current mode once and a slave session never sees it.
  if (window.master && !(window.mousemode >= 1 && window.mousemode <= 3)) {
    const abs = document.getElementById('absolute_mm');
    if (abs) abs.click();
  }
  if (document.hasFocus()) focusBox();
  return { master: Boolean(window.master) };
})()`;
}
