/*
 * Preload for the embedded AMI MegaRAC HTML5 viewer.
 *
 * The vendor opens `viewer.html` as a popup and then writes privilege globals
 * onto the returned window. Embedded in a WebContentsView there is no opener,
 * so we recreate that environment here (contextIsolation is off for this view
 * so these assignments land on the page's own window) and silence the blocking
 * alert() the firmware shows while it is still on the default password.
 */
const arg = (name: string): string => {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
};

const num = (value: string, fallback: number): number => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

const page = window as unknown as Record<string, unknown>;

page.privilege_id = num(arg('kvm-priv'), 2);
page.kvm_access = num(arg('kvm-kvm'), 1);
page.vmedia_access = num(arg('kvm-vmedia'), 0);
page.name = 'H5Viewer';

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
