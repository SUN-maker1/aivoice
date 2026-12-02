"use strict";
/**
 * 扫码关联引导：必须在 state.ts 之前执行（main.ts 里最先 import 本模块）。
 *
 * 电脑端「手机连接」面板给出的配对链接带 ?token=xxx（AccessAuth 兼容查询参数），
 * 手机扫码第一次打开时把口令写进 localStorage，之后所有请求正常带上；
 * 顺手清掉地址栏参数，避免口令留在浏览器历史里。
 */
try {
    const qs = new URLSearchParams(location.search);
    const t = qs.get('token');
    if (t) {
        localStorage.setItem('aivoice.token', t);
        qs.delete('token');
        const rest = qs.toString();
        history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
        // 本次会话标记「扫码进来」：App 挂载后弹一次提示（不落 localStorage，防止以后每次打开都弹）
        sessionStorage.setItem('aivoice.paired', '1');
    }
    // 扫码配对 v2：二维码带 ?join=加入码（不带主口令）。PairJoin 全屏页接管首屏：
    // 手机显示 4 位确认码 → 电脑端核对后点「允许」→ 服务端签发设备令牌
    const join = qs.get('join');
    if (join) {
        sessionStorage.setItem('aivoice.joinCode', join.toUpperCase());
        qs.delete('join');
        const rest = qs.toString();
        history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
    }
    // 配对链接带 #ws：打开后自动弹工作区面板，扫码直达「绑工作区 → 下发任务」
    if (/#ws\b|[#&]ws(?=$|[&=])/.test(location.hash)) {
        sessionStorage.setItem('aivoice.openws', '1');
    }
}
catch {
    /* 隐私模式等极端场景解析失败不影响正常启动 */
}
