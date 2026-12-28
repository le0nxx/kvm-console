/**
 * Loading cover for a management page that is still booting: a theme-coloured
 * backdrop with a spinner, so the pane is never a black (or white) void while
 * the vendor SPA loads. Installed from the web pane's preload so every
 * navigation gets one — including the post-login boot — and lifted as soon as
 * the document finishes loading.
 */

export interface WebLoadingOptions {
  theme: 'light' | 'dark';
  host: string;
}

const BACKDROP = { light: '#f4f6fb', dark: '#07090f' } as const;

/**
 * Show the cover over `doc` unless the document is already loaded. Returns
 * 'shown' when the cover is up, 'gone' when there was nothing to cover, and
 * 'pending' when the preload ran before the parser created `<html>` — the
 * cover is then mounted as soon as it appears (still before any paint).
 */
export function installWebLoadingCover(
  doc: Document,
  win: Window,
  opts: WebLoadingOptions,
): 'shown' | 'gone' | 'pending' {
  if (doc.readyState === 'complete') return 'gone';
  const mount = (): 'shown' => {
    const root = doc.documentElement;
    const bg = BACKDROP[opts.theme];
    const lift = () => {
      root.classList.remove('kvm-loading-light', 'kvm-loading-dark');
      root.removeAttribute('data-kvm-loading');
      doc.getElementById('__kvm_loading')?.remove();
      doc.getElementById('__kvm_loading_style')?.remove();
    };
    root.setAttribute('data-kvm-loading', opts.theme);
    root.classList.add(`kvm-loading-${opts.theme}`);

    const style = doc.createElement('style');
    style.id = '__kvm_loading_style';
    style.textContent =
      `html.kvm-loading-dark{background:${BACKDROP.dark} !important}` +
      `html.kvm-loading-light{background:${BACKDROP.light} !important}` +
      '@keyframes kvm_loading_spin{to{transform:rotate(360deg)}}';

    const box = doc.createElement('div');
    box.id = '__kvm_loading';
    box.style.cssText =
      `position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:${bg};` +
      'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;';
    const ring = doc.createElement('span');
    ring.style.cssText =
      'width:26px;height:26px;border-radius:50%;border:3px solid rgba(127,139,160,.35);' +
      'border-top-color:#4c8dff;animation:kvm_loading_spin .9s linear infinite;';
    const label = doc.createElement('div');
    label.style.cssText = 'font:12px system-ui,sans-serif;color:#9fb3cc;';
    label.textContent = opts.host ? `正在打开管理网页 · ${opts.host}` : '正在打开管理网页';
    box.append(ring, label);
    (doc.head || root).append(style, box);
    win.addEventListener('load', lift, { once: true });
    return 'shown';
  };

  if (doc.documentElement) return mount();
  // Preloads evaluate before the parser creates <html>; wait for it instead
  // of throwing into the void. The observer fires within milliseconds and
  // always before the page can paint anything.
  const observer = new MutationObserver(() => {
    if (!doc.documentElement) return;
    observer.disconnect();
    if (doc.readyState !== 'complete') mount();
  });
  observer.observe(doc, { childList: true });
  return 'pending';
}
