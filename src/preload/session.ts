import { contextBridge, ipcRenderer } from 'electron';
import { installWebLoadingCover } from './web-loading';

// The management page is pre-opened in the background; the pane shows a
// themed loading cover on every boot (including the post-login navigation)
// instead of a black void. Lifted by the cover itself on `load`.
const arg = (name: string): string => {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
};
if (arg('kvm-loading')) {
  try {
    installWebLoadingCover(document, window, {
      theme: arg('kvm-loading-theme') === 'light' ? 'light' : 'dark',
      host: arg('kvm-loading-host'),
    });
  } catch {
    /* the cover is cosmetic */
  }
}

// Remote BMC pages have their own keyboard handlers; capture configured app
// shortcuts before the page sees them, regardless of which console has focus.
window.addEventListener(
  'keydown',
  (event) => {
    if (event.defaultPrevented) return;
    if (!event.ctrlKey && !event.altKey && !event.metaKey) return;
    let handled = false;
    try {
      handled = ipcRenderer.sendSync('shortcut-key', {
        control: event.ctrlKey,
        shift: event.shiftKey,
        alt: event.altKey,
        meta: event.metaKey,
        key: event.key,
        code: event.code,
      }) === true;
    } catch {
      handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  },
  true,
);

const jsDialog = (kind: 'alert' | 'confirm' | 'prompt', message: string, defaultValue?: string): unknown => {
  try {
    return ipcRenderer.sendSync('session:js-dialog', {
      kind,
      message: String(message ?? ''),
      defaultValue: defaultValue === undefined ? '' : String(defaultValue),
    });
  } catch {
    return kind === 'alert' ? true : kind === 'prompt' ? null : false;
  }
};

// Lets vendor pages hand their popup console URL to the host so it can be
// embedded in the tile instead of a separate window (AMI MegaRAC viewer.html).
// The dialogs are blocked inside these views (disableDialogs), which silently
// breaks firmware confirmations such as AMI/Inspur's Save button; route them to
// a real message box in the main process instead.
contextBridge.exposeInMainWorld('__kvmHost', {
  embedViewer: (url: string) => ipcRenderer.send('session:openViewer', url),
  dialog: {
    alert: (message: string) => {
      jsDialog('alert', message);
    },
    confirm: (message: string) => jsDialog('confirm', message) === true,
    prompt: (message: string, defaultValue?: string) => {
      const answer = jsDialog('prompt', message, defaultValue);
      return typeof answer === 'string' ? answer : null;
    },
  },
});
