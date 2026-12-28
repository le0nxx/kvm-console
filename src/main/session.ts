import { app, BaseWindow, WebContentsView, session as electronSession, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {
  Device,
  DownloadEvent,
  HealthState,
  Rect,
  SessionSnapshot,
  SessionState,
} from './types';
import { VENDORS } from './store';
import { fitScale } from './layout';
import { clearDellSessions, closeDellSessions, listDellSessions } from './dell-session';
import { licenseBlocksConsole } from './dell-license';
import { ensureDellVnc } from './dell-vnc';
import {
  RedfishClient,
  type RedfishCollection,
  healthFromSystem,
  serverModel,
} from './redfish';
import type { VncBridge } from './vnc';
import {
  consentScript,
  describeLoginError,
  dialogBridgeScript,
  dismissDialogScript,
  dismissPostLoginScript,
  fallbackFillScript,
  filledStateScript,
  focusFieldScript,
  frameProbeScript,
  healthScript,
  ibmcHtml5Script,
  isSessionLimitError,
  kvmLimitScript,
  launchConsoleScript,
  launchKvmScript,
  loginBusyScript,
  loginErrorTextScript,
  loginFormTypedScript,
  loginPageStateScript,
  openMediaPanelScript,
  prepareLoginScript,
  probeScript,
  sessionLimitScript,
  startConsoleScript,
  submitLoginScript,
  vendorThemeSyncScript,
  verifyLoginFieldsScript,
  viewerInputGuardScript,
} from './scripts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Colour painted in the square corner slivers outside the rounded console
 * frame. It mirrors the shell's grid background so a rectangular native view
 * reads as a rounded card. Updated from the renderer's effective theme.
 */
let frameBackdrop = '#07090f';
export function setFrameBackdrop(color: string): void {
  frameBackdrop = color;
}

/** Map a page's webContents back to its session (for popup-embed IPC). */
const sessionsByWebContents = new Map<number, KvmSession>();
/** One management-page warm-up per BMC host per run keeps session usage sane. */
const prewarmedWebHosts = new Set<string>();
export function sessionForWebContents(id: number): KvmSession | undefined {
  return sessionsByWebContents.get(id);
}

/** Console privileges and tab storage a vendor viewer expects from its popup. */
export interface ViewerSeed {
  priv: number;
  kvm: number;
  vmedia: number;
  storage: Record<string, string>;
  /** OEM switches the viewer reads from `window.opener.CONSTANTS`. */
  flags: Record<string, unknown>;
}

/**
 * Page script that leaves only the console picture visible and scales it into
 * the pane. Returns the applied geometry, or null when the page has no
 * framebuffer yet (login page, dashboard, console still booting).
 */
export const CONSOLE_PICTURE_SCRIPT = `(() => {
  if (!window.__kvmPictureHidden) window.__kvmPictureHidden = new Set();
  const hidden = window.__kvmPictureHidden;
  // Automation (virtual media) needs the vendor controls back for a moment.
  if (!window.__kvmPictureRestore) {
    window.__kvmPictureRestore = () => {
      try {
        for (const el of hidden) el.style.removeProperty('display');
        hidden.clear();
      } catch (e) { /* ignore */ }
    };
  }
  const apply = () => {
  // Read per pass: the timer closure outlives the evaluation that created it,
  // so a captured colour would keep repainting the old theme.
  const bg = window.__kvmBackdrop || '#fff';
  const area = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 32 && r.height > 32 ? r.width * r.height : 0;
  };
  // The framebuffer is pinned once found. Re-picking it by area on every sweep
  // hands the slot to whatever the vendor re-exposed in the meantime (cursor
  // canvases, restored toolbars) and the real picture gets hidden for good.
  let c = window.__kvmPictureCanvas;
  if (!c || !c.isConnected) {
    const canvases = Array.from(document.querySelectorAll('canvas')).filter((el) => area(el) > 0);
    const videos = Array.from(document.querySelectorAll('video')).filter((el) => area(el) > 0 && el.videoWidth > 0);
    const candidates = canvases.concat(videos);
    if (!candidates.length) return null;
    candidates.sort((a, b) => area(b) - area(a));
    c = candidates[0];
    window.__kvmPictureCanvas = c;
  }
  c.style.transform = '';
  c.style.transformOrigin = '';
  const head = document.head || document.documentElement;
  document.documentElement.style.setProperty('background', bg, 'important');
  if (document.body) document.body.style.setProperty('background', bg, 'important');
  let sheet = document.getElementById('__kvm_picture_fit');
  if (!sheet) {
    sheet = document.createElement('style');
    sheet.id = '__kvm_picture_fit';
    head.appendChild(sheet);
  }
  sheet.textContent =
    'html,body{overflow:hidden !important;background:' + bg + ' !important;height:100% !important;}' +
    '::-webkit-scrollbar{display:none !important;width:0 !important;height:0 !important;}';
  // Keep only the framebuffer: hide every sibling on the path up to <body> and
  // neutralise the containers the vendor sized for its own chrome.
  let node = c;
  for (let depth = 0; depth < 14 && node && node !== document.body; depth++) {
    const parent = node.parentElement;
    if (!parent) break;
    for (const sibling of Array.from(parent.children)) {
      if (sibling === node || sibling.contains(c)) continue;
      // Vendor viewers focus a hidden input to capture keystrokes; hiding it
      // with display:none would silently kill keyboard input, so park it.
      if (sibling.matches && sibling.matches('input, textarea, select')) {
        sibling.style.setProperty('position', 'fixed', 'important');
        sibling.style.setProperty('left', '-4000px', 'important');
        sibling.style.setProperty('top', '0', 'important');
        sibling.style.setProperty('opacity', '0', 'important');
        continue;
      }
      // Overlay surfaces (AMI's cursor canvas, input layers) carry the mouse
      // handlers and sit above the framebuffer; they are aligned below.
      if (sibling.matches && sibling.matches('canvas, video')) continue;
      sibling.style.setProperty('display', 'none', 'important');
      hidden.add(sibling);
    }
    // A sweep may have picked a wrong surface earlier in the session; make sure
    // the pinned framebuffer's own containers are shown again.
    parent.style.removeProperty('display');
    parent.style.setProperty('overflow', 'visible', 'important');
    parent.style.setProperty('padding', '0', 'important');
    parent.style.setProperty('margin', '0', 'important');
    parent.style.setProperty('border', '0', 'important');
    parent.style.setProperty('background', bg, 'important');
    parent.style.setProperty('box-shadow', 'none', 'important');
    node = parent;
  }
  // Vendor leftovers that live in their own overlay rather than in a sibling
  // of the canvas: iBMC's smoothing/quality slider is one of these.
  for (const el of document.querySelectorAll('input[type=range]')) {
    if (c.contains(el)) continue;
    let box = el;
    for (let depth = 0; depth < 3 && box && box.parentElement && box.parentElement !== document.body; depth++) {
      box = box.parentElement;
    }
    const victim = box && box !== document.body && !box.contains(c) ? box : el;
    victim.style.setProperty('display', 'none', 'important');
  }
  const r = c.getBoundingClientRect();
  const nw = Math.max(1, Math.round(r.width));
  const nh = Math.max(1, Math.round(r.height));
  const availW = Math.max(1, window.innerWidth);
  const availH = Math.max(1, window.innerHeight);
  const k = Math.min(availW / nw, availH / nh);
  const w = Math.max(1, Math.floor(nw * k));
  const h = Math.max(1, Math.floor(nh * k));
  // Top edge anchors to the pane, leftover width stays as white margins.
  const dx = Math.round((availW - w) / 2 - r.left);
  const dy = Math.round(-r.top);
  const place = (el, gapX, gapY) => {
    const next = 'translate(' + (dx + gapX) + 'px,' + (dy + gapY) + 'px) scale(' + k + ')';
    if (el.style.transform === next && el.style.transformOrigin === 'top left') return;
    el.style.transformOrigin = 'top left';
    el.style.transform = next;
  };
  // Same-size surfaces stacked over the framebuffer have to follow it exactly,
  // or the vendor maps mouse offsets against a surface the user cannot see.
  // Natural sizes and layout offsets are used: the CSS transform is ours, so
  // measuring it back would feed the previous shift into the next sweep.
  const near = (a, b) => Math.abs(a - b) <= Math.max(4, b * 0.1);
  const naturalW = c.videoWidth || c.width || Math.round(r.width);
  const naturalH = c.videoHeight || c.height || Math.round(r.height);
  place(c, 0, 0);
  for (const el of document.querySelectorAll('canvas, video')) {
    if (el === c) continue;
    const w = el.videoWidth || el.width || 0;
    const h = el.videoHeight || el.height || 0;
    if (!w || !h || !near(w, naturalW) || !near(h, naturalH)) continue;
    const sameParent = el.offsetParent && el.offsetParent === c.offsetParent;
    el.style.setProperty('pointer-events', 'auto');
    el.style.setProperty('z-index', '2');
    place(el, sameParent ? el.offsetLeft - c.offsetLeft : 0, sameParent ? el.offsetTop - c.offsetTop : 0);
  }
  return { nw, nh, w, h, k, availW, availH };
  };
  const result = apply();
  // Vendor UIs build their toolbars lazily (iBMC renders a smoothing slider
  // after the video starts), so keep sweeping the DOM while the console lives.
  if (result && !window.__kvmPictureTimer) {
    window.__kvmPictureTimer = setInterval(() => {
      if (window.__kvmPicturePause) return;
      try {
        apply();
      } catch (e) {
        /* page replaced the canvas; the next layout push re-runs the fit */
      }
    }, 1500);
  }
  return result;
})()`;

/**
 * Embedded vendor console (AMI viewer.html, IEIT h5Viewer): hide the chrome and
 * report the framebuffer size. The picture is scaled with page zoom, never a
 * CSS transform — these viewers derive the pointer position from
 * getBoundingClientRect(), so a CSS scale makes the cursor drift away from the
 * mouse, while page zoom keeps CSS pixels and pointer coordinates aligned.
 */
const VIEWER_PICTURE_MEASURE = `(() => {
  const area = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 32 && r.height > 32 ? r.width * r.height : 0;
  };
  let c = window.__kvmViewerCanvas;
  if (!c || !c.isConnected) {
    const found = [...document.querySelectorAll('canvas')].filter((el) => area(el) > 0);
    if (!found.length) return null;
    found.sort((a, b) => area(b) - area(a));
    c = found[0];
    window.__kvmViewerCanvas = c;
    window.__kvmViewerSig = '';
  }
  // The sweep writes a lot of styles; redo it only when the layout actually
  // changed, otherwise the repaint lands in the middle of mouse movement.
  const sig = [window.innerWidth, window.innerHeight, c.width, c.height,
    document.querySelectorAll('canvas').length].join('x');
  if (window.__kvmViewerSig === sig) {
    document.documentElement.style.setProperty('overflow', 'hidden', 'important');
    return window.__kvmViewerSize || null;
  }
  window.__kvmViewerSig = sig;
  const bg = window.__kvmBackdrop || '#fff';
  const head = document.head || document.documentElement;
  document.documentElement.style.setProperty('background', bg, 'important');
  if (document.body) document.body.style.setProperty('background', bg, 'important');
  let sheet = document.getElementById('__kvm_viewer_fit');
  if (!sheet) {
    sheet = document.createElement('style');
    sheet.id = '__kvm_viewer_fit';
    head.appendChild(sheet);
  }
  sheet.textContent =
    'html,body{overflow:hidden !important;margin:0 !important;padding:0 !important;' +
    'height:100% !important;background:' + bg + ' !important;}' +
    '::-webkit-scrollbar{display:none !important;width:0 !important;height:0 !important;}';
  let node = c;
  for (let depth = 0; depth < 14 && node && node !== document.body; depth++) {
    const parent = node.parentElement;
    if (!parent) break;
    for (const sibling of [...parent.children]) {
      if (sibling === node || sibling.contains(c)) continue;
      if (sibling.matches && sibling.matches('input, textarea, select')) {
        sibling.style.setProperty('position', 'fixed', 'important');
        sibling.style.setProperty('left', '-4000px', 'important');
        sibling.style.setProperty('top', '0', 'important');
        sibling.style.setProperty('opacity', '0', 'important');
        continue;
      }
      if (sibling.matches && sibling.matches('canvas, video')) continue;
      sibling.style.setProperty('display', 'none', 'important');
    }
    parent.style.removeProperty('display');
    parent.style.setProperty('overflow', 'visible', 'important');
    parent.style.setProperty('padding', '0', 'important');
    parent.style.setProperty('margin', '0', 'important');
    parent.style.setProperty('border', '0', 'important');
    parent.style.setProperty('background', bg, 'important');
    parent.style.setProperty('box-shadow', 'none', 'important');
    node = parent;
  }
  const r = c.getBoundingClientRect();
  const size = {
    nw: Math.max(1, Math.round(c.width || r.width)),
    nh: Math.max(1, Math.round(c.height || r.height)),
    cw: Math.round(r.width),
    ch: Math.round(r.height)
  };
  window.__kvmViewerSize = size;
  return size;
})()`;

/**
 * Centring translate after the zoom. The shift is tracked separately because
 * the vendor also positions/centres its canvas: the rect already contains our
 * own translate, so it has to be subtracted before the next correction or the
 * picture would drift further away on every sweep.
 */
const VIEWER_PICTURE_CENTER = `(() => {
  const apply = () => {
    const c = window.__kvmViewerCanvas;
    if (!c || !c.isConnected) return null;
    // The picture can be a pixel taller than the pane; keep that from
    // summoning scrollbars over the console.
    document.documentElement.style.setProperty('overflow', 'hidden', 'important');
    if (document.body) document.body.style.setProperty('overflow', 'hidden', 'important');
    const near = (a, b) => Math.abs(a - b) <= Math.max(4, b * 0.1);
    const shift = window.__kvmViewerShift || { x: 0, y: 0 };
    const r = c.getBoundingClientRect();
    // The vendor centres its own canvas too, so subtract the shift we already
    // applied instead of feeding it back into the next correction.
    const baseLeft = r.left - shift.x;
    const baseTop = r.top - shift.y;
    const x = Math.round((window.innerWidth - r.width) / 2 - baseLeft);
    const y = Math.round((window.innerHeight - r.height) / 2 - baseTop);
    const place = (el, tx, ty) => {
      const next = tx || ty ? 'translate(' + tx + 'px,' + ty + 'px)' : '';
      if (el.style.transform !== next) {
        el.style.transformOrigin = 'top left';
        el.style.transform = next;
      }
    };
    place(c, x, y);
    window.__kvmViewerShift = { x, y };
    const nw = c.videoWidth || c.width;
    const nh = c.videoHeight || c.height;
    for (const el of document.querySelectorAll('canvas, video')) {
      if (el === c) continue;
      const w = el.videoWidth || el.width;
      const h = el.videoHeight || el.height;
      if (!w || !h || !near(w, nw) || !near(h, nh)) continue;
      el.style.setProperty('pointer-events', 'auto');
      el.style.setProperty('z-index', '2');
      // AMI's cursor_canvas carries the mouse handlers but sits after the
      // framebuffer in normal flow; shift it onto the picture, or every click
      // lands on the framebuffer and nothing is forwarded.
      const sameParent = el.offsetParent && el.offsetParent === c.offsetParent;
      // Cancel the element's own layout offset so it lands exactly on the
      // picture: rect = layout + translate, and we want both rects equal.
      place(el, sameParent ? x - (el.offsetLeft - c.offsetLeft) : x,
               sameParent ? y - (el.offsetTop - c.offsetTop) : y);
    }
    return { dx: x, dy: y, w: Math.round(r.width), h: Math.round(r.height) };
  };
  const result = apply();
  // The viewer re-lays its canvas out after a zoom or a size change; keep the
  // window aligned instead of only fixing it once.
  if (!window.__kvmViewerTimer) {
    window.__kvmViewerTimer = setInterval(() => {
      if (window.__kvmPicturePause) return;
      try { apply(); } catch (e) { /* page replaced the canvas */ }
    }, 1200);
  }
  return result;
})()`;

/** Resolves true when a TCP port accepts a connection within `timeoutMs`. */
function tcpOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (open: boolean) => {
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.on('connect', () => done(true));
    sock.on('error', () => done(false));
  });
}

/** Shapes returned by the injected page probes; the data comes from vendor pages. */
interface LoginProbe {
  hasPassword?: boolean;
  title?: string;
  url?: string;
  locked?: boolean;
  forceChange?: boolean;
  ready?: string;
}

interface LoginPageState {
  looksLogin: boolean;
  routed?: boolean;
  title: string;
  url: string;
}

interface FrameProbe {
  ok?: boolean;
  kind?: string;
  w?: number;
  h?: number;
}

/** Result of ibmcHtml5Script: how the HTML5 console was reached, or why it was not. */
interface Html5Probe {
  ok?: boolean;
  via?: 'route' | 'entry';
  reason?: 'login' | 'busy' | 'no-h5' | 'no-canvas';
  label?: string;
}

interface HealthProbe {
  timeout?: boolean;
  hasPassword?: boolean;
}

interface MediaPanelResult {
  ok?: boolean;
  label?: string;
}

interface VncDomInfo {
  text?: string;
  inputs?: string[];
  switches?: Array<{ id?: string; cls?: string }>;
}

interface PrepareLoginResult {
  ok?: boolean;
  hasUser?: boolean;
}

interface FillStateResult {
  pw?: boolean;
  user?: boolean;
}

interface ClickResult {
  ok?: boolean;
}

interface IbmcInfo {
  Attributes?: Record<string, unknown>;
}

/**
 * Wait for a loading page to settle. Electron's own WebContents.executeJavaScript
 * does this by attaching a `did-stop-loading` listener on every call, which piles
 * up when a page keeps navigating (MaxListenersExceededWarning). One shared
 * waiter per page avoids that.
 */
const pageReady = new WeakMap<Electron.WebContents, Promise<void>>();

function whenPageReady(wc: Electron.WebContents): Promise<void> {
  if (wc.isDestroyed() || !wc.isLoading()) return Promise.resolve();
  let wait = pageReady.get(wc);
  if (!wait) {
    wait = new Promise<void>((resolve) => {
      wc.once('did-stop-loading', () => {
        pageReady.delete(wc);
        resolve();
      });
    });
    pageReady.set(wc, wait);
  }
  return wait;
}

/**
 * Run a script in the page's main frame. Unlike WebContents.executeJavaScript
 * this never waits for the page to load, so callers pair it with whenPageReady
 * and their own timeout instead of registering listeners per call.
 */
function execInPage<T>(wc: Electron.WebContents, script: string): Promise<T> {
  if (wc.isDestroyed()) return Promise.reject(new Error('page is gone'));
  const frame = wc.mainFrame;
  if (!frame) return Promise.reject(new Error('no main frame'));
  return frame.executeJavaScript(script, true) as Promise<T>;
}

export interface SessionHooks {
  onUpdate: (session: KvmSession) => void;
  onMeta?: (id: string, patch: { vnc?: Device['vnc']; model?: string; serial?: string }) => void;
  onOffline?: (device: Device) => void;
  onDownload?: (id: string, event: DownloadEvent) => void;
  onShortcutInput?: (input: { control: boolean; shift: boolean; alt: boolean; meta: boolean; key: string; code?: string }) => void;
  /** The console moved to a new WebContents (the AMI viewer); wire it up again. */
  onConsoleContents?: (wc: Electron.WebContents) => void;
  /**
   * Ask the owner to rebuild this tile. Recovery has to look exactly like the
   * user closing the tile and opening it again, which means a new session, not
   * a retry on the current one.
   */
  onReconnect?: (id: string) => void;
  /** The console cannot run (e.g. missing iDRAC license): bring up the BMC web UI. */
  onShowWeb?: (id: string) => void;
}

/**
 * Session trace logging. These hooks fire per console message and per frame
 * load; writing synchronously on every call cost real latency, so they are
 * opt-in via KVM_DEBUG=1.
 */
/**
 * Failures that a fresh attempt (exactly what 重连 does) would clear: the BMC
 * was still booting, the network had just come up, the login page arrived
 * without its form. Credential problems are deliberately not in this list —
 * retrying those would just risk locking the account.
 */
const TRANSIENT_START_FAILURE =
  /无法读取登录页|未找到登录表单|自动填充未生效|登录页加载超时|内嵌控制台不可用|控制台连接失败|页面加载超时|打开失败|ERR_/;

/** How often the current (pre-login) attempt already retried on its own. */
const startFailures = new Map<string, number>();

const DEBUG_TRACE = process.env.KVM_DEBUG === '1';
const DEBUG_CONSOLE = process.env.KVM_DEBUG_CONSOLE === '1';

function debugSession(entry: Record<string, unknown>): void {
  if (!DEBUG_TRACE) return;
  try {
    fs.appendFileSync(
      path.join(app.getPath('userData'), 'debug.log'),
      `${new Date().toISOString()} ${JSON.stringify(entry)}\n`,
    );
  } catch {
    /* ignore */
  }
}

function wcFocus(wc: Electron.WebContents): void {
  try { wc.focus(); } catch { /* ignore */ }
}

/** Perceived brightness of a #rrggbb colour: 0 (black) … 255 (white). */
function hexLuma(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 0;
  const n = parseInt(m[1], 16);
  return 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
}

export class KvmSession {
  readonly id: string;
  readonly device: Device;
  readonly view: WebContentsView;
  webView: WebContentsView | null = null;
  webOpen = false;
  /** Web page is focus-only: grid tiles always show the console surface. */
  private webPaneAllowed = true;
  state: SessionState = 'idle';
  detail = '';
  canvas?: { w: number; h: number };

  private win: BaseWindow;
  private fitTimer?: NodeJS.Timeout;
  /** A console whose framebuffer is not rendered yet is retried a few times. */
  private fitRetry?: NodeJS.Timeout;
  private fitMisses = 0;
  private picturePaused = false;
  private expected?: { visible: boolean; rect: Rect };
  private backdrop = frameBackdrop;
  /** Bumped on every theme sync so a stale retry loop cannot click twice. */
  private themeSyncGen = 0;
  private healthPollTimer?: NodeJS.Timeout;
  private viewerInputTimer?: NodeJS.Timeout;
  private viewerFitTimer?: NodeJS.Timeout;
  private viewerFitBusy = false;
  private healthClient?: RedfishClient;
  private healthSystemPath?: string | null;
  private healthState: HealthState = 'unknown';
  private healthNote = '';
  private lastFitW = 0;
  private lastFitH = 0;
  private lastRect?: Rect;
  private loginUser = '';
  private loginPass = '';
  private limitRetried = false;
  private loginRetried = false;
  /** When the current start first saw a non-login page without an app route. */
  private loginLeftAt = 0;
  /** iDRAC web sessions: baseline before logging in (null = unreadable), then ours. */
  private dellSessionsBefore: string[] | null = null;
  private dellOwnSessions: string[] = [];
  private jnlpRecovered = false;
  private consoleWin?: BrowserWindow;
  private viewer?: WebContentsView;
  private viewerActive = false;
  private viewerReady = false;
  /** Privileges + sessionStorage the firmware's viewer inherits from a popup opener. */
  private viewerSeed?: ViewerSeed;
  /** AMI MegaRAC UI (Inspur ISBMC and white labels): single-tab web session policy. */
  private amiUi = false;
  /** Whether the pane is currently on screen (grid/focus layout). */
  private visible = false;
  private crashCount = 0;
  private vncActive = false;
  private dellPopup: string | null = null;
  private dellWatch?: NodeJS.Timeout;
  private dellWatchSeen = '';
  private consoleRetries = 0;
  private consoleRetryAt = 0;
  /** Detail text of the embedded AMI viewer once its picture is up. */
  private viewerReadyDetail = '';
  private webDownloadHooked = false;
  /** loadWebHome runs one boot/login flow at a time (prewarm vs. user click). */
  private webHomeBusy = false;
  private downloadHandler?: (
    event: Electron.Event,
    item: Electron.DownloadItem,
    source: Electron.WebContents,
  ) => void;
  private manualTimer?: NodeJS.Timeout;
  private identityLearned = false;
  private lastBounds?: Rect;
  private hiddenBounds?: Rect;
  private password: string;
  private running = false;
  private startedAt = 0;
  private disposed = false;
  private healthTimer?: NodeJS.Timeout;
  private hooks: SessionHooks;

  constructor(
    win: BaseWindow,
    device: Device,
    password: string,
    hooks: SessionHooks,
    private vnc?: VncBridge,
  ) {
    this.id = device.id;
    this.device = device;
    this.win = win;
    this.password = password;
    this.hooks = hooks;
    this.view = new WebContentsView({
      webPreferences: {
        partition: 'persist:kvm',
        preload: path.join(__dirname, '../preload/session.js'),
        nodeIntegrationInSubFrames: true,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        spellcheck: false,
        // BMC pages raise blocking alert()s (e.g. AMI's "default password"
        // nag) right after login; a modal from a view-child webContents never
        // paints, it only freezes the page and every script we run in it.
        disableDialogs: true,
      },
    });
    try {
      this.view.setBackgroundColor('#05070b');
      try { this.view.setBorderRadius(12); } catch { /* older Electron */ }
    } catch {
      /* older electron */
    }
    win.contentView.addChildView(this.view);
    sessionsByWebContents.set(this.view.webContents.id, this);
    this.setVisible(false);
    this.wireTransientHandlers();
  }

  /** The contents the user sees: the AMI viewer when the console is embedded there. */
  get webContents() {
    if (this.viewerActive && this.viewer && !this.viewer.webContents.isDestroyed()) {
      return this.viewer.webContents;
    }
    return this.view.webContents;
  }

  get external(): boolean {
    return !!this.consoleWin;
  }

  /**
   * Firmware pages run with JS dialogs disabled; give their alert/confirm/prompt
   * a real message box so buttons like Inspur/AMI's Save actually work.
   */
  private wireDialogBridge(wc: Electron.WebContents): void {
    const inject = (frame: Electron.WebFrameMain) => {
      void this.frameExec(frame, dialogBridgeScript(), 2000).catch(() => undefined);
    };
    wc.on('frame-created', (_e, details) => {
      if (details.frame) inject(details.frame);
    });
    wc.on('did-frame-finish-load', () => {
      try {
        for (const frame of wc.mainFrame.framesInSubtree) inject(frame);
      } catch {
        /* frame may be gone */
      }
    });
  }

  /** Last-resort shortcut hook for cross-origin iframes where a preload may not run. */
  private hookFrameShortcuts(wc: Electron.WebContents): void {
    const inject = (frame: Electron.WebFrameMain) => {
      void frame
        .executeJavaScript(
          `(() => {
            if (window.__kvmKeyHook) return true;
            window.__kvmKeyHook = true;
            window.addEventListener('keydown', (e) => {
              if (!e.ctrlKey && !e.altKey && !e.metaKey) return;
              try {
                console.log('__KVM_KEY__' + JSON.stringify({
                  control: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey,
                  key: e.key, code: e.code, trusted: e.isTrusted
                }));
              } catch (err) {}
            }, true);
            return true;
          })()`,
          true,
        )
        .catch(() => undefined);
    };
    this.wireDialogBridge(wc);
    wc.on('frame-created', (_e, details) => { if (details.frame) inject(details.frame); });
    wc.on('did-frame-finish-load', () => {
      try {
        for (const frame of wc.mainFrame.framesInSubtree) inject(frame);
      } catch {
        /* frame may be gone */
      }
    });
    wc.on('console-message', (event: Electron.Event & { message?: string }) => {
      const text = event?.message;
      if (typeof text !== 'string') return;
      if (DEBUG_CONSOLE) debugSession({ event: 'console', id: this.id, text: text.slice(0, 500) });
      if (text.startsWith('__KVM_KEYDBG__')) {
        this.hooks.onShortcutInput?.({
          control: false, shift: false, alt: false, meta: false,
          key: '__debug', code: text.slice('__KVM_KEYDBG__'.length),
        });
        return;
      }
      if (!text.startsWith('__KVM_KEY__')) return;
      try {
        const input = JSON.parse(text.slice('__KVM_KEY__'.length));
        this.hooks.onShortcutInput?.(input);
      } catch {
        /* ignore malformed frame message */
      }
    });
  }

  /** Every contents this session shows: console, embedded viewer, web pane, popup. */
  private ownsContents(target: Electron.WebContents): boolean {
    const views = [
      this.view,
      this.viewer,
      this.webView,
      this.consoleWin ? { webContents: this.consoleWin.webContents } : null,
    ];
    return views.some((view) => {
      if (!view) return false;
      const contents = view.webContents;
      return !contents.isDestroyed() && contents.id === target.id;
    });
  }

  private wireTransientHandlers(): void {
    const wc = this.view.webContents;
    wc.setAudioMuted(true);
    wc.setZoomFactor(1);
    this.hookFrameShortcuts(wc);

    this.downloadHandler = (_e, item, source) => {
      const url = item.getURL();
      const fileName = item.getFilename() || '';
      // will-download is registered on a shared partition session, so filter by
      // origin: only contents owned by this session may claim the download.
      const origin = source ?? null;
      if (origin && !this.ownsContents(origin)) return;
      if (/\.jnlp(\?|$)/i.test(url) || /\.jnlp$/i.test(fileName)) {
        item.cancel();
        if (origin === wc) void this.recoverFromJavaKvm();
        return;
      }
      let target = '';
      try {
        const dir = path.join(app.getPath('downloads'), 'KVM-Console');
        fs.mkdirSync(dir, { recursive: true });
        const raw = item.getFilename() || 'download.bin';
        const safe = raw.replace(/[\\/:*?"<>|]+/g, '_') || 'download.bin';
        target = path.join(dir, safe);
        const dot = safe.lastIndexOf('.');
        const base = dot > 0 ? safe.slice(0, dot) : safe;
        const ext = dot > 0 ? safe.slice(dot) : '';
        for (let i = 1; fs.existsSync(target); i += 1) target = path.join(dir, `${base}-${i}${ext}`);
        item.setSavePath(target);
        const name = safe;
        const emit = (state: DownloadEvent['state'], error?: string) => {
          this.hooks.onDownload?.(this.id, {
            name,
            path: target,
            state,
            received: item.getReceivedBytes(),
            total: item.getTotalBytes(),
            error,
          });
        };
        emit('started');
        let last = 0;
        item.on('updated', () => {
          if (Date.now() - last < 120) return;
          last = Date.now();
          emit('progress');
        });
        item.on('done', (_evt, state) => {
          if (state === 'completed') emit('done');
          else emit('error', state);
        });
      } catch (err) {
        item.cancel();
        this.setState('manual', `下载保存失败：${err instanceof Error ? err.message : String(err)}`);
      }
    };
    wc.session.on('will-download', this.downloadHandler);

    // Vendor popups are adopted in-place where possible.
    wc.setWindowOpenHandler(({ url, frameName }) => {
      // AMI MegaRAC (AMI/Inspur/white-label BMCs) opens the HTML5 viewer with
      // window.open('viewer.html', 'H5Viewer') and then sets privilege globals
      // on the returned window. It must be a real popup; loading it in place
      // loses the opener and it redirects away. Allow it and track the window.
      const sameOrigin = (() => {
        try {
          return new URL(url || '', this.baseUrl()).host === new URL(this.baseUrl()).host;
        } catch {
          return false;
        }
      })();
      if (sameOrigin && (frameName === 'H5Viewer' || /\/viewer\.html(?:[?#]|$)/i.test(url || ''))) {
        this.setState('kvm', '正在打开 HTML5 控制台窗口');
        return {
          action: 'allow',
          overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: '#05070b' },
        };
      }
      if (!url || url === 'about:blank') return { action: 'deny' };
      // IEIT/Inspur's newer UI opens its console as an SPA route popup
      // (`#/console/h5Viewer`) instead of a viewer.html page.
      if (sameOrigin && /(?:#|\/)console\/h5Viewer(?:[?#]|$)/i.test(url)) {
        this.setState('kvm', '正在打开 HTML5 控制台');
        void this.embedViewer(url);
        return { action: 'deny' };
      }
      if (/\/restgui\//i.test(url) && !/\/restgui\/(js|css|images?)\//i.test(url)) {
        this.dellPopup = url;
        this.setState('kvm', '正在打开 iDRAC 控制台');
        return { action: 'deny' };
      }
      if (/^https?:\/\//i.test(url)) {
        this.setState('kvm', '正在接管厂商控制台窗口');
        setTimeout(() => {
          if (!this.disposed) wc.loadURL(url).catch(() => undefined);
        }, 50);
      }
      return { action: 'deny' };
    });

    // The allowed AMI H5Viewer popup becomes this session's external console.
    wc.on('did-create-window', (child, details) => {
      const childUrl = details?.url || '';
      if (details?.frameName !== 'H5Viewer' && !/\/viewer\.html(?:[?#]|$)/i.test(childUrl)) return;
      this.consoleWin = child;
      try {
        child.setMenuBarVisibility(false);
        child.webContents.setAudioMuted(true);
      } catch {
        /* ignore */
      }
      this.hooks.onConsoleContents?.(child.webContents);
      this.setState('ready', 'HTML5 控制台已在新窗口打开');
      this.hooks.onUpdate(this);
      child.on('closed', () => {
        if (this.consoleWin === child) this.consoleWin = undefined;
        if (!this.disposed && this.state === 'ready') {
          this.setState('manual', '控制台窗口已关闭，可重新打开');
        }
        this.hooks.onUpdate(this);
      });
    });

    wc.on('did-finish-load', () => {
      void this.patchPopupBridge();
    });

    wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      this.setState('error', `页面加载失败：${desc} (${code})`);
      if ([-106, -109, -118, -137].includes(code)) this.hooks.onOffline?.(this.device);
    });

    wc.on('render-process-gone', (_e, details) => {
      if (this.disposed) return;
      this.crashCount += 1;
      try {
        const dir = path.join(process.cwd(), 'artifacts');
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(
          path.join(dir, 'renderer-crash.log'),
          `${new Date().toISOString()} ${this.device.host} ${details.reason} exit=${details.exitCode}\n`,
        );
      } catch {
        /* ignore */
      }
      if (this.crashCount >= 3) {
        if (this.vncActive) {
          // Self-heal: next launch runs without GPU acceleration.
          try {
            fs.writeFileSync(path.join(app.getPath('userData'), 'soft-render'), '1');
          } catch {
            /* ignore */
          }
        }
        this.setState('error', '渲染进程反复退出，已停止自动重启；下次启动会自动改用软件渲染');
        return;
      }
      // First two failures retry silently (no error toast).
      this.detail = `连接中断，正在自动恢复（${this.crashCount}/2）`;
      this.setState('kvm', this.detail);
      setTimeout(() => {
        if (this.disposed) return;
        // The renderer died; a fresh tile is the only reliable recovery.
        this.rebuild('渲染进程已重启，正在重新连接');
      }, 2000);
    });

    wc.on('unresponsive', () => this.setState('error', '页面无响应'));
  }

  baseUrl(): string {
    return `${this.device.scheme}://${this.device.host}:${this.device.port}/`;
  }

  /** Same as run(), but against an arbitrary contents (embedded viewer). */
  private async runIn<T>(
    wc: Electron.WebContents,
    script: string,
    timeoutMs = 5000,
  ): Promise<T | null> {
    if (wc.isDestroyed()) return null;
    try {
      let timedOut = false;
      return await Promise.race<T | null>([
        // A BMC that just booted can keep a page "loading" long after its DOM
        // is usable, so only wait briefly for the load to settle.
        Promise.race([whenPageReady(wc), sleep(1200)]).then(() =>
          timedOut ? null : execInPage<T>(wc, script),
        ),
        sleep(timeoutMs).then(() => {
          timedOut = true;
          return null;
        }),
      ]);
    } catch {
      return null;
    }
  }

  /**
   * Run a script in this view without Electron's wait-for-did-stop-loading:
   * on a slow BMC that wait is unbounded and stalls the whole connect.
   */
  private async viewExec<T = unknown>(
    script: string,
    timeoutMs = 4000,
    wc: Electron.WebContents = this.view.webContents,
  ): Promise<T | null> {
    if (wc.isDestroyed()) return null;
    try {
      return await Promise.race<T | null>([
        execInPage<T>(wc, script),
        sleep(timeoutMs).then(() => null),
      ]);
    } catch {
      return null;
    }
  }

  private async run<T>(script: string, timeoutMs = 8000): Promise<T | null> {
    return this.runIn<T>(this.view.webContents, script, timeoutMs);
  }

  private async load(url: string): Promise<void> {
    const wc = this.view.webContents;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.off('did-finish-load', onLoad);
        wc.off('did-fail-load', onFail);
        if (err) reject(err);
        else resolve();
      };
      const onLoad = () => done();
      const onFail = (_e: unknown, code: number, desc: string, _u: string, isMainFrame: boolean) => {
        if (!isMainFrame || code === -3) return;
        done(new Error(`打开失败：${desc} (${code})`));
      };
      // A BMC that just powered on can take well over half a minute to deliver
      // every subresource. The login form is usually usable long before that
      // and autoLogin polls for it, so a slow page must not abort the attempt.
      const timer = setTimeout(() => done(), 30000);
      wc.once('did-finish-load', onLoad);
      wc.on('did-fail-load', onFail);
      // A login page that immediately routes (e.g. `#login`) aborts the first
      // load; the follow-up navigation finishes it, so -3 is not a failure.
      wc.loadURL(url).catch((err: Error) => {
        if (!/ERR_ABORTED/.test(err.message)) done(err);
      });
    });
    await this.decorateFrame();
    await this.patchPopupBridge();
  }

  private setState(state: SessionState, detail = ''): void {
    if (this.disposed) return;
    if (state === 'ready') startFailures.delete(this.id);
    this.state = state;
    this.detail = detail;
    debugSession({ event: 'state', id: this.id, state, detail, url: this.safeUrl() });
    // The KVM page replaces the dashboard/login page; zoom computed for those
    // pages is wrong, so refit as soon as the console surface is ready.
    if ((state === 'ready' || state === 'manual') && this.lastRect) {
      this.scheduleFit(this.lastRect, true);
    }
    if (state === 'ready') {
      setTimeout(() => {
        try {
          wcFocus(this.view.webContents);
        } catch {
          /* ignore */
        }
        void this.run('(() => { const c = document.querySelector("canvas"); if (c) { c.setAttribute("tabindex", "0"); c.focus(); } return true; })()', 1200)
          .catch(() => undefined)
          .finally(() => {
            // Screenshot tracing is a debug aid; 12 captures per Dell open
            // otherwise compete with the freshly connected console.
            if (this.device.vendor === 'dell' && DEBUG_TRACE) void this.captureDebugShots();
          });
      }, 500);
    }
    this.hooks.onUpdate(this);
  }

  /**
   * Recovery must match what the user gets by closing the tile and opening it
   * again, so hand the work to whoever owns the session: it drops this
   * WebContents and builds a new one.
   */
  /**
   * Self-heal a start that failed for a reason a second attempt would not: the
   * user gets the same result as clicking 重连 by hand, without having to.
   */
  private scheduleAutoRetry(reason: string): void {
    if (this.disposed || !TRANSIENT_START_FAILURE.test(reason)) return;
    // A missing/unusable license will not fix itself by retrying: iDRAC closes
    // the console socket the same way every time, and every retry also throws
    // away the management web page the user needs to import the license.
    if (this.licenseProblem() || /许可|licen[cs]e/i.test(reason)) {
      debugSession({ event: 'auto-retry-skip', id: this.id, reason, license: this.device.license?.state });
      return;
    }
    const count = startFailures.get(this.id) ?? 0;
    if (count >= 3) {
      debugSession({ event: 'auto-retry-giveup', id: this.id, reason });
      return;
    }
    startFailures.set(this.id, count + 1);
    const delay = [4000, 8000, 15000][count];
    this.detail = `${reason}（${Math.round(delay / 1000)} 秒后自动重试 ${count + 1}/3）`;
    this.hooks.onUpdate(this);
    debugSession({ event: 'auto-retry', id: this.id, reason, attempt: count + 1, delay });
    setTimeout(() => {
      if (this.disposed || this.viewerActive) return;
      if (!['error', 'manual', 'loading', 'login'].includes(this.state)) return;
      // The license check may have answered while this timer was pending.
      if (this.licenseProblem()) {
        this.reportLicenseBlock();
        return;
      }
      void this.run<boolean>(loginFormTypedScript(), 1500)
        .catch(() => false)
        .then((typed) => {
          if (this.disposed || this.viewerActive) return;
          if (!['error', 'manual', 'loading', 'login'].includes(this.state)) return;
          // Someone is filling the form in by hand: do not wipe their input.
          if (typed) return;
          this.rebuild('正在自动重试');
        });
    }, delay);
  }

  private rebuild(detail: string): void {
    if (this.disposed) return;
    debugSession({ event: 'rebuild', id: this.id, reason: detail });
    if (this.detail !== detail) {
      this.detail = detail;
      this.hooks.onUpdate(this);
    }
    if (this.hooks.onReconnect) this.hooks.onReconnect(this.id);
    else void this.start();
  }

  async start(): Promise<void> {
    debugSession({ event: 'start', id: this.id, host: this.device.host, vendor: this.device.vendor, mode: this.device.mode });
    if (this.running || this.disposed) return;
    this.running = true;
    this.startedAt = Date.now();
    this.limitRetried = false;
    this.loginRetried = false;
    this.loginLeftAt = 0;
    this.jnlpRecovered = false;
    this.vncActive = false;
    this.stopHealth();
    // Open the management page in the background while the console connects,
    // so the web pane is already logged in and painted when asked for.
    this.prewarmWebPane();
    // Render the BMC UI at a desktop-ish CSS width even inside a small tile.
    // Otherwise responsive BMC dashboards (iDRAC) hide the console entry.
    if (this.device.vendor === 'dell') {
      // iDRAC hides the console entry in a narrow responsive layout; give the
      // hidden view a desktop-sized viewport while it boots and logs in.
      this.hiddenBounds = { x: 0, y: 0, width: 1280, height: 800 };
      this.view.setBounds(this.hiddenBounds);
      try {
        this.view.webContents.setZoomFactor(1);
      } catch {
        /* ignore */
      }
    } else {
      const tileW = this.lastRect?.width ?? 640;
      const initialZoom = Math.max(0.25, Math.min(1, Math.round((tileW / 1280) * 100) / 100));
      try {
        this.view.webContents.setZoomFactor(initialZoom);
      } catch {
        /* ignore */
      }
    }
    this.canvas = undefined;
    try {
      this.setState('loading', '正在打开管理页面');
      // Session baselines are a Redfish round-trip; do it while the page loads
      // instead of adding it in front of the login on a slow BMC.
      const baseline = this.device.vendor === 'dell' ? this.dellSessionPaths() : Promise.resolve(null);
      await this.load(this.baseUrl());

      this.setState('login', '正在自动登录');
      this.dellSessionsBefore = await baseline;
      const login = await this.autoLogin();
      debugSession({ event: 'auto-login', id: this.id, result: login });
      if (login === 'manual') {
        if (this.state !== 'error') this.setState('manual', this.detail || '请手动登录');
        this.scheduleAutoRetry(this.detail);
        this.watchManualLogin();
        return;
      }
      if (this.device.vendor === 'dell') void this.claimDellSessions();

      const loopback = /^(127\.|localhost$)/.test(this.device.host);
      const mode = loopback
        ? 'web'
        : this.device.vendor === 'dell'
          ? this.device.mode === 'vnc'
            ? 'vnc'
            : 'dell-web'
          : this.device.mode === 'vnc'
            ? 'vnc'
            : 'web';

      // iDRAC notices are rare and never gate its console, so dismissing them
      // in the background saves ~8 s per open (it stops once the console page
      // takes over). Other vendors click through the dashboard and need the
      // notice gone before the console entry is reachable.
      if (this.device.vendor === 'dell') {
        void this.dismissPostLogin();
      } else {
        await this.dismissPostLogin();
        await sleep(120);
      }

      if (mode === 'dell-web') {
        if (await this.startDellWebConsole()) return;
        // iDRAC closes the console socket when the virtual console licence is
        // missing or issued for another service tag. Say so once and open the
        // management page so the licence can be imported there.
        if (this.licenseProblem()) {
          this.reportLicenseBlock();
          return;
        }
        // Keep the specific failure (timeout / websocket error) when the Dell
        // path already set one; fall back to the generic hint otherwise.
        if (this.state !== 'manual' || !this.detail) {
          this.detail = 'iDRAC 内嵌控制台不可用';
          this.setState('manual', this.detail);
        }
        this.scheduleAutoRetry(this.detail);
        // Classic firmware shells (6.x/7.x) only mint a console session when
        // the user clicks "Start the Virtual Console"; adopt it when that happens.
        this.startDellSessionWatch();
        return;
      }

      if (mode === 'vnc' && this.vnc) {
        // Huawei/xFusion VNC takes an 8-character password; auth truncates.
        const vncPassword = this.device.vendor === 'dell' ? 'calvin12' : 'Admin@9000';

        // Fast path: if VNC is already listening and accepts our password,
        // don't touch the BMC configuration at all.
        // VNC authentication uses exactly 8 bytes; send the truncated form so
        // it matches what the BMC stored (the iBMC form only accepts 8 chars).
        const viewerPassword = vncPassword.slice(0, 8);
        // Cached VNC profile: skip probing/configuring when it still works.
        const cached = this.device.vnc;
        if (cached?.enabled && (await this.connectVnc(cached.port, viewerPassword))) {
          this.setState('ready', 'VNC 控制台');
          this.startHealth();
          return;
        }
        const existing = await this.probeVncPort();
        if (existing && (await this.connectVnc(existing, viewerPassword))) {
          this.device.vnc = { enabled: true, port: existing, verifiedAt: Date.now() };
          this.hooks.onMeta?.(this.id, { vnc: this.device.vnc });
          this.setState('ready', 'VNC 控制台');
          this.startHealth();
          return;
        }

        let result: { ok: boolean; port: number; message: string };
        if (this.device.vendor === 'dell') {
          // Manual VNC mode only; never used as a fallback.
          result = await ensureDellVnc(this.device, this.password, vncPassword);
        } else {
          // Huawei/xFusion: the public Redfish VncService has no switch; the
          // web UI uses a private API from the logged-in page.
          let page = await this.enableHuaweiVncViaPage(vncPassword.slice(0, 8), this.password);
          result = page.ok ? await this.waitTcp(page.port) : { ok: false, port: page.port, message: page.message };
          if (!result.ok) {
            // One retry: the confirm dialog sometimes needs a second pass.
            page = await this.enableHuaweiVncViaPage(vncPassword.slice(0, 8), this.password);
            if (page.ok) result = await this.waitTcp(page.port);
            else result = { ok: false, port: page.port, message: page.message };
          }
        }
        if (!result.ok) {
          this.detail = `VNC 启用失败：${result.message}`;
          this.setState('manual', this.detail);
          return;
        }
        if (await this.connectVnc(result.port, viewerPassword)) {
          this.device.vnc = { enabled: true, port: result.port, verifiedAt: Date.now() };
          this.hooks.onMeta?.(this.id, { vnc: this.device.vnc });
          this.setState('ready', 'VNC 控制台');
          this.startHealth();
          return;
        }
        const tail = await this.run<string>('(document.body.innerText || "").slice(-260)', 2500);
        debugSession({ event: 'vnc-page-tail', id: this.id, tail });
        this.device.vnc = { enabled: false, port: result.port, verifiedAt: Date.now() };
        this.hooks.onMeta?.(this.id, { vnc: this.device.vnc });
        this.detail = 'VNC 已开启，但控制台连接失败（密码可能被改过或会话已满）';
        this.setState('manual', this.detail);
        return;
      }

      this.setState('kvm', '正在进入 KVM');
      const opened = await this.openKvm();
      if (this.external) {
        // Vendor console lives in its own window; the dashboard has no canvas.
        this.setState('ready', 'HTML5 控制台已在新窗口打开');
        this.startHealth();
        return;
      }
      if (opened) await this.waitForFrame();
      this.startHealth();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setState('error', message);
      this.scheduleAutoRetry(message);
    } finally {
      this.running = false;
    }
  }

  /** The view that currently shows the console (vendor popup embedded, or the page itself). */
  private activeContents(): Electron.WebContents {
    return this.viewerActive && this.viewer && !this.viewer.webContents.isDestroyed()
      ? this.viewer.webContents
      : this.view.webContents;
  }

  private framesInPage(): Electron.WebFrameMain[] {
    try {
      return [...this.view.webContents.mainFrame.framesInSubtree];
    } catch {
      return [this.view.webContents.mainFrame];
    }
  }

  private async frameExec<T = unknown>(
    frame: Electron.WebFrameMain,
    code: string,
    timeoutMs = 2500,
  ): Promise<T | null> {
    try {
      if (frame.isDestroyed()) return null;
      return await Promise.race<T | null>([
        frame.executeJavaScript(code, true) as Promise<T>,
        sleep(timeoutMs).then(() => null),
      ]);
    } catch {
      return null;
    }
  }

  private async hasPasswordAnywhere(): Promise<boolean> {
    for (const frame of this.framesInPage()) {
      const found = await this.frameExec(
        frame,
        `!![...document.querySelectorAll('input[type=password]')].find((e) => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4; })`,
        1500,
      );
      if (found) return true;
    }
    return false;
  }

  /**
   * Type through the browser instead of assigning `value`. Huawei/Dell consoles
   * are framework apps, often with the form inside an iframe, and ignore
   * synthetic input events; trusted typing plus a frame-aware fallback works.
   */
  private async loginWithTrustedInput(): Promise<'submitted' | 'not-found' | 'unfilled'> {
    const wc = this.view.webContents;
    for (const frame of this.framesInPage()) {
      const found = await this.frameExec(
        frame,
        `!![...document.querySelectorAll('input[type=password]')].find((e) => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4; })`,
      );
      if (!found) continue;

      const prepared = await this.frameExec<PrepareLoginResult>(frame, prepareLoginScript());
      if (!prepared || !prepared.ok) continue;

      try {
        wc.focus();
        if (prepared.hasUser) {
          const userFocused = await this.frameExec<boolean>(frame, focusFieldScript('user'));
          // Typing without a focused, editable field puts the text in the
          // other input (iDRAC's readonly-until-focus form); the JS fill
          // below handles that instead of sending mangled credentials.
          if (userFocused) {
            await sleep(80);
            wc.insertText(this.loginUser);
            await sleep(120);
          }
        }
        const pwFocused = await this.frameExec<boolean>(frame, focusFieldScript('pw'));
        if (pwFocused) {
          await sleep(80);
          wc.insertText(this.loginPass);
          await sleep(150);
        }

        let filled = await this.frameExec<FillStateResult>(frame, filledStateScript());
        const exact = await this.frameExec<FillStateResult>(
          frame,
          verifyLoginFieldsScript(this.loginUser, this.loginPass),
        );
        if (!filled || !filled.pw || !filled.user || !exact || !exact.pw || !exact.user) {
          filled = await this.frameExec<FillStateResult>(frame, fallbackFillScript(this.loginUser, this.loginPass));
          await sleep(150);
        }
        if (!filled || !filled.pw) return 'unfilled';
        if (prepared.hasUser && !filled.user) return 'unfilled';

        await this.frameExec(frame, submitLoginScript());
        return 'submitted';
      } catch {
        const filled = await this.frameExec<FillStateResult>(frame, fallbackFillScript(this.loginUser, this.loginPass));
        if (filled && filled.pw) {
          await this.frameExec(frame, submitLoginScript());
          return 'submitted';
        }
        return 'unfilled';
      }
    }
    return 'not-found';
  }

  /** Re-click the login button after a notice was dismissed over the form. */
  private async submitLoginAgain(): Promise<void> {
    for (const frame of this.framesInPage()) {
      const visible = await this.frameExec<boolean>(
        frame,
        `!![...document.querySelectorAll('input[type=password]')].find((e) => {
           const r = e.getBoundingClientRect();
           return r.width > 4 && r.height > 4;
         })`,
        1500,
      );
      if (!visible) continue;
      await this.frameExec(frame, submitLoginScript(), 3000);
    }
  }

  private resolveCredentials(pageTitle: string): { username: string; password: string } {
    let vendor = this.device.vendor;
    if (vendor === 'generic') {
      const t = pageTitle.toLowerCase();
      if (/xfusion|fusion/.test(t)) vendor = 'xfusion';
      else if (/ibmc|huawei/.test(t)) vendor = 'huawei';
      else if (/idrac|dell/.test(t)) vendor = 'dell';
      else if (/isbmc|inspur/.test(t)) vendor = 'inspur';
    }
    const preset = VENDORS.find((v) => v.id === vendor);
    const fallback = preset?.defaults[0];
    return {
      username: this.device.username || fallback?.u || '',
      password: this.password || fallback?.p || '',
    };
  }

  /**
   * iDRAC's session list, bounded: a BMC that just booted answers Redfish
   * slowly and this must never hold up the login itself.
   */
  /**
   * iDRAC console without a usable license: the tile cannot show a console, so
   * the useful thing to do is let the user import one in the BMC web UI.
   */
  private licenseProblem(): boolean {
    return this.device.vendor === 'dell' && licenseBlocksConsole(this.device.license);
  }

  /** Show the license problem instead of a retry loop, and open the web UI. */
  private reportLicenseBlock(): void {
    const license = this.device.license;
    const note = license?.note || '未安装虚拟控制台许可';
    this.detail = `虚拟控制台不可用：${note}`;
    this.setState('manual', this.detail);
    this.hooks.onShowWeb?.(this.id);
  }

  private async dellSessionPaths(): Promise<string[] | null> {
    const creds = this.resolveCredentials('');
    if (!creds.username || !creds.password) return null;
    const paths = await Promise.race([
      listDellSessions(this.device, creds.password),
      sleep(6000).then(() => null),
    ]);
    return paths ?? null;
  }

  /**
   * iDRAC counts every web login against a small session budget that our own
   * crashed tabs and reconnects would otherwise exhaust, until the login form
   * refuses to work at all. Remember which session is ours so it can be
   * released when the tile closes.
   */
  private async claimDellSessions(): Promise<void> {
    const before = this.dellSessionsBefore;
    const after = await this.dellSessionPaths();
    // Without a baseline we cannot tell which session is ours; closing a
    // colleague's session would be worse than leaving ours behind.
    if (!before || !after) return;
    const mine = after.filter((id) => !before.includes(id));
    if (mine.length) this.dellOwnSessions = mine;
  }

  private releaseDellSessions(): void {
    if (!this.dellOwnSessions.length) return;
    const ids = this.dellOwnSessions;
    this.dellOwnSessions = [];
    const creds = this.resolveCredentials('');
    if (!creds.username || !creds.password) return;
    void closeDellSessions(this.device, creds.password, ids).catch(() => undefined);
  }

  /**
   * Wait for the login form to render. A BMC that just booted serves the page
   * shell long before its Angular template arrives, so "no password input yet"
   * is not the same as "already logged in":
   *  - `form`   the form is there, log in;
   *  - `left`   the page navigated on (dashboard) — a session already exists;
   *  - `timeout` it stayed a login page without a form (BMC far too slow).
   */
  private async waitForLoginForm(timeoutMs: number): Promise<'form' | 'left' | 'timeout'> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await this.hasPasswordAnywhere()) return 'form';
      if (await this.loginPageGone()) return 'left';
      if (Date.now() > deadline) return 'timeout';
      await sleep(500);
    }
  }

  /**
   * True once the page has genuinely moved past the login screen. SPA BMCs
   * (iBMC/xFusion) boot through an empty document at `/` before routing to
   * `#/login`, so "no password field yet" is not "already logged in": the
   * empty shell must not count, and the verdict has to hold for a moment.
   */
  private async loginPageGone(): Promise<boolean> {
    const first = await this.run<LoginPageState>(loginPageStateScript(), 2000);
    if (!first || first.looksLogin) {
      this.loginLeftAt = 0;
      return false;
    }
    const settled = await this.run<boolean>(
      `Boolean(document.readyState !== 'loading' && document.body && document.body.innerText.trim().length > 20)`,
      1500,
    );
    if (!settled) {
      this.loginLeftAt = 0;
      return false;
    }
    if (!first.routed) {
      // No route in the URL yet: an SPA can still be on its way to the login
      // screen, so only believe it after the page stays this way for a while.
      if (!this.loginLeftAt) this.loginLeftAt = Date.now();
      if (Date.now() - this.loginLeftAt < 5000) return false;
    }
    await sleep(400);
    const second = await this.run<LoginPageState>(loginPageStateScript(), 2000);
    return Boolean(second && !second.looksLogin);
  }

  private async autoLogin(): Promise<'ok' | 'manual'> {
    let probe: LoginProbe | null = null;
    for (let i = 0; i < 3 && !probe; i++) {
      if (i) await sleep(800);
      probe = await this.run<LoginProbe>(probeScript());
    }
    if (!probe) {
      this.detail = '无法读取登录页';
      return 'manual';
    }

    // Some firmware raises a default-password / security notice over the
    // login form; its overlay swallows the click on "Log in".
    if (probe.hasPassword) {
      const notice = await this.run<string | null>(dismissPostLoginScript(), 4000);
      if (notice) await sleep(400);
    }

    // Consent screens come first on some firmware; SPA forms render late; the
    // form itself may live in an iframe, so check every frame.
    if (!probe.hasPassword) {
      const clicked = await this.run<string | null>(consentScript(), 4000);
      if (clicked) await sleep(600);
    }

    if (!(await this.hasPasswordAnywhere())) {
      const state = await this.waitForLoginForm(25_000);
      if (state === 'left') return 'ok';
      if (state === 'timeout') {
        this.detail = '登录页加载超时（BMC 响应过慢）';
        return this.loginRetried ? 'manual' : this.retryLogin(this.detail);
      }
    }

    // iDRAC: all GUI sessions occupied -> kick them once, then retry login.
    const limited = await this.run<boolean>(sessionLimitScript(), 2500);
    if (limited) {
      const pre = this.resolveCredentials(String(probe.title || ''));
      if (this.device.vendor === 'dell' && pre.username && pre.password && !this.limitRetried) {
        this.limitRetried = true;
        const cleanup = await clearDellSessions(this.device, pre.password);
        if (cleanup.removed > 0) {
          this.detail = `${cleanup.message}，正在重新登录`;
          this.hooks.onUpdate(this);
          await sleep(1200);
          await this.load(this.baseUrl());
          return this.autoLogin();
        }
        this.detail = `iDRAC 会话数已满，自动清理失败：${cleanup.message}`;
        return 'manual';
      }
      this.detail = 'iDRAC 会话数已满：请用 racadm closessn -a 或浏览器登出后重试';
      return 'manual';
    }

    // Credentials may be missing (e.g. connected from scan without a match) or
    // only half-filled. Fall back to the vendor's first default pair — one
    // attempt only, never a brute-force loop.
    // Re-read the title: Angular/iBMC sets <title> after bootstrap, so the
    // value captured right after load is often empty.
    const titled = await this.run<LoginProbe>(probeScript(), 4000);
    const creds = this.resolveCredentials(String(titled?.title || probe.title || ''));
    this.loginUser = creds.username;
    this.loginPass = creds.password;
    if (!this.loginUser || !this.loginPass) {
      this.detail = '缺少用户名或密码，请手动填写后登录';
      return 'manual';
    }

    if (probe.locked) {
      this.detail = '账号可能已被锁定，请手动处理';
      return 'manual';
    }
    if (probe.forceChange) {
      this.detail = '该设备要求首次登录修改密码，请手动完成';
      return 'manual';
    }

    const outcome = await this.loginWithTrustedInput();
    debugSession({ event: 'login-submit', id: this.id, outcome, user: this.loginUser.length });
    if (outcome === 'not-found') {
      this.detail = '未找到登录表单，请手动登录';
      return 'manual';
    }
    if (outcome === 'unfilled') {
      this.detail = '自动填充未生效（页面可能禁止脚本输入），请手动登录';
      return 'manual';
    }

    // Login redirects complete quickly; poll fast at first and back off while
    // the SPA finishes booting instead of waiting 700 ms per look.
    let noticeRetried = false;
    let waited = false;
    let deadline = Date.now() + 17_000;
    for (let i = 0; ; i++) {
      await sleep(i < 12 ? 250 : 500);
      if (!(await this.hasPasswordAnywhere())) {
        // A form that is being replaced can vanish for a moment; only call it
        // logged in once the page has actually moved off the login page.
        if (await this.loginPageGone()) {
          if (probe.forceChange) {
            this.detail = '该设备要求修改默认密码，请手动完成';
            return 'manual';
          }
          return 'ok';
        }
      }
      // Some firmware raises its default-password notice only after the first
      // click; the overlay then swallows every later click on "Log in".
      if (!noticeRetried && i >= 4) {
        noticeRetried = true;
        const notice = await this.run<string | null>(dismissPostLoginScript(), 2500);
        if (notice) {
          await sleep(300);
          await this.submitLoginAgain();
        }
      }
      // The BMC prints its rejection right on the form; act on it instead of
      // sitting out the whole poll window and blaming the password.
      if (i >= 1) {
        const error = await this.readLoginError();
        if (error) return this.retryLogin(error);
      }
      if (Date.now() > deadline) {
        // Still spinning: the BMC is verifying and just needs longer.
        if (waited) break;
        if (!(await this.run<boolean>(loginBusyScript(), 1500))) break;
        waited = true;
        deadline = Date.now() + 30_000;
      }
    }

    const errorText = await this.readLoginError();
    this.detail = errorText
      ? `登录失败：${describeLoginError(errorText)}`
      : '自动登录未成功（凭据错误或需要验证码），请手动登录';
    return 'manual';
  }

  private async readLoginError(): Promise<string> {
    for (const frame of this.framesInPage()) {
      const text = await this.frameExec(frame, loginErrorTextScript(), 1500);
      if (text) return String(text);
    }
    return '';
  }

  /**
   * Recovery for a rejected login. iDRAC caps concurrent web sessions, and a
   * first attempt can also fail on a form that was still booting (the values
   * we typed never reached the framework model) — the second attempt the user
   * would make by reconnecting by hand, done automatically.
   */
  private async retryLogin(error: string): Promise<'ok' | 'manual'> {
    debugSession({ event: 'login-retry', id: this.id, error, loginRetried: this.loginRetried });
    if (isSessionLimitError(error) && this.device.vendor === 'dell' && !this.limitRetried) {
      this.limitRetried = true;
      const pre = this.resolveCredentials('');
      if (pre.username && pre.password) {
        this.detail = 'iDRAC 会话数已满，正在清理旧会话';
        this.hooks.onUpdate(this);
        const cleanup = await clearDellSessions(this.device, pre.password);
        if (cleanup.removed > 0) {
          this.detail = `${cleanup.message}，正在重新登录`;
          this.hooks.onUpdate(this);
          await sleep(1000);
          await this.load(this.baseUrl());
          return this.autoLogin();
        }
        this.detail = `iDRAC 会话数已满，自动清理失败：${cleanup.message}`;
        return 'manual';
      }
    }
    const reason = describeLoginError(error);
    const plain = !error.trim() || reason === error.trim();
    if (!this.loginRetried) {
      this.loginRetried = true;
      this.detail = plain ? `${reason}，正在重试` : `登录未成功（${reason}），正在重试`;
      this.hooks.onUpdate(this);
      await sleep(600);
      await this.load(this.baseUrl());
      return this.autoLogin();
    }
    this.detail = plain ? reason : `登录失败：${reason}`;
    return 'manual';
  }

  private async probeVncPort(): Promise<number | undefined> {
    for (const port of [5901, 5900, 5902, 5903]) {
      if (await tcpOpen(this.device.host, port, 900)) return port;
    }
    return undefined;
  }

  /** iDRAC returns the console host/port in the launch response; prefer them. */
  private dellConsoleWsUrl(qs: URLSearchParams): string {
    const scheme = this.device.scheme === 'http' ? 'ws' : 'wss';
    const host = qs.get('ip') || this.device.host;
    const port =
      qs.get('kvmport') ||
      (this.device.port && this.device.port !== 443 ? String(this.device.port) : '');
    return `${scheme}://${host}${port ? `:${port}` : ''}/vnc/vconsole?vck=${qs.get('VCSID') || ''}`;
  }

  /** restgui 7.x strips the URL token; it stays available in sessionStorage. */
  private async readDellXsrfToken(wc: Electron.WebContents): Promise<string> {
    const token = await this.viewExec(
      `(() => { try { const a = JSON.parse(sessionStorage.getItem('authData') || 'null'); return a && typeof a.token === 'string' ? a.token : ''; } catch { return ''; } })()`,
      3000,
      wc,
    );
    return typeof token === 'string' ? token : '';
  }

  /**
   * restgui 7.x runs on Zone.js, so fetch() returns a ZoneAwarePromise that
   * Electron 44's executeJavaScript will not await. Park the response on
   * window and poll it from here instead.
   */
  private async launchDellDirect(wc: Electron.WebContents, token: string): Promise<string> {
    await this.viewExec(
      `(() => {
         window.__dellLaunch = null;
         fetch('/sysmgmt/2015/server/vconsole', { headers: { 'XSRF-TOKEN': ${JSON.stringify(token)} }, credentials: 'same-origin' })
           .then(r => (r.ok ? r.text() : ('HTTP ' + r.status)))
           .then(t => { window.__dellLaunch = t || ' '; })
           .catch(() => { window.__dellLaunch = ' '; });
         return true;
       })()`,
      3000,
      wc,
    );
    for (let i = 0; i < 60; i++) {
      const v = await this.viewExec(
        'typeof window.__dellLaunch === "string" ? window.__dellLaunch : ""',
        2000,
        wc,
      );
      if (typeof v === 'string' && v.trim()) return v;
      await sleep(50);
    }
    return '';
  }

  /** True for the pre-SPA restgui (AngularJS) shells of iDRAC 6.x/7.x/8.x. */
  private async isClassicRestgui(wc: Electron.WebContents): Promise<boolean> {
    const flag = await this.viewExec(
      `(() => {
         if (document.querySelector('app-root')) return false;
         return Boolean(document.querySelector('[ng-app],[ng-controller],script[src*="/js/app.js"]'));
       })()`,
      2500,
      wc,
    );
    return flag === true;
  }

  /** Load our noVNC page against the vendor console WebSocket and wait for it. */
  private async openDellBridge(base: string, wsUrl: string, key2: string): Promise<boolean> {
    if (!this.vnc) return false;
    const wc = this.view.webContents;
    const cookies = await wc.session.cookies.get({ url: base });
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const url = this.withBackdrop(this.vnc.viewerUrlForWebSocket(wsUrl, cookie, key2));
    this.vncActive = true;
    this.hiddenBounds = { x: 0, y: 0, width: 1024, height: 768 };
    this.view.setBounds(this.hiddenBounds);
    this.view.setVisible(false);
    this.lastBounds = this.hiddenBounds;
    await this.load(url);
    this.setState('kvm', '正在连接 iDRAC 控制台…');
    if ((await this.waitForVncState(20000)) === 'connected') {
      this.canvas = undefined;
      this.consoleRetries = 0;
      this.setState('ready', 'Web 控制台');
      this.startHealth();
      return true;
    }
    const reason = await this.run<string>('document.body?.dataset.error || ""', 1000).catch(() => '');
    this.detail = reason ? `控制台连接失败：${reason}` : '连接 iDRAC 控制台超时';
    this.setState('manual', this.detail);
    return false;
  }

  /** VCSID / key2 / ip / kvmport, as the classic restgui parks them before opening the viewer. */
  private async readClassicDellSession(
    wc: Electron.WebContents,
  ): Promise<{ vcsid: string; key2: string; ip: string; port: string }> {
    const raw = await this.viewExec(
      `(() => {
         const g = (k) => { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } };
         return { vcsid: g('VCSID'), key2: g('VCSID2'), ip: g('ip'), port: g('kvmport') };
       })()`,
      2500,
      wc,
    );
    if (!raw || typeof raw !== 'object') return { vcsid: '', key2: '', ip: '', port: '' };
    const r = raw as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    return { vcsid: str(r.vcsid), key2: str(r.key2), ip: str(r.ip), port: str(r.port) };
  }

  /**
   * iDRAC 6.x/7.x/8.x classic web UI: "Start the Virtual Console" POSTs
   * /sysmgmt/2015/server/vconsole, stores VCSID/VCSID2/ip/kvmport in
   * sessionStorage and only then opens a viewer that reads them back. Click
   * that entry ourselves and bridge the WebSocket, so the console lands in the
   * tile instead of a popup the firmware reports as blocked.
   */
  private async connectClassicDellConsole(base: string): Promise<boolean> {
    const wc = this.view.webContents;
    let session = await this.readClassicDellSession(wc);
    if (!session.vcsid || !session.key2) {
      await Promise.all(
        this.framesInPage().map((frame) => this.frameExec<ClickResult>(frame, launchKvmScript(), 8000)),
      );
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        session = await this.readClassicDellSession(wc);
        if (session.vcsid && session.key2) break;
      }
    }
    debugSession({
      event: 'dell-classic',
      id: this.id,
      vcsid: session.vcsid.length,
      key2: session.key2.length,
      ip: session.ip,
      port: session.port,
    });
    if (!session.vcsid || !session.key2) return false;
    const scheme = this.device.scheme === 'http' ? 'ws' : 'wss';
    const host = session.ip || this.device.host;
    const port =
      session.port || (this.device.port && this.device.port !== 443 ? String(this.device.port) : '');
    const wsUrl = `${scheme}://${host}${port ? ':' + port : ''}/vnc/vconsole?vck=${session.vcsid}`;
    return this.openDellBridge(base, wsUrl, session.key2);
  }

  /**
   * A console the user starts by hand (classic UI with the popup stand-in)
   * never reaches this session on its own; adopt it from sessionStorage while
   * the tile is idle.
   */
  private startDellSessionWatch(): void {
    if (this.dellWatch) return;
    const wc = this.view.webContents;
    this.dellWatch = setInterval(() => {
      if (this.disposed || this.vncActive || this.state === 'ready' || wc.isDestroyed()) {
        if (this.vncActive || this.disposed) this.stopDellSessionWatch();
        return;
      }
      void (async () => {
        // The user may have clicked "Start the Virtual Console" in either the
        // console page or the management pane; both park the session in their
        // own sessionStorage.
        const panes = [wc];
        if (this.webView && !this.webView.webContents.isDestroyed()) panes.unshift(this.webView.webContents);
        let base = '';
        let session = { vcsid: '', key2: '', ip: '', port: '' };
        for (const pane of panes) {
          const url = pane.getURL().split('#')[0];
          if (!/\/restgui\//i.test(url)) continue;
          const found = await this.readClassicDellSession(pane);
          if (found.vcsid && found.key2) {
            base = url;
            session = found;
            break;
          }
        }
        if (!base) return;
        if (!session.vcsid || !session.key2) return;
        if (session.vcsid === this.dellWatchSeen) return;
        this.dellWatchSeen = session.vcsid;
        // Adopted from the management pane: put the console back on screen
        // and let the shell drop its "web" toggle state.
        if (this.webOpen) {
          this.webOpen = false;
          if (this.lastBounds) this.setVisible(this.visible, this.lastBounds);
          this.hooks.onUpdate(this);
        }
        const scheme = this.device.scheme === 'http' ? 'ws' : 'wss';
        const host = session.ip || this.device.host;
        const port =
          session.port || (this.device.port && this.device.port !== 443 ? String(this.device.port) : '');
        const wsUrl = `${scheme}://${host}${port ? ':' + port : ''}/vnc/vconsole?vck=${session.vcsid}`;
        await this.openDellBridge(base, wsUrl, session.key2).catch(() => undefined);
      })().catch(() => undefined);
    }, 1200);
  }

  private stopDellSessionWatch(): void {
    if (this.dellWatch) clearInterval(this.dellWatch);
    this.dellWatch = undefined;
  }

  private async startDellWebConsole(): Promise<boolean> {
    if (!this.vnc) return false;
    this.dellPopup = null;
    const wc = this.view.webContents;
    try {
      const current = wc.getURL();
      const base = current.split('#')[0];
      // iDRAC 9 7.x rewrites the address bar to /restgui/ as soon as its SPA
      // boots, dropping the ?<token> query; match the path, not the query.
      if (!/\/restgui\//i.test(base)) return false;
      const urlToken = /[?&]([a-f0-9]{16,})/i.exec(base)?.[1] || '';
      let token = urlToken;
      // The SPA writes its auth data a moment after the login form disappears.
      // A slow first read used to send every open down the full-reload path, so
      // give a loaded BMC up to ~3 s before falling back to the classic flow.
      for (let i = 0; !token && i < 20; i += 1) {
        token = await this.readDellXsrfToken(wc);
        if (!token) await sleep(150);
      }
      debugSession({ event: 'dell-token', id: this.id, fromUrl: !!urlToken, len: token.length });
      if (!token) return false;
      // The legacy &vconsole auto-launch expects the token as the first query
      // parameter; rebuild it when the SPA has already stripped it.
      const launchBase = base.includes('?')
        ? base
        : `${base.replace(/index\.html$/i, '').replace(/\/?$/, '/')}index.html?${token}`;
      const target = `${launchBase}&vconsole`;

      // Fast path: ask the API directly with the page's XSRF token instead of
      // reloading the whole &vconsole SPA just to make it call this endpoint.
      if (token) {
        const direct = await this.launchDellDirect(wc, token);
        debugSession({
          event: 'dell-launch',
          id: this.id,
          len: direct.length,
          vcsid: direct.includes('VCSID='),
        });
        if (direct.includes('VCSID=')) {
          const loc = JSON.parse(direct).Location as string;
          const qs = new URL(loc).searchParams;
          if (qs.get('VCSID') && qs.get('VCSID2')) {
            return this.openDellBridge(base, this.dellConsoleWsUrl(qs), qs.get('VCSID2') || '');
          }
        }
        const trimmed = direct.trim();
        if (trimmed) {
          // The launch answered with an error: most often a console left open
          // by an earlier attempt or by a colleague. Clear it once and retry
          // instead of reloading the SPA for ten seconds.
          let message = trimmed.slice(0, 200);
          try {
            const parsed = JSON.parse(trimmed) as { error?: { message?: string }; Message?: string };
            message = parsed.error?.message || parsed.Message || message;
          } catch {
            /* plain text */
          }
          debugSession({ event: 'dell-launch-error', id: this.id, message });
          if (!this.limitRetried) {
            this.limitRetried = true;
            const cleanup = await clearDellSessions(this.device, this.password);
            debugSession({ event: 'dell-clear', id: this.id, ...cleanup });
            if (cleanup.ok) {
              const again = await this.launchDellDirect(wc, token);
              if (again.includes('VCSID=')) {
                const loc = JSON.parse(again).Location as string;
                const qs = new URL(loc).searchParams;
                if (qs.get('VCSID') && qs.get('VCSID2')) {
                  return this.openDellBridge(base, this.dellConsoleWsUrl(qs), qs.get('VCSID2') || '');
                }
              }
            }
          }
          this.detail = `虚拟控制台不可用：${message}`;
          this.setState('manual', this.detail);
          return false;
        }
      }

      // iDRAC 7/8/9 6.x classic UI has no XSRF token in storage; it mints the
      // session through the page itself and parks it in sessionStorage.
      if (!token) {
        if (!(await this.isClassicRestgui(wc))) {
          debugSession({ event: 'dell-no-token', id: this.id, classic: false });
          return false;
        }
        if (await this.connectClassicDellConsole(base)) return true;
        this.detail =
          '虚拟控制台未启动：请确认 Enterprise 许可有效、没有其它会话占用，然后点击「Start the Virtual Console」，控制台会自动出现在这里';
        this.setState('manual', this.detail);
        return false;
      }

      const hook = `(() => {
        window.__loc = null;
        const O = XMLHttpRequest.prototype.open;
        const S = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function (m, u) { this.__u = String(u); return O.apply(this, arguments); };
        XMLHttpRequest.prototype.send = function () {
          const x = this;
          this.addEventListener('load', function () {
            try { if (/server\\/vconsole/.test(x.__u)) window.__loc = x.responseText; } catch (e) {}
          });
          return S.apply(this, arguments);
        };
      })();`;
      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('Page.enable');
      await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: hook });
      await this.load(target);

      let raw: string | null = null;
      for (let i = 0; i < 40; i++) {
        raw = await this.run<string | null>('window.__loc || null', 1200);
        if (raw || this.dellPopup) break;
        await sleep(250);
      }
      if (this.dellPopup) {
        const popup = this.dellPopup;
        await this.load(popup);
        await this.decorateFrame();
        this.canvas = undefined;
        this.setState('ready', 'Web 控制台');
        this.startHealth();
        return true;
      }
      if (!raw) return false;
      const loc = JSON.parse(raw).Location as string;
      const qs = new URL(loc).searchParams;
      const vcsid = qs.get('VCSID') || '';
      const key2 = qs.get('VCSID2') || '';
      if (!vcsid || !key2) return false;

      const cookies = await wc.session.cookies.get({ url: base });
      const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      const wsUrl = this.dellConsoleWsUrl(qs);
      const url = this.withBackdrop(this.vnc.viewerUrlForWebSocket(wsUrl, cookie, key2));
      this.vncActive = true;
      this.hiddenBounds = { x: 0, y: 0, width: 1024, height: 768 };
      this.view.setBounds(this.hiddenBounds);
      this.view.setVisible(false);
      this.lastBounds = this.hiddenBounds;
      await this.load(url);
      this.canvas = undefined;
      if ((await this.waitForVncState(20000)) === 'connected') {
        this.setState('ready', 'Web 控制台');
        this.startHealth();
        return true;
      }
      const reason = await this.run<string>('document.body?.dataset.error || ""', 1000).catch(() => '');
      this.detail = reason ? `控制台连接失败：${reason}` : '连接 iDRAC 控制台超时';
      this.setState('manual', this.detail);
      return false;
    } catch (err) {
      debugSession({
        event: 'dell-web-error',
        id: this.id,
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private async connectVnc(port: number, password: string): Promise<boolean> {
    if (!this.vnc) return false;
    const url = this.withBackdrop(this.vnc.viewerUrl(this.device.host, port, password));
    this.vncActive = true;
    this.hiddenBounds = { x: 0, y: 0, width: 1024, height: 768 };
    this.view.setBounds(this.hiddenBounds);
    this.view.setVisible(false);
    this.lastBounds = this.hiddenBounds;
    await this.load(url);
    return (await this.waitForVncState(15000)) === 'connected';
  }

  /** Resolve as soon as novnc reports connected/error, without round trips. */
  private async waitForVncState(timeoutMs = 20000): Promise<string> {
    const result = await this.run<string>(
      `new Promise((resolve) => {
         const t0 = Date.now();
         const tick = () => {
           const s = (document.body && document.body.dataset.state) || '';
           if (s === 'connected' || s === 'error' || Date.now() - t0 >= ${timeoutMs}) resolve(s || 'timeout');
           else setTimeout(tick, 50);
         };
         tick();
       })`,
      timeoutMs + 1000,
    );
    return String(result || 'timeout');
  }

  private async enableHuaweiVncViaPage(
    vncPassword: string,
    loginPassword: string,
  ): Promise<{ ok: boolean; port: number; message: string }> {
    const pwd = JSON.stringify(vncPassword);
    await this.run(`location.hash = '#/navigate/service/vnc'; true`, 2000);
    for (let i = 0; i < 20; i++) {
      const ready = await this.run<boolean>(
        `!!document.querySelector('#vncEnable_awrapper') || !!document.querySelector('#vncPassword')`,
        1500,
      );
      if (ready) break;
      if (i === 6) {
        await this.run(
          `(() => { const a = [...document.querySelectorAll('a,li,span,div')].find((x) => /^VNC$/i.test(((x.innerText || '') + '').trim())); if (a) a.click(); return true; })()`,
          1500,
        );
      }
      await sleep(500);
    }

    const toggle = await this.run<string>(
      `(() => {
        const sw = document.querySelector('#vncEnable_awrapper');
        if (!sw) return 'no-switch';
        if (/off/.test(String(sw.className))) { sw.click(); return 'toggled'; }
        return 'already-on';
      })()`,
      3000,
    );
    await sleep(700);

    const filled = await this.run<string>(
      `(() => {
        const setVal = (el, v) => {
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          set.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        };
        const p1 = document.querySelector('#vncPassword');
        const p2 = document.querySelector('#vncPwdConfirm');
        if (!p1 || !p2) return 'no-password-fields';
        setVal(p1, ${pwd});
        setVal(p2, ${pwd});
        return 'filled';
      })()`,
      3000,
    );
    await sleep(700);

    const saved = await this.run<string>(
      `(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => /^save$/i.test((b.innerText || '').trim()));
        if (!btn) return 'no-save';
        if (btn.disabled) return 'save-disabled';
        btn.click();
        return 'saved';
      })()`,
      3000,
    );
    await sleep(1500);
    const loginPwd = JSON.stringify(loginPassword);
    const confirmed = await this.run<string>(
      `(() => {
        const setVal = (el, v) => {
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          set.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        };
        const inputs = [...document.querySelectorAll('input')].filter(
          (i) => i.offsetParent && /password/i.test(i.type + ' ' + i.className) && i.id !== 'vncPassword' && i.id !== 'vncPwdConfirm',
        );
        const input = inputs[inputs.length - 1];
        if (input) setVal(input, ${loginPwd});
        const ok = [...document.querySelectorAll('button')].find((b) => /^ok$/i.test((b.innerText || '').trim()));
        if (!ok) return input ? 'no-ok' : 'no-dialog';
        ok.click();
        return 'confirmed';
      })()`,
      4000,
    );

    if (saved !== 'saved') {
      const route = await this.run<string>('location.hash || location.pathname', 1500);
      const dom = await this.run<VncDomInfo>(
        `(() => ({ text: (document.body.innerText || '').slice(0, 220), inputs: [...document.querySelectorAll('input')].map((i) => i.id).slice(0, 12), switches: [...document.querySelectorAll('a.ti3-switch')].map((a) => ({ id: a.id, cls: a.className })) }))()`,
        2500,
      );
      debugSession({ event: 'vnc-dom', id: this.id, dom });
      return {
        ok: false,
        port: 5900,
        message: `VNC 页面操作失败（页面 ${route || '?'}，开关 ${toggle || '?'}，密码框 ${filled || '?'}，保存 ${saved || '?'}，确认 ${confirmed || '?'}）`,
      };
    }
    return this.waitTcp(5900);
  }

  private async waitTcp(port: number): Promise<{ ok: boolean; port: number; message: string }> {
    for (let i = 0; i < 25; i++) {
      if (await tcpOpen(this.device.host, port, 1500)) return { ok: true, port, message: '已启用 VNC' };
      await sleep(700);
    }
    return { ok: false, port, message: `VNC 已配置但端口 ${port} 未监听` };
  }

  /**
   * Vendor security notices show up late and sometimes in a frame, so keep
   * clicking "later" for a while instead of trying three times after login.
   */
  private async dismissPostLogin(): Promise<void> {
    const deadline = Date.now() + 45_000;
    let quiet = 0;
    // Once a VNC console takes over the view there is no dashboard left to
    // clean up, so the background pass can stop early.
    while (Date.now() < deadline && !this.disposed && !this.vncActive) {
      let clicked: string | null = null;
      let frames: Electron.WebFrameMain[] = [];
      try {
        frames = [...this.view.webContents.mainFrame.framesInSubtree];
      } catch {
        frames = [this.view.webContents.mainFrame];
      }
      for (const frame of frames) {
        try {
          const hit = await frame.executeJavaScript(dismissPostLoginScript(), true);
          if (hit) {
            clicked = String(hit);
            break;
          }
        } catch {
          /* frame may be gone */
        }
      }
      if (clicked) {
        debugSession({ event: 'dismiss-notice', id: this.id, label: clicked });
        quiet = 0;
        await sleep(500);
        continue;
      }
      quiet += 1;
      // Nothing for ~12 s: the notice is not coming (or was already handled).
      if (quiet >= 6) return;
      await sleep(1500);
    }
  }

  private async kvmLimitReached(): Promise<boolean> {
    return Boolean(await this.run<boolean>(kvmLimitScript(), 2500));
  }

  /** Huawei/xFusion: drop existing web/KVM sessions so a new console can attach. */
  private async kickHuaweiSessions(): Promise<boolean> {
    if (this.device.vendor === 'dell') return false;
    try {
      const origin = `${this.device.scheme}://${this.device.host}:${this.device.port}`;
      const client = new RedfishClient(origin, this.device.username, this.password);
      const col = await client.getJson<RedfishCollection>('/redfish/v1/SessionService/Sessions');
      let removed = 0;
      for (const member of col?.Members ?? []) {
        const path = member?.['@odata.id'];
        if (typeof path !== 'string') continue;
        const res = await client.raw('DELETE', path);
        if (res.status < 400) removed += 1;
      }
      return removed > 0;
    } catch {
      return false;
    }
  }

  private async kickAndRetryKvm(): Promise<boolean> {
    if (this.limitRetried) return false;
    this.limitRetried = true;
    this.detail = 'KVM 会话数已满，正在清理旧会话…';
    this.hooks.onUpdate(this);
    const kicked = await this.kickHuaweiSessions();
    if (!kicked) return false;
    this.detail = '已清理旧会话，正在重新登录…';
    this.hooks.onUpdate(this);
    await this.load(this.baseUrl());
    await sleep(1200);
    await this.autoLogin();
    await sleep(800);
    return this.openKvm();
  }

  /**
   * iBMC/xFusion: always enter the HTML5 console. The home page's console menu
   * lists Java before HTML5 on some firmware, so it is never clicked; the
   * injected script only picks an HTML5 entry and verifies the canvas.
   */
  private async openIbmcConsole(): Promise<boolean> {
    const res = await this.run<Html5Probe>(ibmcHtml5Script(), 34000);
    if (res?.ok) return true;

    if (res?.reason === 'login') {
      this.setState('manual', '登录状态已失效，请手动登录后重试');
      this.watchManualLogin();
      return false;
    }
    if (res?.reason === 'busy' || (await this.kvmLimitReached())) {
      if (await this.kickAndRetryKvm()) return true;
      this.detail = 'KVM 会话数已满，自动清理失败：请在 iBMC「用户与安全 → 在线用户」注销旧会话后重连';
      this.setState('manual', this.detail);
      return false;
    }
    if (res?.reason === 'no-h5') {
      this.setState('manual', '该 iBMC 未提供 HTML5 控制台（固件仅有 Java KVM）；请升级 iBMC 固件或改用连接页的 VNC');
      return false;
    }
    this.setState('manual', 'iBMC 控制台未启动，请检查 KVM 会话数后重试，或改用连接页的 VNC');
    return false;
  }

  /** iBMC and xFusion iBMC share a UI; match the configured vendor or page title. */
  private looksLikeIbmc(title: string): boolean {
    return this.device.vendor === 'huawei' ||
      this.device.vendor === 'xfusion' ||
      /ibmc|huawei|xfusion|超聚变/i.test(title);
  }

  /** A Java console download means the HTML5 entry was skipped; switch back once. */
  private async recoverFromJavaKvm(): Promise<void> {
    if (this.disposed || this.state === 'ready' || this.vncActive) return;
    if (this.jnlpRecovered) {
      this.setState('manual', 'Java KVM（kvm.jnlp）已被拦截；请升级 iBMC 固件或改用连接页的 VNC');
      return;
    }
    this.jnlpRecovered = true;
    const probe = await this.run<LoginProbe>(probeScript(), 2500);
    if (!this.looksLikeIbmc(String(probe?.title || ''))) {
      this.setState('manual', '该管理页只提供 Java KVM（kvm.jnlp），已阻止下载；请使用 HTML5 控制台或连接页的 VNC');
      return;
    }
    this.detail = '已拦截 Java 控制台（kvm.jnlp），正在切换到 HTML5 控制台…';
    this.hooks.onUpdate(this);
    if (await this.openIbmcConsole()) await this.waitForFrame();
  }

  /** Returns true when a console surface is expected to be present. */
  private async openKvm(): Promise<boolean> {
    if (this.device.kvmUrl) {
      await this.load(this.device.kvmUrl);
      return true;
    }

    const probe = await this.run<LoginProbe>(probeScript(), 4000);
    const title = String(probe?.title || '');
    // Huawei renames its BMC UI per generation; the title check keeps a device
    // added as "通用" on the HTML5 path instead of the Java one.
    if (this.looksLikeIbmc(title)) return this.openIbmcConsole();

    // Generic: click a console entry, in any frame. The dashboard is an SPA and
    // may still be rendering right after login, so poll for a while.
    // Frames are probed concurrently: a vendor dashboard can split the console
    // entry across several iframes, and serial probing multiplied the wait.
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (DEBUG_TRACE) {
        const page = await this.frameExec<Record<string, unknown>>(
          this.view.webContents.mainFrame,
          `(() => ({
            href: location.href,
            title: document.title,
            quick: Boolean(document.getElementById('id_ql_kvm') || document.getElementById('h5kvm')),
            pw: document.querySelectorAll('input[type=password]').length,
            text: (document.body && document.body.innerText || '').slice(0, 200)
          }))()`,
          3000,
        );
        debugSession({ event: 'open-kvm-probe', id: this.id, page });
      }
      const started = await Promise.all(
        this.framesInPage().map((frame) => this.frameExec<ClickResult>(frame, startConsoleScript(), 4000)),
      );
      if (started.some((r) => r?.ok)) {
        for (let k = 0; k < 20 && !this.external; k++) await sleep(500);
        if (this.external) return true;
      }
      const clicked = await Promise.all(
        this.framesInPage().map((frame) => this.frameExec<ClickResult>(frame, launchKvmScript(), 9000)),
      );
      if (clicked.some((r) => r?.ok)) {
        await sleep(1500);
        // iDRAC-style UIs need a second click on "Start/Launch ...".
        await Promise.all(
          this.framesInPage().map((frame) => this.frameExec<ClickResult>(frame, launchConsoleScript(), 4000)),
        );
        return true;
      }
      await sleep(1000);
    }
    const license = this.device.license;
    this.detail =
      license && license.state !== 'ok' && license.note
        ? `KVM 入口未找到：${license.note}`
        : '未找到 KVM 入口，请手动点击，或在连接里填写 KVM 地址';
    this.setState('manual', this.detail);
    return false;
  }

  /** After a manual web login, go straight to the HTML5 console instead of clicking iBMC's Java/KVM entry. */
  private watchManualLogin(): void {
    if (this.manualTimer) clearInterval(this.manualTimer);
    this.manualTimer = setInterval(async () => {
      if (this.disposed || this.state !== 'manual') {
        if (this.manualTimer) clearInterval(this.manualTimer);
        this.manualTimer = undefined;
        return;
      }
      const url = this.view.webContents.getURL();
      if (!url || /\/login|#\/login/i.test(url)) return;
      const stillLogin = await this.run<boolean>(
        `(() => [...document.querySelectorAll('input[type=password]')].some((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        }))()`,
        1200,
      ).catch(() => false);
      if (stillLogin) return;
      // A login page whose form has not rendered yet is not a logged-in page.
      const page = await this.run<LoginPageState>(loginPageStateScript(), 2000);
      if (page?.looksLogin) return;
      if (this.manualTimer) clearInterval(this.manualTimer);
      this.manualTimer = undefined;
      this.setState('kvm', '检测到登录成功，正在打开控制台');
      if (await this.openKvm()) await this.waitForFrame();
    }, 2000);
  }

  /** The console runs in the embedded viewer view: wait for its KVM surface. */
  private async waitForViewerFrame(): Promise<void> {
    const viewer = this.viewer;
    if (!viewer || viewer.webContents.isDestroyed()) {
      this.setState('manual', '内嵌控制台视图不可用，可重新打开');
      return;
    }
    for (let i = 0; i < 40; i++) {
      if (this.disposed || !this.viewerActive) return;
      const probe = await this.frameExec<FrameProbe>(viewer.webContents.mainFrame, frameProbeScript(), 4000);
      if (probe?.ok) {
        this.canvas = { w: Number(probe.w), h: Number(probe.h) };
        this.viewerReady = true;
        this.viewerReadyDetail = `HTML5 控制台（内嵌） ${probe.w}×${probe.h}`;
        this.setState('ready', this.viewerReadyDetail);
        const rect = this.lastRect ?? this.lastBounds;
        if (rect) this.scheduleFit(rect, true);
        return;
      }
      await sleep(600);
    }
    this.setState('manual', '内嵌控制台未渲染出画面，可重新打开');
  }

  private async waitForFrame(): Promise<void> {
    if (this.external) {
      // Console runs in its own window (e.g. AMI MegaRAC viewer.html).
      this.setState('ready', 'HTML5 控制台已在新窗口打开');
      return;
    }
    if (this.viewerActive) {
      await this.waitForViewerFrame();
      return;
    }
    for (let i = 0; i < 45; i++) {
      // The vendor may have opened its console popup while we were waiting.
      if (this.external) {
        this.setState('ready', 'HTML5 控制台已在新窗口打开');
        return;
      }
      // ...or it handed the popup to the embedded viewer after we got here.
      if (this.viewerActive) {
        await this.waitForViewerFrame();
        return;
      }
      // framesInPage() already includes the top frame, so probe each once, in parallel.
      const probes = await Promise.all(
        this.framesInPage().map((f) => this.frameExec<FrameProbe>(f, frameProbeScript(), 4000)),
      );
      const frame = probes.find((p) => p?.ok);
      if (frame && frame.ok) {
        this.canvas = { w: Number(frame.w), h: Number(frame.h) };
        this.setState('ready', `${frame.w}×${frame.h}`);
        // Firmware often raises its password-risk notice only once the
        // console is up, so look again now that the page settled.
        void this.dismissPostLogin();
        return;
      }
      await sleep(600);
    }
    if (await this.kvmLimitReached()) {
      if (this.device.vendor !== 'dell' && (await this.kickAndRetryKvm())) {
        await this.waitForFrame();
        return;
      }
      this.detail = 'KVM 会话数已满，自动清理失败：请在 iBMC「用户与安全 → 在线用户」注销旧会话后重连';
      this.setState('manual', this.detail);
      return;
    }
    const lic = this.device.license;
    this.setState(
      'manual',
      lic && lic.state !== 'ok' && this.device.vendor === 'dell'
        ? `虚拟控制台不可用：${lic.note}`
        : '未检测到画面信号，但页面已打开，可直接操作',
    );
  }

  private startHealth(): void {
    this.stopHealth();
    void this.learnIdentity();
    this.healthTimer = setInterval(() => void this.healthCheck(), 12000);
    this.startHealthPoll();
  }

  /** Machine health straight from the BMC: one Redfish read every few seconds. */
  private startHealthPoll(): void {
    if (this.healthPollTimer) return;
    void this.pollMachineHealth();
    this.healthPollTimer = setInterval(() => void this.pollMachineHealth(), 4000);
  }

  private stopHealthPoll(): void {
    if (this.healthPollTimer) clearInterval(this.healthPollTimer);
    this.healthPollTimer = undefined;
  }

  private async pollMachineHealth(): Promise<void> {
    if (this.disposed) return;
    try {
      const client = this.redfishClient();
      if (!this.healthSystemPath) {
        // Discovery is several requests; only the first poll pays for it.
        this.healthSystemPath = (await client.discover()).system ?? null;
        if (!this.healthSystemPath) return;
      }
      const system = await client.getJson<Record<string, unknown>>(this.healthSystemPath);
      const reading = healthFromSystem(system);
      if (reading.state === this.healthState && reading.note === this.healthNote) return;
      this.healthState = reading.state;
      this.healthNote = reading.note;
      this.hooks.onUpdate(this);
    } catch {
      if (this.healthState === 'unknown') return;
      this.healthState = 'unknown';
      this.healthNote = 'BMC 未返回健康状态';
      this.hooks.onUpdate(this);
    }
  }

  private redfishClient(): RedfishClient {
    if (!this.healthClient) {
      this.healthClient = new RedfishClient(
        `${this.device.scheme}://${this.device.host}:${this.device.port}`,
        this.device.username,
        this.password,
      );
    }
    return this.healthClient;
  }

  /** Read model/SN from Redfish once the console is up, so future scans show the real model. */
  private async learnIdentity(): Promise<void> {
    if (this.identityLearned || this.disposed) return;
    this.identityLearned = true;
    let model = '';
    let serial = '';
    if (this.device.vendor === 'dell') {
      try {
        const info = await this.run<IbmcInfo>(
          `fetch('/sysmgmt/2015/bmc/info').then(r => r.json()).catch(() => null)`,
          3000,
        );
        const attrs = info?.Attributes ?? {};
        model = attrs.SystemModelName ? String(attrs.SystemModelName) : '';
        const title = String(attrs.GUITitleBar || '');
        const m = /^iDRAC-(.+)$/i.exec(title);
        if (m) serial = m[1];
      } catch {
        /* optional */
      }
    }
    try {
      const client = new RedfishClient(
        `${this.device.scheme}://${this.device.host}:${this.device.port}`,
        this.device.username,
        this.password,
      );
      const targets = await client.discover();
      if (targets.system) {
        interface DellSystemInfo {
          Model?: string;
          SerialNumber?: string;
          Oem?: { Dell?: { DellSystem?: { ChassisServiceTag?: string; ServiceTag?: string } } };
        }
        const sys = await client.getJson<DellSystemInfo>(targets.system);
        const known = serverModel(sys);
        if (known && !model) model = known;
        const tag = String(
          sys?.Oem?.Dell?.DellSystem?.ChassisServiceTag ||
          sys?.Oem?.Dell?.DellSystem?.ServiceTag ||
          '',
        );
        if (tag) serial = tag;
        else if (!serial && sys?.SerialNumber) serial = String(sys.SerialNumber);
      }
    } catch {
      /* identity is best effort */
    }
    if (model) this.device.model = model;
    if (serial) this.device.serial = serial;
    if (model || serial) this.hooks.onMeta?.(this.id, { model, serial });
  }

  private stopHealth(): void {
    this.stopHealthPoll();
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = undefined;
  }

  private async healthCheck(): Promise<void> {
    if (this.running || this.disposed) return;
    if (this.state === 'manual') {
      // User logged in by hand. Do NOT re-run the stored credentials here:
      // they are exactly what failed, and another attempt may lock the account.
      if (this.running || !this.detail.includes('登录')) return;
      if (await this.hasPasswordAnywhere()) return;
      this.running = true;
      try {
        this.setState('kvm', '检测到已登录，正在进入 KVM');
        await this.openKvm();
        await this.waitForFrame();
      } finally {
        this.running = false;
        this.startHealth();
      }
      return;
    }
    if (this.state !== 'ready') return;
    // A bridged console (noVNC) reports its own state; the page-level health
    // probe does not apply to it. Re-mint the session when the socket drops
    // (BMC restart, idle timeout, someone else taking the console).
    if (this.vncActive) {
      const st = await this.run<string>('document.body?.dataset.state || ""', 2000).catch(() => '');
      if (st === 'error' || st === 'disconnected') {
        const now = Date.now();
        if (now - this.consoleRetryAt > 10 * 60_000) this.consoleRetries = 0;
        this.consoleRetryAt = now;
        if (this.consoleRetries < 3) {
          this.consoleRetries += 1;
          this.detail = `控制台已断开，正在重连（${this.consoleRetries}/3）`;
          this.hooks.onUpdate(this);
          this.rebuild(this.detail);
        } else {
          this.setState('manual', '控制台已断开，且多次重连失败：请确认没有其它会话占用后点击重连');
        }
      }
      return;
    }
    const health = await this.run<HealthProbe>(healthScript(), 5000);
    if (!health) return;
    if (health.timeout) {
      await this.run(dismissDialogScript(), 3000);
      this.rebuild('会话超时，正在重新连接');
      return;
    }
    if (health.hasPassword) {
      this.rebuild('登录态丢失，正在重新登录');
    }
  }

  /**
   * The vendor console is usually laid out for a full window (1024/1920 wide).
   * Dropped into a 500px tile it overflows and shows a cropped corner, which is
   * unusable. Chromium's page zoom is the cheapest way to make the whole page
   * fit the tile; mouse coordinates keep working because the browser scales
   * them for us.
   */
  scheduleFit(rect: Rect, force = false): void {
    if (this.disposed) return;
    this.lastRect = rect;
    const resized =
      Math.abs(rect.width - this.lastFitW) >= 6 || Math.abs(rect.height - this.lastFitH) >= 6;
    if (!force && !resized) return;
    if (resized) this.fitMisses = 0;
    this.lastFitW = rect.width;
    this.lastFitH = rect.height;
    if (this.fitRetry) {
      clearTimeout(this.fitRetry);
      this.fitRetry = undefined;
    }
    if (this.fitTimer) clearTimeout(this.fitTimer);
    // Short debounce: a pane switch has to look right immediately.
    this.fitTimer = setTimeout(() => void this.applyFit(rect), 60);
  }

  private clearFitRetry(): void {
    if (this.fitRetry) {
      clearTimeout(this.fitRetry);
      this.fitRetry = undefined;
    }
    this.fitMisses = 0;
  }

  /** A console page can finish rendering after the first fit pass; try again. */
  private retryFit(rect: Rect): void {
    if (this.fitRetry || this.fitMisses >= 5) return;
    this.fitMisses += 1;
    this.fitRetry = setTimeout(() => {
      this.fitRetry = undefined;
      if (this.disposed || this.state !== 'ready' || this.vncActive) return;
      this.scheduleFit(rect, true);
    }, 1000);
  }

  /** Paint the console page's own body so letterbox bands follow the theme. */
  private async paintPageBackdrop(wc: Electron.WebContents): Promise<void> {
    if (wc.isDestroyed()) return;
    const bg = JSON.stringify(this.backdrop);
    await Promise.race([
      wc.executeJavaScript(
        `(() => {
          document.documentElement.style.setProperty('background', ${bg}, 'important');
          if (document.body) document.body.style.setProperty('background', ${bg}, 'important');
          return true;
        })()`,
        true,
      ),
      sleep(1500),
    ]).catch(() => undefined);
  }

  /**
   * Vendors like Dell ship their own light/dark switch in the management page;
   * drive it so the page follows the app's day/night mode. Pages without one
   * are left alone.
   */
  private syncVendorTheme(): void {
    const wc = this.webView?.webContents;
    if (!wc || wc.isDestroyed()) return;
    const wantLight = hexLuma(this.backdrop) > 140;
    const gen = ++this.themeSyncGen;
    const attempt = async (left: number): Promise<void> => {
      if (this.disposed || gen !== this.themeSyncGen) return;
      const res = await this.runIn<string>(wc, vendorThemeSyncScript(wantLight), 3000).catch(() => null);
      if (res) {
        debugSession({ event: 'vendor-theme', id: this.id, want: wantLight ? 'light' : 'dark', result: res });
        return;
      }
      // SPAs render their header late; a page without theme support never
      // reports a switch and the retries simply run out.
      if (left > 0) setTimeout(() => void attempt(left - 1), 1500);
    };
    void attempt(5);
  }

  /** Rounded pane frame injected into the embedded page (views cannot clip natively). */
  private async decorateFrame(): Promise<void> {
    if (this.disposed) return;
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      await Promise.race([
        wc.insertCSS(`
        #__kvm_frame_border {
          position: fixed; inset: 0; border-radius: 10px; pointer-events: none;
          box-shadow: inset 0 0 0 1px rgba(128, 136, 145, 0.55);
          z-index: 2147483647;
        }
        /* Fill the square slivers outside the rounded frame with the console
           colour so the native view's corners don't show a white wedge. */
        #__kvm_corners {
          position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;
          background:
            radial-gradient(circle at 100% 100%, transparent 10px, var(--kvm-corner, #07090f) 10px) top left / 10px 10px no-repeat,
            radial-gradient(circle at 0 100%, transparent 10px, var(--kvm-corner, #07090f) 10px) top right / 10px 10px no-repeat,
            radial-gradient(circle at 100% 0, transparent 10px, var(--kvm-corner, #07090f) 10px) bottom left / 10px 10px no-repeat,
            radial-gradient(circle at 0 0, transparent 10px, var(--kvm-corner, #07090f) 10px) bottom right / 10px 10px no-repeat;
        }
      `),
        sleep(2000),
      ]);
      await this.viewExec(
        `(() => {
          const root = document.body || document.documentElement;
          let el = document.getElementById('__kvm_frame_border');
          if (!el) {
            el = document.createElement('div');
            el.id = '__kvm_frame_border';
            root.appendChild(el);
          }
          document.documentElement.style.setProperty('--kvm-corner', ${JSON.stringify(frameBackdrop)});
          if (!document.getElementById('__kvm_corners')) {
            const cs = document.createElement('div');
            cs.id = '__kvm_corners';
            root.appendChild(cs);
          }
          return true;
        })()`,
        2500,
      );
    } catch {
      /* page may forbid injection */
    }
  }

  /**
   * Contain-fit the embedded viewer's canvas: the whole framebuffer stays
   * visible at the largest size that fits the pane, aspect ratio untouched.
   */
  /**
   * Show only the console picture inside the pane, for every vendor.
   *
   * Vendor consoles are full admin pages (toolbars, hot-key menus, status
   * bars); in a pane that chrome eats the tile. Walking up from the
   * framebuffer element and hiding every sibling leaves just the picture,
   * which is then contain-scaled into the pane: aspect ratio untouched, top
   * edge aligned to the pane, leftover width kept as plain white margins and
   * any excess height clipped at the bottom.
   */
  /**
   * Embedded vendor viewer: page zoom instead of a CSS scale, because these
   * viewers compute the pointer position from the canvas rect.
   */
  private async fitEmbeddedViewer(rect: Rect, quiet = false): Promise<boolean> {
    const viewer = this.viewer;
    if (!viewer || viewer.webContents.isDestroyed()) return false;
    const wc = viewer.webContents;
    const measured = await this.frameExec<{ nw: number; nh: number; cw: number; ch: number }>(
      wc.mainFrame,
      `window.__kvmBackdrop = ${JSON.stringify(this.backdrop)};\n${VIEWER_PICTURE_MEASURE}`,
      4000,
    );
    if (!measured) return false;
    let size = measured;
    let zoom = 1;
    try {
      zoom = wc.getZoomFactor();
    } catch {
      return false;
    }
    const startZoom = zoom;
    // The viewer re-sizes its framebuffer when the viewport changes, so the
    // zoom has to be solved again until it settles (usually two passes).
    for (let pass = 0; pass < 4; pass++) {
      const k = fitScale(size.nw, size.nh, rect.width, rect.height);
      // Floor, not round: half a percent of overflow crops the guest's
      // bottom edge, while a margin is invisible on the themed backdrop.
      const next = Math.max(0.15, Math.min(1.5, Math.floor(k * 100) / 100));
      if (Math.abs(next - zoom) < 0.01) break;
      try {
        wc.setZoomFactor(next);
      } catch {
        return false;
      }
      zoom = next;
      await sleep(120);
      const again = await this.frameExec<{ nw: number; nh: number; cw: number; ch: number }>(
        wc.mainFrame,
        `window.__kvmBackdrop = ${JSON.stringify(this.backdrop)};\n${VIEWER_PICTURE_MEASURE}`,
        4000,
      );
      if (!again) break;
      size = again;
    }
    const centred = await this.frameExec<{ dx: number; dy: number; w: number; h: number }>(
      wc.mainFrame,
      VIEWER_PICTURE_CENTER,
      3000,
    );
    if (!centred) return false;
    if (!quiet || Math.abs(zoom - startZoom) > 0.005) {
      debugSession({ event: 'fit-picture', id: this.id, viewer: true, zoom, ...size, ...centred });
    }
    return true;
  }

  private async fitConsolePicture(rect?: Rect): Promise<boolean> {
    const wc = this.activeContents();
    if (wc.isDestroyed()) return false;
    if (this.viewerActive && rect) return this.fitEmbeddedViewer(rect);
    let zoomed = false;
    try {
      if (Math.abs(wc.getZoomFactor() - 1) > 0.001) {
        wc.setZoomFactor(1);
        zoomed = true;
      }
    } catch (err) {
      debugSession({ event: 'fit-picture-error', id: this.id, step: 'zoom', message: String(err) });
      return false;
    }
    // Only a real zoom change needs the page to settle before measuring.
    if (zoomed) await sleep(30);
    let frames: Electron.WebFrameMain[] = [];
    try {
      frames = [...wc.mainFrame.framesInSubtree];
    } catch (err) {
      debugSession({ event: 'fit-picture-error', id: this.id, step: 'frames', message: String(err) });
      frames = [wc.mainFrame];
    }

    // The framebuffer can sit in a vendor iframe, so try each frame.
    for (const frame of frames) {
      const res = await this.frameExec<{ nw: number; nh: number; w: number; h: number; k: number }>(
        frame,
        `window.__kvmBackdrop = ${JSON.stringify(this.backdrop)};\n${CONSOLE_PICTURE_SCRIPT}`,
        4000,
      );
      if (res) {
        debugSession({ event: 'fit-picture', id: this.id, viewer: this.viewerActive, ...res });
        return true;
      }
    }
    return false;
  }

  private async applyFit(rect: Rect): Promise<void> {
    if (this.disposed || this.vncActive) return;
    if (rect.width < 120 || rect.height < 80) return;
    const wc = this.activeContents();
    if (wc.isDestroyed()) return;
    // Once the console is live, show the picture alone instead of the vendor
    // page; page zoom would keep its chrome and scrollbars in the pane.
    if (this.state === 'ready') {
      // Vendor console pages ship a white body. Painting it with the theme
      // colour first keeps the leftover bands dark even when the framebuffer
      // lives in an iframe or has not rendered yet.
      await this.paintPageBackdrop(wc);
      let fitted = false;
      try {
        fitted = await this.fitConsolePicture(rect);
      } catch (err) {
        debugSession({ event: 'apply-fit-error', id: this.id, message: String(err) });
      }
      if (fitted) {
        this.clearFitRetry();
        return;
      }
      this.retryFit(rect);
    }

    try {
      wc.setZoomFactor(1);
    } catch {
      return;
    }
    await sleep(40);

    const exec = async <T>(code: string, timeoutMs = 3000): Promise<T | null> => {
      try {
        return await Promise.race<T | null>([
          wc.executeJavaScript(code, true) as Promise<T>,
          sleep(timeoutMs).then(() => null),
        ]);
      } catch {
        return null;
      }
    };

    const info = await exec<{
      cw: number;
      ch: number;
      top: number;
      sw: number;
      sh: number;
    }>(
      `(() => {
        const c = document.querySelector('canvas');
        if (c) {
          c.style.position = '';
          c.style.left = '';
          c.style.top = '';
          c.style.width = '';
          c.style.height = '';
          c.style.maxWidth = '';
          c.style.maxHeight = '';
          c.style.zIndex = '';
          c.style.background = '';
        }
        for (const id of ['__kvm_canvas_fit', '__kvm_cover_fit', '__kvm_fit_style']) {
          const node = document.getElementById(id);
          if (node) node.remove();
        }
        const r = c ? c.getBoundingClientRect() : null;
        const de = document.documentElement;
        const b = document.body;
        return {
          cw: r ? Math.round(r.width) : 0,
          ch: r ? Math.round(r.height) : 0,
          top: r ? Math.max(0, Math.round(r.top)) : 0,
          sw: Math.max(de ? de.scrollWidth : 0, b ? b.scrollWidth : 0),
          sh: Math.max(de ? de.scrollHeight : 0, b ? b.scrollHeight : 0)
        };
      })()`,
    );
    if (!info) return;

    let zoom: number;
    if (info.cw > 2 && info.ch > 2) {
      // Contain: show the whole console, preserving aspect ratio.
      zoom = fitScale(info.cw, info.top + info.ch, rect.width, rect.height);
    } else if (info.sw > 2 && info.sh > 2) {
      zoom = fitScale(info.sw, info.sh, rect.width, rect.height);
    } else {
      return;
    }
    zoom = Math.max(0.15, Math.min(1.5, Math.round(zoom * 100) / 100));
    try {
      wc.setZoomFactor(zoom);
    } catch {
      /* ignore */
    }
    await sleep(40);
    await exec(
      `(() => {
        const c = document.querySelector('canvas');
        if (c) c.scrollIntoView({ block: 'center', inline: 'center' });
        return true;
      })()`,
      2000,
    );
  }

  patchDevice(patch: Partial<Device>): void {
    Object.assign(this.device, patch);
    if (patch.license && this.state === 'manual' && this.device.vendor === 'dell') {
      this.detail =
        patch.license.state === 'ok'
          ? '许可已就绪，正在重新进入 KVM'
          : `虚拟控制台不可用：${patch.license.note}`;
    }
    this.hooks.onUpdate(this);
  }

  /** Grid keyboard selection highlight, injected above the unmodified vendor page. */
  /**
   * 刷新 on the management page: kill the old web pane outright (view, cookies,
   * login state) and open a fresh one that logs in again. Consoles are
   * deliberately excluded — vendors break on an in-place reload (AMI: "H5Viewer
   * window is reloaded") and reopening them is what 重连 is for.
   */
  async reloadView(): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.webOpen || !this.webView || this.webView.webContents.isDestroyed()) return false;
    await this.recreateWebView(true);
    debugSession({ event: 'reload-web', id: this.id, url: this.safeWebUrl() });
    return true;
  }

  private safeWebUrl(): string {
    try {
      const u = new URL(this.webView?.webContents.getURL() ?? '');
      return `${u.origin}${u.pathname}`;
    } catch {
      return '';
    }
  }

  /** The vendor's popup was captured by `patchPopupBridge`; embed it in the tile. */
  async embedViewer(rawUrl: string): Promise<void> {
    if (this.disposed) return;
    let target: URL;
    try {
      target = new URL(rawUrl, this.baseUrl());
      if (target.host !== new URL(this.baseUrl()).host) return;
    } catch {
      return;
    }
    // A popup inherits the opener's sessionStorage (username, privilege, KVM
    // access, CSRF token); a view we create ourselves starts empty and the
    // firmware then reports "HTML5 KVM isn't available". Snapshot it here.
    const seed = await this.run<{
      priv?: number;
      kvm?: number;
      vmedia?: number;
      storage?: Record<string, string>;
      flags?: Record<string, unknown>;
    }>(
      `(() => {
        const storage = {};
        try {
          for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key) storage[key] = sessionStorage.getItem(key) || '';
          }
        } catch (e) { /* storage can be blocked */ }
        const flags = {};
        for (const key of ['KVM_SESS_RECON_FLG', 'VMEDIA_MAX_COUNT_FLAG', 'HOST_CURSOR_ENABLED_FLAG']) {
          flags[key] = Boolean(window.CONSTANTS && window.CONSTANTS[key]);
        }
        // The viewer only renders its media bar when this switch is on, but
        // the dashboard under-reports it on BMCs that do serve KVM media.
        flags.CD_SERVER_APP_FLAG = true;
        return {
          priv: (window.app && window.app.privilege_id) || window.privilege_id,
          kvm: window.kvm_access,
          vmedia: window.vmedia_access,
          storage,
          flags
        };
      })()`,
      2500,
    ).catch(() => null);
    const priv = Number(seed?.priv) || 2;
    const kvm = seed?.kvm == null ? 1 : Number(seed.kvm);
    const vmedia = seed?.vmedia == null ? 0 : Number(seed.vmedia);
    this.viewerSeed = { priv, kvm, vmedia, storage: seed?.storage ?? {}, flags: seed?.flags ?? {} };
    const viewer = this.ensureViewerView(priv, kvm, vmedia);
    this.viewerActive = true;
    try {
      // The firmware lays the console out for a desktop window and misbehaves
      // when it boots into a tiny pane, so start it at a full-window size and
      // let the grid shrink it once the console surface is up.
      const desktop = { x: 0, y: 0, width: 1440, height: 900 };
      viewer.setBounds(this.viewerReady ? (this.lastBounds ?? desktop) : desktop);
      viewer.setVisible(true);
    } catch {
      /* ignore */
    }
    this.viewerReadyDetail = 'HTML5 控制台（内嵌）';
    this.setState('ready', this.viewerReadyDetail);
    void this.dismissPostLogin();
    this.startViewerInputGuard();
    this.startViewerFitWatch();
    this.hooks.onUpdate(this);
    try {
      await viewer.webContents.loadURL(target.toString());
    } catch {
      /* load failures surface through did-fail-load */
    }
  }

  /**
   * AMI only forwards keyboard/mouse for the client holding full access, and it
   * reads keys from a textbox it shows on demand. Claim access and keep that
   * textbox usable so an embedded console behaves like the firmware's popup.
   */
  /**
   * AMI only forwards keyboard/mouse for the client holding full access, and it
   * reads keys from a hidden textbox. Both can be lost later (a click moves
   * focus off that textbox, a reconnect lands us as a slave), so this runs as a
   * watchdog for as long as the console is open instead of a one-off setup.
   */
  private startViewerInputGuard(): void {
    const viewer = this.viewer;
    if (!viewer) return;
    const wc = viewer.webContents;
    this.stopViewerInputGuard();
    const tick = () => {
      if (this.disposed || wc.isDestroyed()) {
        this.stopViewerInputGuard();
        return;
      }
      void this.ensureViewerInputOnce(wc);
    };
    tick();
    // Permission dialogs block the picture the moment they appear; a short
    // interval keeps the console usable without a human clicking vendor Ok's.
    this.viewerInputTimer = setInterval(tick, 1500);
  }

  /**
   * The embedded viewer re-sizes its framebuffer after a zoom or a pane
   * resize; re-solve the zoom until it stops changing, otherwise the picture
   * ends up cropped or letterboxed inside the tile.
   */
  private startViewerFitWatch(): void {
    if (this.viewerFitTimer) return;
    this.viewerFitTimer = setInterval(() => {
      if (this.disposed || !this.viewerActive || this.state !== 'ready') return;
      const rect = this.lastRect;
      if (!rect || this.viewerFitBusy) return;
      this.viewerFitBusy = true;
      void this.fitEmbeddedViewer(rect, true)
        .catch(() => undefined)
        .finally(() => {
          this.viewerFitBusy = false;
        });
    }, 1500);
  }

  private stopViewerFitWatch(): void {
    if (this.viewerFitTimer) clearInterval(this.viewerFitTimer);
    this.viewerFitTimer = undefined;
  }

  private stopViewerInputGuard(): void {
    if (this.viewerInputTimer) clearInterval(this.viewerInputTimer);
    this.viewerInputTimer = undefined;
  }

  private async ensureViewerInputOnce(wc: Electron.WebContents): Promise<void> {
    const info = await this.runIn<{ master?: boolean }>(wc, viewerInputGuardScript(), 2500).catch(() => undefined);
    if (!info || this.state !== 'ready' || !this.viewerActive) return;
    // Without full access the firmware drops every key and mouse event, so
    // say why the tile does not react instead of looking broken.
    const base = this.viewerReadyDetail || 'HTML5 控制台（内嵌）';
    const detail = info.master ? base : `${base} · 只读（正在申请控制权）`;
    if (this.detail !== detail) {
      this.detail = detail;
      this.hooks.onUpdate(this);
    }
  }

  /** Seed handed to the embedded viewer's preload through a synchronous IPC. */
  viewerSeedFor(): ViewerSeed | null {
    return this.viewerSeed ?? null;
  }

  private ensureViewerView(priv: number, kvm: number, vmedia: number): WebContentsView {
    if (this.viewer && !this.viewer.webContents.isDestroyed()) return this.viewer;
    const viewer = new WebContentsView({
      webPreferences: {
        partition: 'persist:kvm',
        preload: path.join(__dirname, '../preload/viewer.js'),
        additionalArguments: [`--kvm-priv=${priv}`, `--kvm-kvm=${kvm}`, `--kvm-vmedia=${vmedia}`],
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    try {
      viewer.setBackgroundColor('#05070b');
      viewer.webContents.setAudioMuted(true);
    } catch {
      /* ignore */
    }
    this.hooks.onConsoleContents?.(viewer.webContents);
    viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    if (DEBUG_CONSOLE) {
      viewer.webContents.on('console-message', (event: Electron.Event & { message?: string }) => {
        const text = event?.message;
        if (typeof text === 'string') debugSession({ event: 'viewer-console', id: this.id, text: text.slice(0, 400) });
      });
      viewer.webContents.on('did-fail-load', (_e, code, desc, url) => {
        debugSession({ event: 'viewer-fail', id: this.id, code, desc, url: String(url).slice(0, 120) });
      });
    }
    sessionsByWebContents.set(viewer.webContents.id, this);
    this.win.contentView.addChildView(viewer);
    this.viewer = viewer;
    return viewer;
  }

  /**
   * Replace `window.open` so the firmware's popup console is handed to the host
   * and the caller still receives a usable stand-in window (it calls moveTo and
   * writes privilege globals straight after opening).
   */
  private async patchPopupBridge(): Promise<void> {
    await this.patchPopupBridgeOn(this.view.webContents);
  }

  private async patchPopupBridgeOn(wc: Electron.WebContents): Promise<void> {
    if (wc.isDestroyed()) return;
    if (!this.amiUi) {
      const ami = await this.frameExec<boolean>(
        wc.mainFrame,
        `Boolean(document.getElementById('id_ql_kvm') || document.getElementById('h5kvm') ||
           document.querySelector('script[src*="source.min.js"], script[src*="viewer.min.js"]'))`,
        2500,
      ).catch(() => false);
      if (ami) this.amiUi = true;
    }
    await this
      .viewExec(
        `(() => {
          if (window.__kvmPatchedOpen) return true;
          window.__kvmPatchedOpen = true;
          const real = window.open.bind(window);
          window.open = function (url, name, features) {
            try {
              const abs = new URL(String(url || ''), location.href).href;
              // iDRAC classic UI opens restgui/vconsole/index.html after parking
              // the session in sessionStorage. The host bridges that session
              // itself, so hand back a stand-in: otherwise the firmware reports
              // "Pop-ups were blocked" even though the console is on screen.
              if (/[/]restgui[/]vconsole[/]/i.test(abs) && !/[.]js(?:[?#]|$)/i.test(abs)) {
                return {
                  closed: false,
                  focus: function () {},
                  blur: function () {},
                  close: function () {},
                  moveTo: function () {},
                  resizeTo: function () {},
                  addEventListener: function () {},
                  removeEventListener: function () {},
                  postMessage: function () {},
                  location: { href: abs }
                };
              }
              if ((name === 'H5Viewer' || /[/]viewer[.]html(?:[?#]|$)/i.test(abs) ||
                   /console[/]h5Viewer(?:[?#/]|$)/i.test(abs)) &&
                  window.__kvmHost && window.__kvmHost.embedViewer) {
                window.__kvmHost.embedViewer(abs);
                return { moveTo: function () {}, resizeTo: function () {}, focus: function () {},
                         close: function () {}, location: { href: abs } };
              }
            } catch (e) { /* fall through to a real window */ }
            return real(url, name, features);
          };
          return true;
        })()`,
        3000,
        wc,
      )
      .catch(() => undefined);
  }

  /** Update the corner-mask colour on already-loaded pages (theme switch). */
  /** novnc paints its own letterbox; hand it the app's backdrop colour. */
  private withBackdrop(url: string): string {
    try {
      const u = new URL(url);
      u.searchParams.set('bg', this.backdrop);
      return u.toString();
    } catch {
      return url;
    }
  }

  applyFrameBackdrop(color = frameBackdrop): void {
    const changed = color !== this.backdrop;
    this.backdrop = color;
    for (const v of [this.view, this.webView, this.viewer]) {
      const wc = v?.webContents;
      if (!wc || wc.isDestroyed()) continue;
      const bg = JSON.stringify(color);
      void wc
        .executeJavaScript(
          `(() => {
            document.documentElement.style.setProperty('--kvm-corner', ${bg});
            window.__kvmBackdrop = ${bg};
            return true;
          })()`,
        )
        .catch(() => undefined);
    }
    try {
      this.viewer?.setBackgroundColor(color);
    } catch {
      /* ignore */
    }
    try {
      // While the management page boots, the pane shows this colour instead
      // of a black void.
      this.webView?.setBackgroundColor(color);
    } catch {
      /* ignore */
    }
    if (this.vncActive) {
      const bg = JSON.stringify(color);
      void this.view.webContents
        .executeJavaScript(
          `(() => {
            document.documentElement.style.background = ${bg};
            if (document.body) document.body.style.background = ${bg};
            const screen = document.getElementById('screen');
            if (screen) screen.style.background = ${bg};
            if (window.__rfb) window.__rfb.background = ${bg};
            return true;
          })()`,
        )
        .catch(() => undefined);
    } else if (this.state === 'ready') {
      // A vendor console that has not been picture-fitted yet keeps its white
      // body; recolour it here so a theme switch never leaves bright bands.
      void this.paintPageBackdrop(this.activeContents());
    }
    // Re-run the fit so the letterbox around the picture changes colour too;
    // a vendor page with its own theme switch (iDRAC) follows the app too.
    if (changed) {
      this.syncVendorTheme();
      void this.fitConsolePicture();
    }
  }

  /** True when the on-screen surface no longer matches what the layout asked for. */
  layoutDrifted(): boolean {
    if (this.disposed || !this.expected) return false;
    const { visible, rect } = this.expected;
    const showWeb = this.webPaneAllowed && this.webOpen && !!this.webView;
    const showViewer = !showWeb && this.viewerActive;
    const active = showWeb ? this.webView : showViewer ? this.viewer : this.view;
    if (!active) return false;
    try {
      if (active.webContents.isDestroyed()) return true;
      if (active.getVisible() !== visible) return true;
      if (!visible) return false;
      const b = active.getBounds();
      return (
        Math.abs(b.x - rect.x) > 1 ||
        Math.abs(b.y - rect.y) > 1 ||
        Math.abs(b.width - rect.width) > 1 ||
        Math.abs(b.height - rect.height) > 1
      );
    } catch {
      return true;
    }
  }

  setGridSelected(on: boolean): void {
    const views = [this.view, this.webView].filter(Boolean) as WebContentsView[];
    for (const v of views) {
      const wc = v.webContents;
      if (wc.isDestroyed()) continue;
      void whenPageReady(wc)
        .then(() =>
          execInPage(
            wc,
            `(() => {
              let el = document.getElementById('__kvm_grid_sel');
              if (!el) {
                el = document.createElement('div');
                el.id = '__kvm_grid_sel';
                el.style.cssText = 'position:fixed;inset:0;border-radius:10px;pointer-events:none;z-index:2147483646;border:3px solid #3daee9;box-sizing:border-box;';
                (document.body || document.documentElement).appendChild(el);
              }
              el.style.display = ${on ? "'block'" : "'none'"};
              const frame = document.getElementById('__kvm_frame_border');
              if (frame) {
                frame.style.inset = ${on ? "'3px'" : "''"};
                frame.style.borderRadius = ${on ? "'10px'" : "''"};
              }
              return true;
            })()`,
          ),
        )
        .catch(() => undefined);
    }
  }

  /** Grid mode never surfaces the management web page; focus mode does. */
  setWebPaneAllowed(on: boolean): void {
    this.webPaneAllowed = on;
  }

  setVisible(visible: boolean, rect?: Rect): void {
    if (this.disposed) return;
    if (this.visible !== visible) this.setPicturePaused(!visible);
    this.visible = visible;
    if (rect) this.lastBounds = rect;
    const b = (rect ?? this.lastBounds ?? this.hiddenBounds) as Rect;
    this.expected = { visible, rect: b };
    const hidden = { x: 0, y: 0, width: 1, height: 1 };
    // Exactly one surface is on screen: the vendor web UI when it was asked
    // for, otherwise the embedded console viewer, otherwise the console page.
    const showWeb = this.webPaneAllowed && this.webOpen && !!this.webView;
    const showViewer = !showWeb && this.viewerActive;
    const active = showWeb ? this.webView : showViewer ? this.viewer : this.view;
    // A view can drop out of the window (a torn-down session, a renderer that
    // died); put it back so one broken pane cannot leave the others blank.
    if (visible && active) {
      try {
        if (!this.win.contentView.children.includes(active)) {
          this.win.contentView.addChildView(active);
        }
      } catch {
        /* ignore */
      }
    }
    try {
      // Always apply every view: stale hidden ones would otherwise cover
      // other panes after a toggle.
      this.view.setBounds(visible && !showWeb && !showViewer ? b : hidden);
      this.webView?.setBounds(visible && showWeb ? b : hidden);
      this.view.setVisible(visible && active === this.view);
      this.webView?.setVisible(visible && active === this.webView);
      this.viewer?.setBounds(visible && showViewer ? b : hidden);
      this.viewer?.setVisible(visible && showViewer);
    } catch {
      /* view may be gone during teardown */
    }
  }

  /** Force a known-up modifier state in the guest (down+up pair). */
  releaseModifiers(): void {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    for (const key of ['Alt', 'Control', 'Shift', 'Meta']) {
      try {
        wc.sendInputEvent({ type: 'keyDown', keyCode: key });
        wc.sendInputEvent({ type: 'keyUp', keyCode: key });
      } catch {
        /* ignore */
      }
    }
  }

  typeText(text: string): void {
    const wc = this.view.webContents;
    wc.focus();
    const chars = Array.from(text.slice(0, 4000));
    let i = 0;
    const next = () => {
      if (i >= chars.length || this.disposed) return;
      const ch = chars[i++];
      const info = this.charInfo(ch);
      if (!info) {
        setTimeout(next, 4);
        return;
      }
      const mods = info.shift ? (['shift'] as const) : [];
      try {
        if (info.shift) wc.sendInputEvent({ type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] });
        wc.sendInputEvent({ type: 'keyDown', keyCode: info.key, modifiers: [...mods] });
        if (info.text) wc.sendInputEvent({ type: 'char', keyCode: info.text, modifiers: [...mods] });
        wc.sendInputEvent({ type: 'keyUp', keyCode: info.key, modifiers: [...mods] });
        if (info.shift) wc.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' });
      } catch {
        return;
      }
      setTimeout(next, 8);
    };
    next();
  }

  /** US-layout physical key info; shifted symbols keep their base key plus Shift. */
  private charInfo(ch: string): { key: string; code: string; vk: number; shift: boolean; text?: string } | null {
    if (/^[a-z]$/.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, vk: ch.toUpperCase().charCodeAt(0), shift: false, text: ch };
    if (/^[A-Z]$/.test(ch)) return { key: ch, code: `Key${ch}`, vk: ch.charCodeAt(0), shift: true, text: ch };
    if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, vk: 48 + Number(ch), shift: false, text: ch };
    if (ch === ' ') return { key: ' ', code: 'Space', vk: 32, shift: false, text: ' ' };
    if (ch === '\n' || ch === '\r') return { key: 'Enter', code: 'Enter', vk: 13, shift: false };
    if (ch === '\t') return { key: 'Tab', code: 'Tab', vk: 9, shift: false };
    const shifted: Record<string, [string, string, number]> = {
      '!': ['1', 'Digit1', 49], '@': ['2', 'Digit2', 50], '#': ['3', 'Digit3', 51],
      '$': ['4', 'Digit4', 52], '%': ['5', 'Digit5', 53], '^': ['6', 'Digit6', 54],
      '&': ['7', 'Digit7', 55], '*': ['8', 'Digit8', 56], '(': ['9', 'Digit9', 57],
      ')': ['0', 'Digit0', 48], '_': ['-', 'Minus', 189], '+': ['=', 'Equal', 187],
      '{': ['[', 'BracketLeft', 219], '}': [']', 'BracketRight', 221],
      '|': ['\\', 'Backslash', 220], ':': [';', 'Semicolon', 186],
      '"': ["'", 'Quote', 222], '<': [',', 'Comma', 188], '>': ['.', 'Period', 190],
      '?': ['/', 'Slash', 191], '~': ['`', 'Backquote', 192],
    };
    if (shifted[ch]) {
      const [key, code, vk] = shifted[ch];
      return { key, code, vk, shift: true, text: ch };
    }
    const plain: Record<string, [string, number]> = {
      '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219],
      ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186],
      "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191],
      '`': ['Backquote', 192],
    };
    if (plain[ch]) {
      const [code, vk] = plain[ch];
      return { key: ch, code, vk, shift: false, text: ch };
    }
    return null;
  }

  private keyInfo(key: string): { key: string; code: string; vk: number } | null {
    const k = key.trim();
    if (/^F\d{1,2}$/i.test(k)) {
      const n = Number(k.slice(1));
      if (n >= 1 && n <= 24) return { key: `F${n}`, code: `F${n}`, vk: 111 + n };
    }
    const named: Record<string, [string, number]> = {
      delete: ['Delete', 46],
      del: ['Delete', 46],
      insert: ['Insert', 45],
      backspace: ['Backspace', 8],
      enter: ['Enter', 13],
      escape: ['Escape', 27],
      esc: ['Escape', 27],
      tab: ['Tab', 9],
      space: ['Space', 32],
      arrowup: ['ArrowUp', 38],
      arrowdown: ['ArrowDown', 40],
      arrowleft: ['ArrowLeft', 37],
      arrowright: ['ArrowRight', 39],
      home: ['Home', 36],
      end: ['End', 35],
      pageup: ['PageUp', 33],
      pagedown: ['PageDown', 34],
    };
    const hit = named[k.toLowerCase()];
    if (hit) return { key: hit[0], code: hit[0], vk: hit[1] };
    if (/^[a-z]$/i.test(k)) {
      return { key: k.toLowerCase(), code: `Key${k.toUpperCase()}`, vk: k.toUpperCase().charCodeAt(0) };
    }
    if (/^[0-9]$/.test(k)) return { key: k, code: `Digit${k}`, vk: k.charCodeAt(0) };
    if (k === '=' || k === '+') return { key: k, code: 'Equal', vk: 187 };
    if (k === '-') return { key: '-', code: 'Minus', vk: 189 };
    return null;
  }

  private async clickIbmcCombination(reskey: string): Promise<boolean> {
    const wc = this.view.webContents;
    try {
      let item = await this.run<{ x: number; y: number; w: number } | null>(
        `(() => {
          const el = document.querySelector('[reskey="${reskey}"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width) };
        })()`,
        1500,
      );
      const icon = await this.run<{ x: number; y: number } | null>(
        `(() => {
          const el = document.getElementById('btn_keyboard');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) return null;
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`,
        2000,
      );
      if (!icon) return false;
      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      const click = async (x: number, y: number) => {
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mousePressed', x, y, button: 'left', clickCount: 1,
        });
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
        });
      };
      if (!item || item.w <= 0) {
        await click(icon.x, icon.y);
        await sleep(250);
        item = await this.run<{ x: number; y: number; w: number } | null>(
          `(() => {
            const el = document.querySelector('[reskey="${reskey}"]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width) };
          })()`,
          2000,
        );
      }
      if (!item || item.w <= 0) return false;
      await click(item.x, item.y);
      return true;
    } catch {
      return false;
    }
  }

  /** Off-screen panes keep their DOM quiet; only the visible one is swept. */
  private setPicturePaused(paused: boolean): void {
    if (this.picturePaused === paused) return;
    this.picturePaused = paused;
    const wc = this.activeContents();
    if (wc.isDestroyed()) return;
    const flag = paused ? 'true' : 'false';
    void wc
      .executeJavaScript(`(() => { window.__kvmPicturePause = ${flag}; return true; })()`, true)
      .catch(() => undefined);
  }

  /**
   * Picture-only mode hides the vendor toolbar, but the virtual-media flow has
   * to drive those very controls. Hand them back for the duration of the work.
   */
  private async setConsoleEditable(editable: boolean): Promise<void> {
    const wc = this.activeContents();
    if (wc.isDestroyed()) return;
    const code = editable
      ? `(() => { window.__kvmPicturePause = true; if (window.__kvmPictureRestore) window.__kvmPictureRestore(); return true; })()`
      : `(() => { window.__kvmPicturePause = false; return true; })()`;
    await wc.executeJavaScript(code, true).catch(() => undefined);
    if (!editable) await this.fitConsolePicture();
  }

  canLocalMount(): boolean {
    return !this.vncActive && !this.external;
  }

  /** AMI consoles live in the embedded viewer, iBMC consoles in the web page. */
  async mountIso(
    filePath: string,
  ): Promise<{ ok: boolean; message: string; noLocalUi?: boolean }> {
    if (this.viewerActive && this.viewer) return this.mountViewerIso(filePath);
    return this.mountLocalIso(filePath);
  }

  async unmountIso(): Promise<boolean> {
    if (this.viewerActive && this.viewer) return this.unmountViewerIso();
    return this.unmountLocalIso();
  }

  /**
   * Mount an ISO through the AMI MegaRAC viewer's media redirection bar. The
   * firmware only exposes that bar to its own popup, so it is un-hidden here
   * and fed through the same file input the vendor UI uses.
   */
  private async mountViewerIso(
    filePath: string,
  ): Promise<{ ok: boolean; message: string; noLocalUi?: boolean }> {
    const wc = this.activeContents();
    try {
      await this.setConsoleEditable(true);
      const found = await this.runIn<boolean>(
        wc,
        `(() => {
          const bar = document.getElementById('media_redirection');
          const start = document.getElementById('media');
          if (!bar || !start) return false;
          bar.removeAttribute('hidden');
          bar.style.display = '';
          start.removeAttribute('disabled');
          return true;
        })()`,
        3000,
      );
      if (!found) return { ok: false, message: '当前页面没有 CD/DVD 菜单', noLocalUi: true };

      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('DOM.enable');
      const doc = await dbg.sendCommand('DOM.getDocument', { depth: 2 });
      const node = await dbg.sendCommand('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: '#files',
      });
      if (!node?.nodeId) return { ok: false, message: '没有找到镜像文件选择框' };
      await dbg.sendCommand('DOM.setFileInputFiles', { files: [filePath], nodeId: node.nodeId });

      // chooseISO validates the picked file before Start Media will accept it.
      let chosen = false;
      for (let i = 0; i < 25; i++) {
        await sleep(200);
        if (await this.runIn<boolean>(wc, `(() => Boolean(window.file))()`, 1500)) {
          chosen = true;
          break;
        }
      }
      if (!chosen) return { ok: false, message: '已选择镜像，但控制台没有接受该文件' };

      await this.runIn(
        wc,
        `(() => { const b = document.getElementById('media'); if (b) b.click(); return true; })()`,
        3000,
      );
      for (let i = 0; i < 40; i++) {
        await sleep(400);
        const state = await this.runIn<number>(
          wc,
          `(() => { const cd = window.cdrom; const ws = cd && cd.sock && cd.sock.sock; return ws ? ws.readyState : 0; })()`,
          4000,
        );
        if (state === 1) {
          return { ok: true, message: `已通过本地上传挂载 ${filePath.split('/').pop()}` };
        }
      }
      return { ok: false, message: '本地上传已开始，但控制台没有建立媒体连接' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      await this.setConsoleEditable(false);
    }
  }

  private async unmountViewerIso(): Promise<boolean> {
    const wc = this.activeContents();
    try {
      await this.setConsoleEditable(true);
      const had = await this.runIn<boolean>(wc, `(() => Boolean(window.cdrom))()`, 2000);
      if (!had) return true;
      await this.runIn(
        wc,
        `(() => { const b = document.getElementById('media'); if (b) b.click(); return true; })()`,
        2000,
      );
      for (let i = 0; i < 15; i++) {
        await sleep(300);
        const still = await this.runIn<boolean>(wc, `(() => Boolean(window.cdrom))()`, 1200);
        if (!still) return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      await this.setConsoleEditable(false);
    }
  }

  /** Mount an ISO through the vendor web console's own local-file uploader. */
  async unmountLocalIso(): Promise<boolean> {
    const wc = this.view.webContents;
    try {
      await this.setConsoleEditable(true);
      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      const icon = await this.run<{ x: number; y: number } | null>(
        `(() => {
          const el = document.getElementById('btn_cdrom');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`,
        1500,
      );
      if (!icon) return false;
      const visible = await this.run<boolean>(
        `(() => { const b=document.getElementById('cdromConnect'); return Boolean(b && b.getBoundingClientRect().width > 0); })()`,
        1200,
      );
      if (!visible) {
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: icon.x, y: icon.y, button: 'left', clickCount: 1 });
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: icon.x, y: icon.y, button: 'left', clickCount: 1 });
        await sleep(500);
      }
      const text = await this.run<string>(
        `(() => { const b=document.getElementById('cdromConnect'); return b ? b.innerText : ''; })()`,
        1200,
      );
      if (!/disconnect/i.test(text || '')) return false;
      await this.run(`(() => { const b=document.getElementById('cdromConnect'); if (b) b.click(); return true; })()`, 1200);
      for (let i = 0; i < 10; i++) {
        await sleep(400);
        const t = await this.run<string>(
          `(() => { const b=document.getElementById('cdromConnect'); return b ? b.innerText : ''; })()`,
          1000,
        );
        if (/connect/i.test(t || '') && !/disconnect/i.test(t || '')) return true;
      }
      return true;
    } catch {
      return false;
    } finally {
      await this.setConsoleEditable(false);
    }
  }

  async mountLocalIso(
    filePath: string,
  ): Promise<{ ok: boolean; message: string; noLocalUi?: boolean }> {
    const wc = this.view.webContents;
    try {
      await this.setConsoleEditable(true);
      wc.focus();
      const icon = await this.run<{ x: number; y: number } | null>(
        `(() => {
          const el = document.getElementById('btn_cdrom');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width < 2) return null;
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`,
        2000,
      );
      if (!icon) return { ok: false, message: '当前页面没有 CD/DVD 菜单', noLocalUi: true };

      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      const click = async (x: number, y: number) => {
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mousePressed', x, y, button: 'left', clickCount: 1,
        });
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
        });
      };

      const menuVisible = await this.run<boolean>(
        `(() => { const b=document.getElementById('cdromConnect'); return Boolean(b && b.getBoundingClientRect().width > 0); })()`,
        1500,
      );
      if (!menuVisible) {
        await click(icon.x, icon.y);
        await sleep(700);
      }

      await this.run(
        `(() => { const r=document.querySelector('#cdrom_submenu input[type=radio]'); if (r) r.click(); return true; })()`,
        1500,
      );

      await dbg.sendCommand('DOM.enable');
      const doc = await dbg.sendCommand('DOM.getDocument', { depth: 2 });
      const node = await dbg.sendCommand('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: '#isoCdromId input[type=file]',
      });
      if (!node?.nodeId) return { ok: false, message: '没有找到镜像文件选择框' };
      await dbg.sendCommand('DOM.setFileInputFiles', { files: [filePath], nodeId: node.nodeId });

      let enabled = false;
      for (let i = 0; i < 24; i++) {
        await sleep(400);
        const st = await this.run<{ disabled: boolean } | null>(
          `(() => { const b=document.getElementById('cdromConnect'); return b ? { disabled: Boolean(b.disabled) } : null; })()`,
          1200,
        );
        if (st && !st.disabled) {
          enabled = true;
          break;
        }
      }
      if (!enabled) return { ok: false, message: '已选择镜像，但 BMC 没有启用连接按钮' };

      await this.run(`(() => { const b=document.getElementById('cdromConnect'); if (b) b.click(); return true; })()`, 1500);
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        const text = await this.run<string>(
          `(() => { const b=document.getElementById('cdromConnect'); return b ? b.innerText : ''; })()`,
          1200,
        );
        if (/disconnect/i.test(text || '')) {
          await this.run(`(() => { const b=document.getElementById('btn_cdrom'); if (b) b.click(); return true; })()`, 1000);
          return { ok: true, message: `已通过本地上传挂载 ${filePath.split('/').pop()}` };
        }
      }
      return { ok: false, message: '本地上传已开始，但 BMC 没有在 20 秒内确认连接' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      await this.setConsoleEditable(false);
    }
  }

  async injectKey(input: Electron.Input): Promise<void> {
    if (this.disposed) return;
    // Broadcast and the app's own key senders must hit the console in view.
    const wc = this.activeContents();
    if (wc.isDestroyed()) return;
    const info = this.keyInfo(input.key || '');
    if (!info) return;
    let mask = 0;
    if (input.alt) mask |= 1;
    if (input.control) mask |= 2;
    if (input.meta) mask |= 4;
    if (input.shift) mask |= 8;
    try {
      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      const base = {
        modifiers: mask,
        key: info.key,
        code: info.code,
        windowsVirtualKeyCode: info.vk,
        nativeVirtualKeyCode: info.vk,
      };
      if (input.type === 'keyUp') {
        await dbg.sendCommand('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
      } else {
        await dbg.sendCommand('Input.dispatchKeyEvent', {
          ...base,
          type: 'rawKeyDown',
          text: info.key.length === 1 ? info.key : undefined,
        });
      }
    } catch {
      /* ignore */
    }
  }

  async sendCombo(modifiers: string[], key: string): Promise<void> {
    const wc = this.view.webContents;
    wc.focus();
    await sleep(40);

    let mask = 0;
    for (const m of modifiers) {
      const v = m.toLowerCase();
      if (v === 'alt') mask |= 1;
      else if (v === 'control' || v === 'ctrl') mask |= 2;
      else if (v === 'meta' || v === 'command') mask |= 4;
      else if (v === 'shift') mask |= 8;
    }

    const combo = [...modifiers.map((m) => m.toLowerCase()), key.toLowerCase()].join('+');
    const ibmcReskey: Record<string, string> = {
      'control+alt+delete': 'KVM_KEY_CTRL_ALT_DEL',
      'ctrl+alt+delete': 'KVM_KEY_CTRL_ALT_DEL',
      'alt+tab': 'KVM_KEY_ALT_TAB',
      'control+escape': 'KVM_KEY_CTRL_ESC',
      'control+shift': 'KVM_KEY_CTRL_SHIFT',
      'control+space': 'KVM_KEY_CTRL_SPACE',
    };
    const normalized = combo.replace(/ctrl/g, 'control').replace(/del$/, 'delete');
    const reskey = ibmcReskey[normalized] ?? ibmcReskey[combo];
    if (reskey) {
      if (await this.clickIbmcCombination(reskey)) return;
    }

    // Focus the console canvas so viewers that bind keys to it see the event.
    await this.run(
      `(() => {
        const c = document.querySelector('canvas');
        if (c) {
          if (!c.hasAttribute('tabindex')) c.setAttribute('tabindex', '0');
          c.focus();
        }
        return true;
      })()`,
      1500,
    );

    const info = this.keyInfo(key);
    // sendInputEvent does not maintain modifier state (ctrlKey/altKey stay
    // false), so use CDP for a trusted key with a real virtual key code.
    if (info) {
      try {
        const dbg = wc.debugger;
        if (!dbg.isAttached()) dbg.attach('1.3');
        const base = {
          modifiers: mask,
          key: info.key,
          code: info.code,
          windowsVirtualKeyCode: info.vk,
          nativeVirtualKeyCode: info.vk,
        };
        const ctrl = (mask & 2) !== 0;
        const alt = (mask & 1) !== 0;
        // Send modifiers as their own key events too: iDRAC tracks key state.
        if (ctrl) {
          await dbg.sendCommand('Input.dispatchKeyEvent', {
            type: 'rawKeyDown', modifiers: 2, key: 'Control', code: 'ControlLeft',
            windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17,
          });
        }
        if (alt) {
          await dbg.sendCommand('Input.dispatchKeyEvent', {
            type: 'rawKeyDown', modifiers: mask, key: 'Alt', code: 'AltLeft',
            windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18,
          });
        }
        await dbg.sendCommand('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
        await dbg.sendCommand('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
        if (alt) {
          await dbg.sendCommand('Input.dispatchKeyEvent', {
            type: 'keyUp', modifiers: ctrl ? 2 : 0, key: 'Alt', code: 'AltLeft',
            windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18,
          });
        }
        if (ctrl) {
          await dbg.sendCommand('Input.dispatchKeyEvent', {
            type: 'keyUp', modifiers: 0, key: 'Control', code: 'ControlLeft',
            windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17,
          });
        }
        return;
      } catch {
        /* fall back below */
      }
    }

    const keyName: Record<string, string> = {
      control: 'Control',
      ctrl: 'Control',
      alt: 'Alt',
      shift: 'Shift',
      meta: 'Meta',
      command: 'Meta',
    };
    const modKeys = modifiers.map((m) => keyName[m.toLowerCase()]).filter(Boolean);
    for (const mod of modKeys) wc.sendInputEvent({ type: 'keyDown', keyCode: mod });
    wc.sendInputEvent({ type: 'keyDown', keyCode: key });
    wc.sendInputEvent({ type: 'keyUp', keyCode: key });
    for (const mod of [...modKeys].reverse()) wc.sendInputEvent({ type: 'keyUp', keyCode: mod });
  }

  focusConsole(): boolean {
    if (this.consoleWin && !this.consoleWin.isDestroyed()) {
      this.consoleWin.show();
      this.consoleWin.focus();
      return true;
    }
    return false;
  }

  async openMediaPanel(): Promise<{ ok: boolean; label?: string }> {
    const res = await this.run<MediaPanelResult>(openMediaPanelScript(), 6000);
    return { ok: Boolean(res?.ok), label: res?.label };
  }

  /**
   * The management page lives in its own throwaway cookie jar: it must not
   * share the console's session (AMI then bounces a second tab to blank.html),
   * and 刷新 has to be able to wipe it without logging the console out.
   */
  private webPartition(): string {
    return `kvm-web-${this.id}`;
  }

  /**
   * Warm the management page (loaded and logged in) in the background while
   * the console connects, so the pane paints the moment the user asks for it.
   */
  private prewarmWebPane(): void {
    if (this.disposed || this.webOpen || this.webView) return;
    if (prewarmedWebHosts.has(this.device.host)) return;
    prewarmedWebHosts.add(this.device.host);
    try {
      this.ensureWebView();
    } catch {
      /* prewarming is best effort */
    }
  }

  ensureWebView(opts: { load?: boolean } = {}): WebContentsView {
    if (!this.webView || this.webView.webContents.isDestroyed()) {
      const partition = this.webPartition();
      // BMC certificates are self-signed; every jar needs the same leniency as
      // the console partition or the management page fails to load at all.
      try {
        electronSession.fromPartition(partition).setCertificateVerifyProc((_req, callback) => callback(0));
      } catch {
        /* older electron */
      }
      // The web pane keeps its own cookie jar, so it also needs its own
      // download hook — otherwise every export lands in a save dialog.
      if (this.downloadHandler && !this.webDownloadHooked) {
        this.webDownloadHooked = true;
        try {
          electronSession.fromPartition(partition).on('will-download', this.downloadHandler);
        } catch {
          this.webDownloadHooked = false;
        }
      }
      this.webView = new WebContentsView({
        webPreferences: {
          partition,
          preload: path.join(__dirname, '../preload/session.js'),
          additionalArguments: [
            '--kvm-loading=1',
            `--kvm-loading-theme=${hexLuma(this.backdrop) > 140 ? 'light' : 'dark'}`,
            `--kvm-loading-host=${this.device.host}`,
          ],
          nodeIntegrationInSubFrames: true,
          contextIsolation: true,
          sandbox: false,
          nodeIntegration: false,
          backgroundThrottling: false,
          disableDialogs: true,
        },
      });
      try {
        this.webView.setBackgroundColor(this.backdrop);
        this.hookFrameShortcuts(this.webView.webContents);
        try { this.webView.setBorderRadius(12); } catch { /* older Electron */ }
        this.webView.webContents.setAudioMuted(true);
        this.webView.webContents.setZoomFactor(1);
      } catch {
        /* ignore */
      }
      sessionsByWebContents.set(this.webView.webContents.id, this);
      // Clicks on the management page are "outside the panel" too, and its
      // keys take part in the broadcast; the pane is a console surface.
      this.hooks.onConsoleContents?.(this.webView.webContents);
      // The dashboard in this pane starts the console the same way; without
      // the patch its popup is denied and the firmware reports a blocker.
      this.wireDialogBridge(this.webView.webContents);
      this.webView.webContents.on('did-finish-load', () => {
        void this.patchPopupBridgeOn(this.webView!.webContents).catch(() => undefined);
      });
      if (opts.load !== false) void this.loadWebHome();
    }
    return this.webView;
  }

  async loadWebHome(): Promise<void> {
    if (!this.webView || this.webHomeBusy) return;
    this.webHomeBusy = true;
    try {
      try {
        await this.webView.webContents.loadURL(this.baseUrl());
      } catch {
        /* keep whatever the BMC returned */
      }
      // AMI firmware bounces a second tab of the same session to blank.html; if
      // that happened before we recognised the UI, reopen it in its own jar.
      if (!this.amiUi && /\/blank\.html(?:[?#]|$)/i.test(this.webView.webContents.getURL())) {
        this.amiUi = true;
        await this.rebuildWebView();
        return;
      }
      await this.attemptWebLogin();
      // Sync before the notice pass: its ~12 s quiet loop would otherwise leave
      // the freshly booted dashboard on the vendor's own theme first. The sync
      // retries quietly and covers the SPA finishing its boot.
      this.syncVendorTheme();
      await this.dismissWebWarnings();
      await this.decorateWebFrame();
      this.syncVendorTheme();
    } finally {
      this.webHomeBusy = false;
    }
  }

  /** Recreate the web pane with its own cookie jar (AMI single-tab policy). */
  /** Drop the web pane's view (and optionally its cookies/storage) and reopen it. */
  private async recreateWebView(wipe: boolean): Promise<void> {
    const partition = this.webPartition();
    const old = this.webView;
    this.webView = null;
    this.webLoginBusy = false;
    if (old) {
      try {
        sessionsByWebContents.delete(old.webContents.id);
      } catch {
        /* ignore */
      }
      try {
        this.win.contentView.removeChildView(old);
      } catch {
        /* ignore */
      }
      try {
        old.webContents.close();
      } catch {
        /* ignore */
      }
    }
    if (wipe) {
      // The jar is in-memory but keyed by name for the whole run, so the next
      // view would inherit the old login unless we clear it here.
      try {
        const jar = electronSession.fromPartition(partition);
        await jar.clearStorageData();
        await jar.clearCache();
        await jar.clearAuthCache();
      } catch {
        /* ignore */
      }
    }
    const view = this.ensureWebView({ load: false });
    try {
      this.win.contentView.addChildView(view);
      this.setVisible(this.visible, this.lastBounds);
    } catch {
      /* ignore */
    }
    await this.loadWebHome();
  }

  private async rebuildWebView(): Promise<void> {
    await this.recreateWebView(false);
  }

  private async decorateWebFrame(): Promise<void> {
    if (!this.webView || this.webView.webContents.isDestroyed()) return;
    const wc = this.webView.webContents;
    try {
      await Promise.race([
        wc.insertCSS(`
        #__kvm_frame_border {
          position: fixed; inset: 0; border-radius: 10px; pointer-events: none;
          box-shadow: inset 0 0 0 1px rgba(128, 136, 145, 0.55);
          z-index: 2147483647;
        }
        /* Fill the square slivers outside the rounded frame with the console
           colour so the native view's corners don't show a white wedge. */
        #__kvm_corners {
          position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;
          background:
            radial-gradient(circle at 100% 100%, transparent 10px, var(--kvm-corner, #07090f) 10px) top left / 10px 10px no-repeat,
            radial-gradient(circle at 0 100%, transparent 10px, var(--kvm-corner, #07090f) 10px) top right / 10px 10px no-repeat,
            radial-gradient(circle at 100% 0, transparent 10px, var(--kvm-corner, #07090f) 10px) bottom left / 10px 10px no-repeat,
            radial-gradient(circle at 0 0, transparent 10px, var(--kvm-corner, #07090f) 10px) bottom right / 10px 10px no-repeat;
        }
      `),
        sleep(2000),
      ]);
      await this.viewExec(
        `(() => {
          const root = document.body || document.documentElement;
          let el = document.getElementById('__kvm_frame_border');
          if (!el) {
            el = document.createElement('div');
            el.id = '__kvm_frame_border';
            root.appendChild(el);
          }
          document.documentElement.style.setProperty('--kvm-corner', ${JSON.stringify(frameBackdrop)});
          if (!document.getElementById('__kvm_corners')) {
            const cs = document.createElement('div');
            cs.id = '__kvm_corners';
            root.appendChild(cs);
          }
          return true;
        })()`,
        2500,
        wc,
      );
    } catch {
      /* ignore */
    }
  }

  private webLoginBusy = false;

  private async dismissWebWarnings(): Promise<void> {
    if (!this.webView || this.webView.webContents.isDestroyed()) return;
    const wc = this.webView.webContents;
    const script = `(() => {
      const vis = (e) => {
        const r = e.getBoundingClientRect();
        const s = getComputedStyle(e);
        return r.width > 4 && r.height > 4 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const warn = /default password|initial password|password.{0,30}(default|initial)|change.{0,20}password|security risk|默认密码|初始密码|出厂密码|首次登录|修改密码|安全风险/i;
      const safe = /^(ok|确定|知道了|我已知晓|关闭|继续|i understand|continue|got it|change\\s*later|later|remind me later|do not show (this )?again|稍后|以后|下次|暂不|不再)/i;
      const boxes = [...document.querySelectorAll(
        '[role="dialog"], .modal, .modal-dialog, .ui-dialog, .ti3-modal, .ant-modal, .swal2-popup, .dialog, .modal-content'
      )].filter(vis);
      for (const box of boxes) {
        if (!warn.test(box.innerText || '')) continue;
        const buttons = [...box.querySelectorAll('button, a, [role="button"], .ti3-btn-primary, .btn-primary, input[type=button]')].filter(vis);
        const ok = buttons.find((b) => safe.test((b.innerText || b.value || '').trim()));
        if (ok) { ok.click(); return 'clicked:' + (ok.innerText || ok.value || '').trim(); }
      }
      // Warning banner without a dialog container.
      const nodes = [...document.querySelectorAll('body *')].filter(vis);
      for (const n of nodes) {
        if (!warn.test((n.innerText || '').trim())) continue;
        let p = n;
        for (let depth = 0; depth < 6 && p; depth++, p = p.parentElement) {
          const buttons = [...p.querySelectorAll('button, a, [role="button"], .ti3-btn-primary, .btn-primary')].filter(vis);
          const ok = buttons.find((b) => safe.test((b.innerText || b.value || '').trim()));
          if (ok) { ok.click(); return 'banner:' + (ok.innerText || '').trim(); }
        }
      }
      return null;
    })()`;
    for (let i = 0; i < 16; i++) {
      try {
        const done = await wc.executeJavaScript(script, true);
        if (done) return;
      } catch {
        return;
      }
      await sleep(700);
    }
  }

  /**
   * Log the management page in. Vendor UIs differ in markup, but they all take
   * a plain user/password form, so reuse the same resolver the console login
   * uses instead of guessing at DevTools selectors.
   */
  private async attemptWebLogin(): Promise<void> {
    if (!this.webView || this.webLoginBusy) return;
    this.webLoginBusy = true;
    const wc = this.webView.webContents;
    // Same credentials the console login resolved (device defaults included).
    const user = this.loginUser || this.device.username || '';
    const pass = this.loginPass || this.password || '';
    const hasForm = async (): Promise<boolean> => {
      let frames: Electron.WebFrameMain[] = [];
      try {
        frames = [...wc.mainFrame.framesInSubtree];
      } catch {
        frames = [wc.mainFrame];
      }
      for (const frame of frames) {
        const found = await this.frameExec<boolean>(
          frame,
          `!![...document.querySelectorAll('input[type=password]')].find((e) => {
             const r = e.getBoundingClientRect();
             return r.width > 4 && r.height > 4;
           })`,
          1500,
        );
        if (found) return true;
      }
      return false;
    };
    try {
      if (!user || !pass) return;
      let kickedSessions = false;
      // A fixed window: the SPA may render its form only after the router has
      // settled, and judging by the URL alone skipped the login entirely. The
      // flow now runs in the background (pane prewarm), so a slow BMC booting
      // its SPA for half a minute is fine to keep waiting for.
      const deadline = Date.now() + 120_000;
      let attempts = 0;
      while (Date.now() < deadline && !this.disposed) {
        attempts += 1;
        if (wc.isDestroyed()) return;
        let frames: Electron.WebFrameMain[] = [];
        try {
          frames = [...wc.mainFrame.framesInSubtree];
        } catch {
          frames = [wc.mainFrame];
        }
        let submitted = false;
        let ready = false;
        for (const frame of frames) {
          const hasFormHere = await this.frameExec<boolean>(
            frame,
            `!![...document.querySelectorAll('input[type=password]')].find((e) => {
               const r = e.getBoundingClientRect();
               return r.width > 4 && r.height > 4;
             })`,
            1500,
          );
          if (!hasFormHere) continue;
          ready = true;
          // Frameworks (iDRAC9) ignore synthetic value changes, so type for
          // real first and only fall back to setting values directly.
          let filled: { user?: boolean; pw?: boolean } | null = null;
          const prepared = await this.frameExec<{ ok: boolean; hasUser: boolean }>(
            frame,
            prepareLoginScript(),
            2500,
          );
          if (prepared?.ok) {
            try {
              wc.focus();
              if (prepared.hasUser) {
                await this.frameExec(frame, focusFieldScript('user'), 1500);
                await sleep(60);
                wc.insertText(user);
                await sleep(100);
              }
              await this.frameExec(frame, focusFieldScript('pw'), 1500);
              await sleep(60);
              wc.insertText(pass);
              await sleep(120);
              filled = await this.frameExec<{ user: boolean; pw: boolean }>(frame, filledStateScript(), 1500);
            } catch {
              filled = null;
            }
          }
          if (!filled?.pw || (prepared?.hasUser && !filled.user)) {
            filled = await this.frameExec<{ user: boolean; pw: boolean }>(
              frame,
              fallbackFillScript(user, pass),
              2500,
            );
          }
          if (!filled?.pw) continue;
          await this.frameExec(frame, submitLoginScript(), 2500);
          submitted = true;
          break;
        }
        if (!submitted) {
          // No form (yet): keep watching until the window closes. A rendered
          // form that we could not fill falls through here too.
          debugSession({
            event: 'web-login',
            id: this.id,
            attempt: attempts,
            stage: ready ? 'no-submit' : 'waiting',
            url: this.safeWebUrl(),
          });
          await sleep(800);
          continue;
        }
        debugSession({ event: 'web-login', id: this.id, attempt: attempts, stage: 'submitted', url: this.safeWebUrl() });
        await sleep(3200);
        if (!kickedSessions) {
          const body = await wc.executeJavaScript('document.body.innerText', true).catch(() => '');
          if (/RAC0218|maximum number of user sessions/i.test(body || '')) {
            kickedSessions = true;
            try {
              const origin = `${this.device.scheme}://${this.device.host}:${this.device.port}`;
              const client = new RedfishClient(origin, this.device.username, this.password);
              const col = await client.getJson<RedfishCollection>('/redfish/v1/SessionService/Sessions');
              for (const member of col?.Members ?? []) {
                const path = member?.['@odata.id'];
                if (typeof path === 'string') await client.raw('DELETE', path);
              }
            } catch {
              /* best effort */
            }
            await sleep(1500);
            continue;
          }
        }
        if (!(await hasForm())) return;
      }
    } catch {
      /* login is best effort */
    } finally {
      this.webLoginBusy = false;
    }
  }

  toggleWeb(): { view: WebContentsView; open: boolean; created: boolean } {
    const created = !this.webView;
    const view = this.ensureWebView();
    this.webOpen = !this.webOpen;
    if (this.lastBounds) view.setBounds(this.lastBounds);
    if (this.webOpen) void this.dismissWebWarnings();
    return { view, open: this.webOpen, created };
  }

  snapshot(): SessionSnapshot {
    return {
      id: this.id,
      name: this.device.name || this.device.host,
      vendor: this.device.vendor,
      model: this.device.model,
      host: this.device.host,
      state: this.state,
      detail: this.detail,
      serial: this.device.serial,
      license: this.device.license,
      external: !!this.consoleWin,
      canvas: this.canvas,
      health: this.healthState,
      healthNote: this.healthNote,
      webOpen: this.webOpen,
      startedAt: this.startedAt || undefined,
    };
  }

  private async captureDebugShots(): Promise<void> {
    try {
      const dir = path.join(app.getPath('userData'), 'debug-shots');
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 12; i += 1) {
        await sleep(800);
        if (this.disposed) return;
        const img = await this.view.webContents.capturePage().catch(() => null);
        if (img && !img.isEmpty()) {
          fs.writeFileSync(path.join(dir, `${this.id}-${String(i).padStart(2, '0')}.png`), img.toPNG());
        }
      }
      debugSession({ event: 'debug-shots-done', id: this.id });
    } catch {
      /* ignore */
    }
  }

  private safeUrl(): string {
    try {
      const u = new URL(this.view.webContents.getURL());
      return `${u.origin}${u.pathname}`;
    } catch {
      return '';
    }
  }

  async capture(): Promise<Buffer | null> {
    if (this.disposed) return null;
    try {
      const wc = this.viewerActive && this.viewer ? this.viewer.webContents : this.view.webContents;
      const img = await wc.capturePage();
      return img.isEmpty() ? null : img.toPNG();
    } catch {
      return null;
    }
  }

  /** Navigate away so the BMC sees the console close and frees the KVM slot. */
  async releaseKvm(): Promise<void> {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      await Promise.race([wc.loadURL('about:blank'), sleep(800)]);
    } catch {
      /* ignore */
    }
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.downloadHandler) {
      try { this.view.webContents.session.off('will-download', this.downloadHandler); } catch { /* ignore */ }
      try {
        electronSession.fromPartition(this.webPartition()).off('will-download', this.downloadHandler);
      } catch {
        /* ignore */
      }
      this.downloadHandler = undefined;
    }
    this.stopHealth();
    this.releaseDellSessions();
    this.stopViewerInputGuard();
    this.stopViewerFitWatch();
    this.stopDellSessionWatch();
    if (this.fitRetry) clearTimeout(this.fitRetry);
    this.fitRetry = undefined;
    if (this.manualTimer) clearInterval(this.manualTimer);
    this.manualTimer = undefined;
    try {
      this.consoleWin?.close();
    } catch {
      /* ignore */
    }
    for (const v of [this.view, this.webView, this.viewer]) {
      try {
        if (v) sessionsByWebContents.delete(v.webContents.id);
      } catch {
        /* ignore */
      }
    }
    const views = [this.view, this.webView, this.viewer].filter(Boolean) as WebContentsView[];
    this.webView = null;
    this.viewer = undefined;
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      for (const v of views) {
        try {
          this.win.contentView.removeChildView(v);
        } catch {
          /* ignore */
        }
        try {
          if (!v.webContents.isDestroyed()) v.webContents.close();
        } catch {
          /* ignore */
        }
      }
    };
    if (views.every((v) => v.webContents.isDestroyed())) {
      finish();
      return;
    }
    for (const v of views) {
      if (v.webContents.isDestroyed()) continue;
      v.webContents.loadURL('about:blank').catch(() => undefined);
    }
    setTimeout(finish, 200);
    setTimeout(finish, 1200);
  }
}
