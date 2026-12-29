// 工作区预览：只读预览票据（HMAC，不暴露主口令到预览 URL）与沙箱内 postMessage 桥注入。
import { createHmac, timingSafeEqual } from 'node:crypto'
import { loadConfig, type ConfigStore } from '../../config.js'

export function previewTicketFor(store: ConfigStore, wsId: string): string {
  const secret = String(loadConfig(store).access_token || '')
  return createHmac('sha256', secret).update('aivoice-preview-ws:' + String(wsId || '')).digest('hex').slice(0, 32)
}

export function previewTicketOk(store: ConfigStore, wsId: string, ticket: string): boolean {
  if (!wsId || !ticket || ticket.length !== 32) return false
  const want = Buffer.from(previewTicketFor(store, wsId), 'utf8')
  const got = Buffer.from(String(ticket), 'utf8')
  if (want.length !== got.length) return false
  try { return timingSafeEqual(want, got) } catch { return false }
}

// 注入到预览 HTML 最前（<head> 后），在页面脚本执行前挂上错误/控制台采集与消息桥。
// 沙箱（opaque origin）与父页面跨源，双方只通过 postMessage 通信；桥只接受来自 window.parent 的指令。
// 支持桥内 canvas 截图像素兜底（在 rAF 页面渲染后导出，不依赖窗口前台可见，原生 capturePage 失败时也能出图）。
const PREVIEW_BRIDGE_JS = String.raw`(function(){
if (window.__aivoicePreviewBridgeLoaded) return;
window.__aivoicePreviewBridgeLoaded = true;
window.__aivoiceLogs = Array.isArray(window.__aivoiceLogs) ? window.__aivoiceLogs : [];
function pushLog(s){ try { window.__aivoiceLogs.push(String(s)); if (window.__aivoiceLogs.length > 80) window.__aivoiceLogs.splice(0, window.__aivoiceLogs.length - 80); } catch(e){} }
try {
  var oe = console.error.bind(console), ow = console.warn.bind(console);
  console.error = function(){ pushLog('ERROR ' + Array.prototype.slice.call(arguments).map(String).join(' ')); return oe.apply(null, arguments); };
  console.warn = function(){ pushLog('WARN ' + Array.prototype.slice.call(arguments).map(String).join(' ')); return ow.apply(null, arguments); };
} catch(e){}
window.addEventListener('error', function(e){ pushLog('ONERROR ' + (e.message || '') + ' @ ' + (e.filename || '') + ':' + (e.lineno || 0)); });
window.addEventListener('unhandledrejection', function(e){ pushLog('REJECT ' + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason)); });
function fillState(st){
  try {
    st.title = document.title || '';
    st.text = String((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').slice(0, 1500);
    st.log = (window.__aivoiceLogs || []).slice(-60);
    st.focused = !!document.hasFocus();
    if (typeof window.__aivoiceScore === 'number') st.score = window.__aivoiceScore;
    if (window.__aivoiceState !== undefined) st.state = window.__aivoiceState;
    if (window.__aivoiceResult !== undefined) st.result = window.__aivoiceResult;
  } catch (e) { if (!st.error) st.error = (e && e.message) ? e.message : String(e); }
  return st;
}
function sendBack(bridgeId, st){
  window.parent.postMessage({ __aivoicePreviewState: true, bridge_id: bridgeId, state: fillState(st) }, '*');
}
window.addEventListener('message', function(ev){
  if (ev.source !== window.parent) return;
  var d = ev.data;
  if (!d || d.__aivoicePreviewCmd !== true) return;
  var action = String(d.action || 'status');
  var bid = String(d.bridge_id || '');
  var st = { url: String(location.pathname || ''), control: 'idle', error: '' };
  if (action === 'screenshot' || action === 'view') {
    st.screenshot = '';
    var done = false;
    var finishShot = function(){
      if (done) return;
      done = true;
      try {
        var cs = Array.prototype.slice.call(document.querySelectorAll('canvas')).filter(function(c){ return c && c.width > 0 && c.height > 0; });
        cs.sort(function(a, b){ return ((b.clientWidth * b.clientHeight) || (b.width * b.height)) - ((a.clientWidth * a.clientHeight) || (a.width * a.height)); });
        var cv = cs[0];
        if (!cv) {
          st.error = '页面内没有可导出的 canvas 画布（若是纯 DOM 页面，请看附带的页面文本与运行日志）';
          sendBack(bid, st);
          return;
        }
        var scale = Math.min(1, 1280 / cv.width);
        var out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(cv.width * scale));
        out.height = Math.max(1, Math.round(cv.height * scale));
        var ctx = out.getContext('2d');
        ctx.drawImage(cv, 0, 0, out.width, out.height);
        st.screenshot = out.toDataURL('image/jpeg', 0.85);
        st.error = '';
      } catch (ce) {
        st.screenshot = '';
        st.error = '画布像素导出失败：' + ((ce && ce.message) || String(ce));
      }
      sendBack(bid, st);
    };
    try {
      if (window.requestAnimationFrame) {
        var fired = false;
        window.requestAnimationFrame(function(){ fired = true; finishShot(); });
        setTimeout(function(){ if (!fired) finishShot(); }, 600);
      } else { finishShot(); }
    } catch (e) { finishShot(); }
    return;
  }
  try {
    if (action === 'eval') {
      var val = window.eval(String(d.js || ''));
      st.eval_result = typeof val === 'string' ? val : JSON.stringify(val);
      pushLog('eval => ' + String(st.eval_result).slice(0, 200));
    } else if (action === 'key') {
      var key = String(d.key || '');
      var code = key.length === 1 ? 'Key' + key.toUpperCase() : key === 'Space' ? 'Space' : key;
      var target = document.activeElement || document;
      var opts = { key: key, code: code, bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent('keydown', opts));
      target.dispatchEvent(new KeyboardEvent('keyup', opts));
    } else if (action === 'click') {
      var sel = String(d.selector || '');
      var el = sel ? document.querySelector(sel) : document.elementFromPoint(Number(d.x) || 0, Number(d.y) || 0);
      if (!el) throw new Error(sel ? ('找不到元素 ' + sel) : '坐标处无元素');
      el.click();
    } else if (action === 'stop') {
      if (typeof window.__aivoiceStop === 'function') window.__aivoiceStop();
    }
  } catch (err) {
    st.error = (err && err.message) ? err.message : String(err);
  }
  sendBack(bid, st);
});
})();`

export function decoratePreviewHtml(html: string, previewDirUrl: string): string {
  const dir = previewDirUrl.endsWith('/') ? previewDirUrl : previewDirUrl + '/'
  // 根路径资源（如 Vite 构建出的 src="/assets/..."）改写到当前预览目录，避开主应用同源根路径 404；/api/... 保持原样
  let out = html.replace(/\b(src|href|poster)\s*=\s*(["'])\/(?!\/)([^"']*)\2/gi, (m, attr, q, p) => {
    if (p.startsWith('api/')) return m
    return `${attr}=${q}${dir}${p}${q}`
  })
  out = out.replace(/url\(\s*(['"]?)\/(?!\/)([^)'"]*)\1\s*\)/gi, (m, q, p) => {
    if (p.startsWith('api/')) return m
    return `url(${q}${dir}${p}${q})`
  })
  const bridgeTag = `<script>${PREVIEW_BRIDGE_JS}</script>`
  if (/<head(?:\s[^>]*)?>/i.test(out)) return out.replace(/<head(?:\s[^>]*)?>/i, (m) => m + bridgeTag)
  if (/<html(?:\s[^>]*)?>/i.test(out)) return out.replace(/<html(?:\s[^>]*)?>/i, (m) => m + bridgeTag)
  if (/^\s*<!doctype[^>]*>/i.test(out)) return out.replace(/^\s*<!doctype[^>]*>/i, (m) => m + bridgeTag)
  return bridgeTag + out
}
