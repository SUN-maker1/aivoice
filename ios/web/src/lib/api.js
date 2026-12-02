import { state, toast, ui, codeView } from './state';
/** 所有 /api 请求统一带上访问口令头 */
export function apiHeaders(extra) {
    const h = { ...(extra || {}) };
    if (state.accessToken)
        h['X-Access-Token'] = state.accessToken;
    return h;
}
/** GET 类请求（音频/WebSocket）用查询参数带口令 */
export function withToken(url) {
    if (!state.accessToken)
        return url;
    return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(state.accessToken);
}
export function saveToken(token) {
    state.accessToken = token.trim();
    if (state.accessToken)
        localStorage.setItem('aivoice.token', state.accessToken);
    else
        localStorage.removeItem('aivoice.token');
}
async function jsonFetch(url, init) {
    const res = await fetch(url, { cache: 'no-store', ...init, headers: apiHeaders(init?.headers) });
    let body = null;
    try {
        body = await res.json();
    }
    catch {
        body = null;
    }
    return { res, body };
}
export async function loadConfig() {
    let failed = false;
    try {
        const { res, body } = await jsonFetch('/api/config');
        if (res.status === 401) {
            ui.tokenPrompt = true;
            state.cfg = {};
            return;
        }
        if (!res.ok)
            throw new Error('config ' + res.status);
        state.cfg = body || {};
        ui.tokenPrompt = false;
    }
    catch {
        state.cfg = {};
        failed = true;
    }
    state.speakOn = state.cfg.tts_enabled !== false;
    if (!failed && !state.cfg.has_key && !localStorage.getItem('aivoice.seen')) {
        setTimeout(() => {
            ui.settings = true;
            ui.scrim = true;
            localStorage.setItem('aivoice.seen', '1');
        }, 500);
    }
}
export async function postConfig(body) {
    const { res, body: j } = await jsonFetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (j && j.config)
        state.cfg = j.config;
    return { ok: res.ok && !!j?.ok, error: j?.error || '', body: j };
}
export async function loadProviders() {
    try {
        const { res, body } = await jsonFetch('/api/providers');
        if (!res.ok)
            throw new Error('providers ' + res.status);
        state.providers = Array.isArray(body) ? body : [];
    }
    catch {
        state.providers = [];
    }
    if (!state.openGroups.size && activeProviderId())
        state.openGroups.add(activeProviderId());
}
export function activeProviderId() {
    return (state.cfg.active && state.cfg.active.provider) || '';
}
export function providerHost(url) {
    const value = (url || '').trim();
    if (!value)
        return '尚未填写接口地址';
    try {
        return new URL(value).host || value;
    }
    catch {
        return value.replace(/^https?:\/\//i, '').split('/')[0];
    }
}
export async function selectModel(providerId, model) {
    try {
        const { res, body } = await jsonFetch('/api/active', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: providerId, model }),
        });
        if (!res.ok || !body?.ok) {
            toast(body?.error || '切换失败');
            return false;
        }
        state.cfg = body.config;
        state.openGroups.add(providerId);
        closeModelSheet();
        toast('已切换到 ' + model);
        return true;
    }
    catch (e) {
        toast('切换失败：' + e.message);
        return false;
    }
}
export async function updateProviderModels(providerId, models) {
    const { res, body } = await jsonFetch('/api/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: providerId, models }),
    });
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '保存模型失败');
    state.providers = body.providers || state.providers;
    state.openGroups.add(providerId);
}
/** 保存单个模型的能力标签 / 上下文窗口 / 思考强度（传 null 表示恢复自动） */
export async function saveModelMeta(providerId, model, patch) {
    const { res, body } = await jsonFetch(`/api/providers/${providerId}/model_meta`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, ...patch }),
    });
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '保存失败');
    await loadProviders();
    const cfg = await jsonFetch('/api/config');
    if (cfg.body)
        state.cfg = cfg.body;
    return body.meta;
}
export async function refreshProvider(id, silent) {
    try {
        const { body } = await jsonFetch(`/api/providers/${id}/refresh`, { method: 'POST' });
        if (!body?.ok) {
            if (!silent)
                toast(body?.error || '获取模型失败', 3200);
            return body;
        }
        await loadProviders();
        if (!silent)
            toast('已获取 ' + (body.models || []).length + ' 个模型');
        return body;
    }
    catch (e) {
        if (!silent)
            toast('获取失败：' + e.message);
        return null;
    }
}
export async function saveProvider(payload) {
    const { res, body } = await jsonFetch('/api/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '保存失败');
    return body;
}
export async function deleteProvider(id) {
    const { res, body } = await jsonFetch(`/api/providers/${id}`, { method: 'DELETE' });
    if (!res.ok || !body?.ok) {
        toast(body?.error || '删除失败');
        return false;
    }
    const cfg = await jsonFetch('/api/config');
    if (cfg.body)
        state.cfg = cfg.body;
    state.openGroups.delete(id);
    await loadProviders();
    return true;
}
/* ---------------- 弹层开关（原版直接改 class，这里改响应式） ---------------- */
export function openDrawer() {
    ui.drawer = true;
    ui.scrim = true;
}
export function closeDrawer() {
    ui.drawer = false;
    if (!ui.settings && !ui.modelSheet && !ui.toolSheet)
        ui.scrim = false;
}
export function openSettings(fresh = false) {
    ui.settings = true;
    ui.scrim = true;
    if (fresh)
        setTimeout(() => document.querySelector('#cfgBaseUrl')?.focus(), 260);
}
export function closeSettings() {
    ui.settings = false;
    if (!ui.modelSheet && !ui.toolSheet && !ui.kbSheet && !ui.fsSheet)
        ui.scrim = false;
}
export function openModelSheet() {
    state.editingProvider = null;
    ui.modelSheet = true;
    ui.scrim = true;
    loadProviders();
}
export function closeModelSheet() {
    ui.modelSheet = false;
    state.editingProvider = null;
    if (!ui.settings && !ui.toolSheet && !ui.kbSheet && !ui.fsSheet)
        ui.scrim = false;
}
export function openToolSheet() {
    ui.toolSheet = true;
    ui.scrim = true;
}
export function closeToolSheet() {
    ui.toolSheet = false;
    if (!ui.settings && !ui.modelSheet && !ui.kbSheet && !ui.fsSheet)
        ui.scrim = false;
}
export function openFsSheet() {
    closeToolSheet();
    ui.fsSheet = true;
    ui.scrim = true;
}
export function closeFsSheet() {
    ui.fsSheet = false;
    if (!ui.settings && !ui.toolSheet)
        ui.scrim = false;
}
export function openWsSheet() {
    ui.wsSheet = true;
    ui.scrim = true;
    void loadWorkspaces();
}
export function closeWsSheet() {
    ui.wsSheet = false;
    if (!ui.settings && !ui.toolSheet && !ui.modelSheet && !ui.kbSheet && !ui.fsSheet && !ui.pair && !codeView.open)
        ui.scrim = false;
}
/* ---------------- 手机连接（扫码关联电脑端） ---------------- */
export function openPairSheet() {
    ui.pair = true;
    ui.scrim = true;
}
export function closePairSheet() {
    ui.pair = false;
    if (!ui.settings && !ui.toolSheet && !ui.modelSheet && !ui.kbSheet && !ui.fsSheet && !ui.wsSheet && !codeView.open)
        ui.scrim = false;
}
/** 设备 ID：同一台手机保持稳定，重装应用/清缓存才会变 */
function deviceId() {
    let id = localStorage.getItem('aivoice.deviceId') || '';
    if (!id) {
        id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        localStorage.setItem('aivoice.deviceId', id);
    }
    return id;
}
/** 从 UA 推断设备显示名：iPhone · Safari / Android · Chrome / Windows · Edge … */
export function deviceLabel() {
    const ua = navigator.userAgent;
    let os = '手机';
    if (/iPhone/i.test(ua))
        os = 'iPhone';
    else if (/iPad/i.test(ua))
        os = 'iPad';
    else if (/Android/i.test(ua))
        os = 'Android';
    else if (/Macintosh/i.test(ua))
        os = 'Mac';
    else if (/Windows/i.test(ua))
        os = 'Windows';
    let br = '';
    if (/MicroMessenger/i.test(ua))
        br = ' · 微信';
    else if (/Edg\//i.test(ua))
        br = ' · Edge';
    else if (/Chrome\//i.test(ua))
        br = ' · Chrome';
    else if (/Firefox\//i.test(ua))
        br = ' · Firefox';
    else if (/Safari\//i.test(ua))
        br = ' · Safari';
    return os + br;
}
/** 配对心跳：打开页面立即一次，之后每 25s 一次（服务端 90s 无心跳算离线） */
export async function pairPing() {
    if (!state.accessToken)
        return;
    try {
        await fetch('/api/pair', {
            method: 'POST',
            headers: apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ device_id: deviceId(), name: deviceLabel(), platform: navigator.platform || '' }),
        });
    }
    catch {
        /* 心跳失败静默：下一轮再试 */
    }
}
let pairTimer;
export function startPairHeartbeat() {
    void pairPing();
    if (!pairTimer)
        pairTimer = setInterval(() => void pairPing(), 25000);
}
/** 电脑端面板轮询：已登记的设备及在线状态 */
export async function pairDevices() {
    try {
        const { res, body } = await jsonFetch('/api/pair/list');
        if (res.ok && Array.isArray(body?.devices))
            return body.devices;
    }
    catch {
        /* 服务不可达时返回空列表 */
    }
    return [];
}
export function closeCodeViewer() {
    codeView.open = false;
    codeView.tree = false;
    if (!ui.settings && !ui.toolSheet && !ui.modelSheet && !ui.kbSheet && !ui.fsSheet && !ui.wsSheet)
        ui.scrim = false;
}
export function openKbSheet() {
    closeToolSheet();
    ui.kbSheet = true;
    ui.scrim = true;
}
export function closeKbSheet() {
    ui.kbSheet = false;
    if (!ui.settings && !ui.toolSheet)
        ui.scrim = false;
}
export function closeAll() {
    closeDrawer();
    closeSettings();
    closeModelSheet();
    closeToolSheet();
    closeKbSheet();
    closeFsSheet();
    closeWsSheet();
    closePairSheet();
    closeCodeViewer();
    ui.scrim = false;
}
/* ---------------- 工作区（AI 直接读写电脑文件夹） ---------------- */
export async function loadWorkspaces() {
    try {
        const { res, body } = await jsonFetch('/api/ws');
        if (res.ok && Array.isArray(body?.workspaces))
            state.workspaces = body.workspaces;
        return state.workspaces;
    }
    catch {
        return state.workspaces;
    }
}
export async function createWorkspace(path, name) {
    const { res, body } = await jsonFetch('/api/ws', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, name }),
    });
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '创建失败');
    await loadWorkspaces();
    return state.workspaces.find((w) => w.id === body.id) || null;
}
export async function deleteWorkspace(id) {
    const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '删除失败');
    state.workspaces = state.workspaces.filter((w) => w.id !== id);
}
/** 改工作区的写入权限档位（ask/auto/full），成功后同步本地缓存 */
export async function setWsPerm(id, perm) {
    const { res, body } = await jsonFetch('/api/ws', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wsid: id, perm }),
    });
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '设置失败');
    const w = state.workspaces.find((x) => x.id === id);
    if (w)
        w.perm = perm;
}
/** 浏览电脑文件夹（新建工作区时选目录）；path 为空返回入口列表 */
export async function listFs(path) {
    const { res, body } = await jsonFetch('/api/fs/list?path=' + encodeURIComponent(path));
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '读取失败');
    return body;
}
export async function wsTree(wsid) {
    const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(wsid) + '/tree');
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '读取文件树失败');
    return Array.isArray(body.entries) ? body.entries : [];
}
export async function wsFile(wsid, path) {
    const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(wsid) + '/file?path=' + encodeURIComponent(path));
    if (!res.ok || !body?.ok)
        throw new Error(body?.error || '读取失败');
    return body;
}
/** 打开 IDE 风格代码阅读器（只读），withTree=true 同时展开左侧文件树；path 为空 = 浏览模式（只开文件树） */
export async function openCodeViewer(wsid, path, withTree = false) {
    codeView.open = true;
    codeView.wsId = wsid;
    codeView.path = path;
    codeView.tree = withTree;
    codeView.name = path.split('/').pop() || path;
    codeView.text = '';
    codeView.error = '';
    codeView.truncated = false;
    if (!path) {
        // 浏览模式：不取文件，编辑区显示欢迎页
        codeView.loading = false;
        return;
    }
    codeView.loading = true;
    try {
        const f = await wsFile(wsid, path);
        codeView.text = f.text;
        codeView.truncated = f.truncated;
        codeView.name = f.name;
    }
    catch (e) {
        codeView.error = e?.message || String(e);
    }
    finally {
        codeView.loading = false;
    }
}
/** 回应 AI 的写文件确认卡：ok=true 才真正落盘 */
export async function answerConfirm(id, ok) {
    try {
        await jsonFetch('/api/tool_confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, ok }),
        });
    }
    catch {
        /* 服务端 300s 超时同样按拒绝处理 */
    }
    if (state.pendingConfirm?.id === id)
        state.pendingConfirm = null;
}
/** 回应 AI 的方案选择卡：选了 option_id，或写了自定义回答（都不填＝取消） */
export async function answerChoice(id, optionId, custom) {
    try {
        await jsonFetch('/api/answer-choice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, option_id: optionId, custom }),
        });
    }
    catch {
        /* 服务端 300s 超时同样视为放弃 */
    }
    if (state.pendingChoice?.id === id)
        state.pendingChoice = null;
}
export async function loadKbDocs(q, folder) {
    try {
        const { res, body } = await jsonFetch(`/api/kb/docs?q=${encodeURIComponent(q)}&folder=${encodeURIComponent(folder)}`);
        return res.ok && Array.isArray(body?.docs) ? body.docs : [];
    }
    catch {
        return [];
    }
}
export async function loadKbFolders() {
    try {
        const { res, body } = await jsonFetch('/api/kb/folders');
        return res.ok && Array.isArray(body?.folders) ? body.folders : [];
    }
    catch {
        return [];
    }
}
export async function addKbDoc(payload) {
    return postJson('/api/kb/docs', payload);
}
export async function uploadKbFile(file, folder) {
    const fd = new FormData();
    fd.append('file', file);
    if (folder)
        fd.append('folder', folder);
    try {
        const res = await fetch(withToken('/api/kb/upload'), { method: 'POST', headers: apiHeaders(), body: fd });
        const j = await res.json().catch(() => null);
        if (!res.ok || !j)
            throw new Error('HTTP ' + res.status);
        return j;
    }
    catch (e) {
        return { ok: false, error: e?.message || '上传失败' };
    }
}
export async function getKbDoc(id) {
    try {
        const { res, body } = await jsonFetch(`/api/kb/docs/${id}`);
        return res.ok && body?.doc ? body.doc : null;
    }
    catch {
        return null;
    }
}
export async function delKbDoc(id) {
    const { res, body: j } = await jsonFetch('/api/kb/docs/' + id, { method: 'DELETE' });
    if (!res.ok || !j?.ok)
        throw new Error(j?.error || '删除失败');
}
export async function loadFileShares() {
    try {
        const { res, body } = await jsonFetch('/api/files_shares');
        return res.ok && Array.isArray(body?.shares) ? body.shares : [];
    }
    catch {
        return [];
    }
}
export async function addFileShare(payload) {
    return postJson('/api/files_shares', payload);
}
export async function delFileShare(id) {
    const { res, body: j } = await jsonFetch('/api/files_shares/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!res.ok || !j?.ok)
        throw new Error(j?.error || '删除失败');
}
export async function loadServerInfo() {
    try {
        const { res, body } = await jsonFetch('/api/server_info');
        return res.ok && body?.lan ? body : null;
    }
    catch {
        return null;
    }
}
async function postJson(url, payload) {
    const { res, body } = await jsonFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
    });
    // 4xx/5xx 或没有 JSON 体才算异常；业务上的 ok=false 由调用方按提示处理
    if (!res.ok || !body || typeof body !== 'object')
        throw new Error(body?.error || 'HTTP ' + res.status);
    return body;
}
export async function loadMcp() {
    try {
        const { body } = await jsonFetch('/api/mcp');
        return Array.isArray(body) ? body : [];
    }
    catch {
        return [];
    }
}
export async function loadMcpPresets() {
    try {
        const { body } = await jsonFetch('/api/mcp/presets');
        return Array.isArray(body) ? body : [];
    }
    catch {
        return [];
    }
}
/** 添加/更新服务器。连不上也已经保存了，调用方根据 ok / error 分别提示。 */
export async function saveMcpServer(payload) {
    return postJson('/api/mcp/servers', payload);
}
export async function importMcpServers(text) {
    return postJson('/api/mcp/servers/import', { text });
}
export async function toggleMcpServer(name) {
    return postJson(`/api/mcp/servers/${encodeURIComponent(name)}/toggle`, {});
}
export async function reconnectMcpServer(name) {
    return postJson(`/api/mcp/servers/${encodeURIComponent(name)}/reconnect`, {});
}
export async function delMcpServer(name) {
    const { res, body: j } = await jsonFetch('/api/mcp/servers/' + encodeURIComponent(name), { method: 'DELETE' });
    if (!res.ok || !j?.ok)
        throw new Error(j?.error || '删除失败');
}
/** 手动调用一个 MCP 工具（设置页试一试）；args 是 JSON 字符串，空串表示无参数 */
export async function callMcpTool(server, tool, args) {
    return postJson('/api/mcp/call', {
        server,
        tool,
        arguments: args,
    });
}
export async function loadBalance() {
    try {
        const { body } = await jsonFetch('/api/billing/balance');
        return body && Array.isArray(body.rows) ? body.rows : [];
    }
    catch {
        return [];
    }
}
export async function loadBillingUsage(days = 30, range) {
    try {
        const qs = range?.start && range?.end ? `start=${encodeURIComponent(range.start)}&end=${encodeURIComponent(range.end)}` : `days=${days}`;
        const { res, body } = await jsonFetch(`/api/billing/usage?${qs}`);
        return res.ok && body?.total ? body : null;
    }
    catch {
        return null;
    }
}
export async function loadPrices() {
    try {
        const { res, body } = await jsonFetch('/api/billing/prices');
        return res.ok && Array.isArray(body?.prices) ? body.prices : [];
    }
    catch {
        return [];
    }
}
export async function setPrice(model, p) {
    return postJson('/api/billing/prices', { model, ...p });
}
export async function clearPrice(model) {
    return postJson('/api/billing/prices', { model, clear: true });
}
/** 从运营商站点拉它公布的单价（目前支持 NewAPI 系聚合站，如 easydata） */
export async function refreshPrices(providerId) {
    return postJson('/api/billing/prices/refresh', { provider_id: providerId });
}
