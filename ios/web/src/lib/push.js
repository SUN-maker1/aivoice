/**
 * Web Push（iPhone 通知）：助手网页添加到主屏幕后就是一个"应用"，
 * 用标准 Web Push 通道接收服务端的通知，不需要装任何第三方 App。
 *
 * iOS 要求：
 * - 必须从主屏幕图标（standalone 模式）打开页面才能订阅推送
 * - 授权必须发生在用户手势里（设置页的开关点击即是）
 * - 页面必须通过 HTTPS 访问（隧道域名满足）
 */
import { state } from './state';
import { apiHeaders, withToken } from './api';
function urlB64ToUint8Array(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const base64 = (b64 + pad).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const buf = new ArrayBuffer(raw.length);
    const out = new Uint8Array(buf);
    for (let i = 0; i < raw.length; i++)
        out[i] = raw.charCodeAt(i);
    return out;
}
export function isStandalone() {
    return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}
export async function pushReady() {
    const supported = typeof Notification !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window;
    const standalone = isStandalone();
    let enabled = false;
    if (supported) {
        try {
            const reg = await navigator.serviceWorker.getRegistration();
            const sub = reg ? await reg.pushManager.getSubscription() : null;
            enabled = !!sub;
        }
        catch {
            enabled = false;
        }
    }
    return { supported, standalone, enabled };
}
export async function enablePush() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        return { ok: false, error: '此浏览器不支持推送' };
    }
    if (!isStandalone()) {
        return {
            ok: false,
            error: '请先用 iPhone Safari 的「分享 → 添加到主屏幕」把助手装成应用，再从主屏幕图标打开本页，回来开启通知',
        };
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
        return { ok: false, error: '通知权限未授予（可在系统设置 → 通知里打开）' };
    }
    try {
        await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
    }
    catch (e) {
        return { ok: false, error: 'Service Worker 注册失败：' + (e.message || e.name) };
    }
    const vapid = String(state.cfg.vapid_public || '');
    if (!vapid) {
        return { ok: false, error: '服务端推送密钥未就绪，重启服务后重试' };
    }
    let sub;
    try {
        sub = await navigator.serviceWorker.ready.then((r) => r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(vapid) }));
    }
    catch (e) {
        return { ok: false, error: '订阅失败：' + (e.message || e.name) };
    }
    try {
        const res = await fetch(withToken('/api/push/subscribe'), {
            method: 'POST',
            headers: apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(sub.toJSON()),
        });
        const j = await res.json();
        if (!j?.ok)
            return { ok: false, error: j?.error || '订阅保存失败' };
        return { ok: true, error: '' };
    }
    catch (e) {
        return { ok: false, error: '订阅上传失败：' + (e.message || e.name) };
    }
}
export async function disablePush() {
    try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        const endpoint = sub?.endpoint || '';
        if (sub)
            await sub.unsubscribe();
        if (endpoint) {
            await fetch(withToken('/api/push/unsubscribe'), {
                method: 'POST',
                headers: apiHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ endpoint }),
            });
        }
        return { ok: true, error: '' };
    }
    catch (e) {
        return { ok: false, error: e.message || String(e) };
    }
}
