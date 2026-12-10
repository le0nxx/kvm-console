import RFB from './novnc/core/rfb.js';

const q = new URLSearchParams(location.search);
const url = q.get('url');
const password = q.get('password') || '';
const backdrop = q.get('bg') || '#07090f';
const hint = document.getElementById('hint');
const loading = document.getElementById('loading');

const fail = (msg) => {
  hint.classList.remove('hidden');
  hint.textContent = msg;
  if (loading) {
    loading.classList.remove('hidden');
    const t = document.getElementById('loading-text');
    if (t) t.textContent = msg;
    const sp = loading.querySelector('.spinner');
    if (sp) sp.style.display = 'none';
  }
  document.title = 'VNC error';
  document.body.dataset.state = 'error';
  document.body.dataset.error = msg;
};

if (!url) {
  fail('缺少 VNC 地址');
} else {
  try {
    document.documentElement.style.background = backdrop;
    document.body.style.background = backdrop;
    const screenEl = document.getElementById('screen');
    if (screenEl) screenEl.style.background = backdrop;
    const rfb = new RFB(document.getElementById('screen'), url, {
      credentials: { password },
      wsProtocols: ['binary'],
    });
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.background = backdrop;
    window.__rfb = rfb;
    rfb.addEventListener('connect', () => {
      hint.classList.add('hidden');
      loading?.classList.add('hidden');
      document.title = 'VNC connected';
      document.body.dataset.state = 'connected';
    });
    rfb.addEventListener('disconnect', (e) => {
      // A "clean" close still means the console is gone (idle timeout, another
      // client taking over, BMC restart). Report it so the host reconnects
      // instead of leaving a dead picture that looks connected.
      if (e.detail && e.detail.clean) {
        hint.classList.remove('hidden');
        hint.textContent = '控制台会话已结束';
        document.title = 'VNC disconnected';
        document.body.dataset.state = 'disconnected';
        return;
      }
      fail('VNC 连接已断开');
    });
    rfb.addEventListener('credentialsrequired', () => {
      try { rfb.sendCredentials({ password }); } catch (err) {}
    });
    window.__rfb = rfb;
  } catch (err) {
    fail('VNC 连接失败：' + (err && err.message ? err.message : err));
  }
}
