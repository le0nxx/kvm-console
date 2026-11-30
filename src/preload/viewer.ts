/*
 * Preload for the embedded AMI MegaRAC HTML5 viewer.
 *
 * The vendor opens `viewer.html` as a popup and then writes privilege globals
 * onto the returned window. Embedded in a WebContentsView there is no opener,
 * so we recreate that environment here (contextIsolation is off for this view
 * so these assignments land on the page's own window) and silence the blocking
 * alert() the firmware shows while it is still on the default password.
 */
import { ipcRenderer } from 'electron';

interface ViewerSeed {
  priv: number;
  kvm: number;
  vmedia: number;
  storage: Record<string, string>;
  flags: Record<string, unknown>;
}

const arg = (name: string): string => {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
};

const num = (value: string, fallback: number): number => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

let seed: ViewerSeed | null = null;
try {
  seed = ipcRenderer.sendSync('session:viewerSeed') as ViewerSeed | null;
} catch {
  seed = null;
}

// The firmware reads the login session (username, privilege, KVM access) from
// sessionStorage, which a real popup inherits from its opener. A view we create
// ourselves starts empty, and the console then reports "HTML5 KVM isn't
// available", so seed it before any page script runs.
if (seed?.storage) {
  try {
    for (const [key, value] of Object.entries(seed.storage)) {
      sessionStorage.setItem(key, value);
    }
  } catch {
    /* storage can be blocked */
  }
}

const page = window as unknown as Record<string, unknown>;

page.privilege_id = seed?.priv ?? num(arg('kvm-priv'), 2);
page.kvm_access = seed?.kvm ?? num(arg('kvm-kvm'), 1);
page.vmedia_access = seed?.vmedia ?? num(arg('kvm-vmedia'), 0);
page.name = 'H5Viewer';

// The dashboard exposes OEM switches on `window.CONSTANTS` and the viewer
// reads them through `window.opener`. Most importantly KVM_SESS_RECON_FLG
// makes it prefix the console handshake with CMD_CONNECTION_COMPLETE_PKT;
// without that prefix this AMD/AMI KVM drops the socket right after the
// first packet.
const flags = seed?.flags ?? {};
page.CONSTANTS = Object.assign({}, (page.CONSTANTS as Record<string, unknown>) ?? {}, flags);
if (flags.KVM_SESS_RECON_FLG) page.reconnect_enabled = true;
if (flags.VMEDIA_MAX_COUNT_FLAG) page.kvm_media_dev_count = true;
if (flags.HOST_CURSOR_ENABLED_FLAG) page.host_cursor_enabled_default = true;

// The firmware's warning dialog blocks the console until dismissed; let the
// console continue instead of hanging on an unattended popup.
page.alert = () => undefined;
page.confirm = () => true;

// Behave like the popup the firmware expects: a truthy opener, and the window
// management calls it makes on the popup handle.
page.close = () => undefined;
page.moveTo = () => undefined;
page.resizeTo = () => undefined;
try {
  Object.defineProperty(page, 'opener', { configurable: true, get: () => page });
} catch {
  /* ignore */
}
