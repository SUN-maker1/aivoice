/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, reactive, ref, watch } from 'vue';
import { state, ui, toast, theme, setTheme } from '../lib/state';
import { postConfig, closeSettings, withToken, apiHeaders, loadProviders, saveToken, openModelSheet, loadMcp, loadMcpPresets, saveMcpServer, importMcpServers, toggleMcpServer, reconnectMcpServer, delMcpServer, callMcpTool, loadBalance, loadBillingUsage, loadPrices, setPrice, clearPrice, refreshPrices, } from '../lib/api';
import { enablePush, disablePush, pushReady } from '../lib/push';
import { stopSpeaking } from '../lib/tts';
import { useSheetDrag } from '../lib/sheetDrag';
const form = reactive({
    vision_model: '',
    system_prompt: '',
    temperature: 0.7,
    max_tokens: 0,
    asr_model: '',
    tts_model: '',
    tts_voice: 'alloy',
});
const saving = ref(false);
const tab = ref('assistant');
const TABS = [
    { id: 'assistant', label: '助手' },
    { id: 'billing', label: '费用' },
    { id: 'push', label: '通知' },
    { id: 'mcp', label: '扩展' },
    { id: 'general', label: '通用' },
];
function fill() {
    const c = state.cfg;
    form.vision_model = c.vision_model || '';
    form.system_prompt = c.system_prompt || '';
    form.temperature = c.temperature ?? 0.7;
    form.max_tokens = c.max_tokens ?? 0;
    form.asr_model = c.asr_model || '';
    form.tts_model = c.tts_model || '';
    form.tts_voice = c.tts_voice || 'alloy';
}
watch(() => ui.settings, (open) => {
    if (open) {
        fill();
        loadJobs();
        loadMemory();
        refreshPushStatus();
        mcpPollLeft = 20;
        loadPresets();
        refreshMcp();
    }
    else if (mcpPollTimer) {
        clearTimeout(mcpPollTimer);
        mcpPollTimer = null;
    }
});
// 切到「费用」页签时才去拉数据（要请求运营商接口，不必每次开设置都查一遍）
watch(tab, (t) => {
    if (t === 'billing' && ui.settings)
        refreshBilling();
});
function toggleTts() {
    state.speakOn = !state.speakOn;
    if (!state.speakOn)
        stopSpeaking();
}
async function save() {
    saving.value = true;
    try {
        const { ok, error } = await postConfig({
            vision_model: form.vision_model.trim(),
            system_prompt: form.system_prompt,
            temperature: Number(form.temperature),
            max_tokens: Number(form.max_tokens || 0),
            asr_model: form.asr_model.trim(),
            tts_model: form.tts_model.trim(),
            tts_voice: form.tts_voice,
            tts_enabled: state.speakOn,
        });
        if (ok)
            toast('已保存');
        else
            toast('保存失败：' + (error || '').slice(0, 80), 3600);
        closeSettings();
    }
    catch (e) {
        toast('保存失败：' + e.message);
    }
    finally {
        saving.value = false;
    }
}
/* ---------------- 访问口令 ---------------- */
/* ---------------- 访问口令 ---------------- */
function copyToken() {
    const t = state.cfg.access_token || '';
    if (!t) {
        toast('口令还没生成，保存设置后重试');
        return;
    }
    navigator.clipboard
        .writeText(t)
        .then(() => toast('已复制口令'))
        .catch(() => toast('复制失败，请手动选择文本'));
}
/* ---------------- 配置迁移（换电脑用） ---------------- */
const importInput = ref(null);
async function exportConfig() {
    try {
        const res = await fetch(withToken('/api/config/export'), { cache: 'no-store', headers: apiHeaders() });
        if (!res.ok)
            throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'aivoice-config-' + new Date().toISOString().slice(0, 10) + '.json';
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 3000);
        toast('已导出配置文件（内含密钥，请妥善保管）');
    }
    catch (e) {
        toast('导出失败：' + e.message);
    }
}
async function onImportFile(ev) {
    const input = ev.target;
    const file = input.files?.[0];
    input.value = '';
    if (!file)
        return;
    try {
        const data = JSON.parse(await file.text());
        const res = await fetch(withToken('/api/config/import'), {
            method: 'POST',
            headers: apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(data),
        });
        const j = await res.json().catch(() => null);
        if (!res.ok || !j?.ok)
            throw new Error(j?.error || 'HTTP ' + res.status);
        // 导入的配置带着旧电脑的口令，跟着切过去，这样两台设备口令一致、手机不用重输
        if (j.config?.access_token)
            saveToken(j.config.access_token);
        if (j.config)
            state.cfg = j.config;
        fill();
        loadProviders();
        toast('配置已导入，密钥和模型都恢复了');
    }
    catch (e) {
        toast('导入失败：' + e.message);
    }
}
/* ---------------- MCP 扩展工具 ---------------- */
const mcpServers = ref([]);
const mcpPresets = ref([]);
const mcpAddMode = ref('preset');
const mcpJson = ref('');
const mcpImporting = ref(false);
const mcpSavingName = ref('');
const confirmDel = ref('');
const openLogs = reactive({});
const mcpForm = reactive({
    editing: '',
    name: '',
    kind: 'stdio',
    command: '',
    args: '',
    env: '',
    url: '',
    headers: '',
});
const toolTest = reactive({ server: '', tool: '', desc: '', args: '', running: false, result: '', failed: false });
let mcpPollTimer = null;
let mcpPollLeft = 20;
let confirmTimer = null;
const argsExample = '参数：JSON 数组 ["-y","包名","路径"]，或直接写一行';
const jsonExample = '{\n  "mcpServers": {\n    "memory": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}';
const toolArgsExample = '参数 JSON，如 {"path": "笔记.txt"}；没有参数就留空';
async function refreshMcp() {
    mcpServers.value = await loadMcp();
    if (mcpPollTimer)
        clearTimeout(mcpPollTimer);
    mcpPollTimer = null;
    // 还有服务器在连接中：2 秒后再看一眼（最多 20 次），连上或失败就停
    if (ui.settings && mcpPollLeft > 0 && mcpServers.value.some((s) => s.status === 'starting' || s.connecting)) {
        mcpPollLeft -= 1;
        mcpPollTimer = setTimeout(() => refreshMcp(), 2000);
    }
}
async function loadPresets() {
    mcpPresets.value = await loadMcpPresets();
}
function mcpStatusText(s) {
    if (!s.enabled)
        return '已停用';
    if (s.status === 'running')
        return '运行中';
    if (s.status === 'starting' || s.connecting)
        return '连接中…';
    if (s.status === 'error')
        return '启动失败';
    return '未启动';
}
function hasServer(name) {
    return mcpServers.value.some((s) => s.name === name);
}
function mcpLog(s) {
    return [...(s.log || []), ...(s.stderr || [])].join('\n') || '（暂无日志）';
}
/** 把「结果」翻译成一句人话：连上了 / 保存了但没连上 */
function reportSaved(j, name) {
    if (j.ok)
        toast(`${j.replaced ? '已更新' : '已接入'} ${name}（${j.tools.length} 个工具）`);
    else
        toast(`已保存 ${name}，但没连上：${j.error || '未知原因'}`, 5600);
}
async function addPreset(p) {
    if (hasServer(p.name))
        return;
    if (p.needs_key) {
        // 需要 Key：先把参数填进表单，让用户补上自己的 Key 再保存
        resetMcpForm();
        mcpAddMode.value = 'manual';
        mcpForm.name = p.name;
        if (p.url) {
            mcpForm.kind = 'http';
            mcpForm.url = p.url;
            mcpForm.headers = p.header_key ? `${p.header_key}: ${p.header_value_prefix || ''}` : '';
        }
        else {
            mcpForm.kind = 'stdio';
            mcpForm.command = p.command || 'npx';
            mcpForm.args = (p.args || []).join(' ');
            mcpForm.env = p.needs_key + '=';
        }
        toast('参数已填好，补上你自己的 Key 再点「添加并连接」', 4200);
        return;
    }
    mcpSavingName.value = p.name;
    try {
        const j = await saveMcpServer({ name: p.name, command: p.command, args: p.args || [], env: p.env });
        reportSaved(j, p.name);
    }
    catch (e) {
        toast(e.message || '添加失败', 4200);
    }
    finally {
        mcpSavingName.value = '';
        mcpPollLeft = 20;
        await refreshMcp();
    }
}
function resetMcpForm() {
    mcpForm.editing = '';
    mcpForm.name = '';
    mcpForm.kind = 'stdio';
    mcpForm.command = '';
    mcpForm.args = '';
    mcpForm.env = '';
    mcpForm.url = '';
    mcpForm.headers = '';
}
function startManual() {
    mcpAddMode.value = 'manual';
}
function editMcp(s) {
    mcpAddMode.value = 'manual';
    mcpForm.editing = s.name;
    mcpForm.name = s.name;
    mcpForm.kind = s.transport;
    mcpForm.command = s.command;
    mcpForm.args = s.args.length ? JSON.stringify(s.args) : '';
    // 已有的密钥不回显：留空提交 = 保持原值
    mcpForm.env = (s.env_keys || []).map((k) => k + '=').join('\n');
    mcpForm.url = s.url;
    mcpForm.headers = (s.header_keys || []).map((k) => k + ': ').join('\n');
}
/** 「KEY=值」或「Key: 值」每行一条，转成对象 */
function parseLines(text, sep) {
    const out = {};
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line)
            continue;
        const i = line.indexOf(sep);
        if (i <= 0)
            throw new Error(`有一行看不懂：${line.slice(0, 40)}（格式是 名字${sep}值）`);
        const k = line.slice(0, i).trim();
        if (k)
            out[k] = line.slice(i + 1).trim();
    }
    return out;
}
async function submitMcp() {
    const name = mcpForm.name.trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
        toast('名称只能用字母、数字、- 和 _（1-32 位）');
        return;
    }
    mcpSavingName.value = name;
    try {
        const payload = { name };
        if (mcpForm.kind === 'http') {
            payload.url = mcpForm.url.trim();
            payload.headers = parseLines(mcpForm.headers, ':');
        }
        else {
            payload.command = mcpForm.command.trim();
            payload.args = mcpForm.args.trim();
            payload.env = parseLines(mcpForm.env, '=');
        }
        const j = await saveMcpServer(payload);
        reportSaved(j, name);
        if (j.ok)
            resetMcpForm();
    }
    catch (e) {
        toast(e.message || '保存失败', 4200);
    }
    finally {
        mcpSavingName.value = '';
        mcpPollLeft = 20;
        await refreshMcp();
    }
}
async function importMcp() {
    if (!mcpJson.value.trim()) {
        toast('先粘贴一段 MCP 配置 JSON');
        return;
    }
    mcpImporting.value = true;
    try {
        const j = await importMcpServers(mcpJson.value);
        const ok = j.results.filter((r) => r.ok);
        const bad = j.results.filter((r) => !r.ok);
        if (ok.length) {
            toast(`已接入：${ok.map((r) => `${r.name}（${r.tools} 个工具）`).join('、')}`, 4200);
            mcpJson.value = '';
        }
        if (bad.length)
            toast(bad.map((r) => `${r.name}：${r.error || '没连上'}`).join('；'), 6500);
    }
    catch (e) {
        toast(e.message || '导入失败', 5600);
    }
    finally {
        mcpImporting.value = false;
        mcpPollLeft = 20;
        await refreshMcp();
    }
}
async function toggleMcp(s) {
    try {
        const j = await toggleMcpServer(s.name);
        if (j.enabled && j.error)
            toast(`已启用，但没连上：${j.error}`, 5600);
        else if (j.ok)
            toast(j.enabled ? `${s.name} 已启用` : `${s.name} 已停用`);
        else
            toast(j.error || '操作失败');
    }
    catch (e) {
        toast(e.message || '操作失败');
    }
    mcpPollLeft = 20;
    await refreshMcp();
}
async function reconnectMcp(s) {
    toast(`正在重连 ${s.name}…`);
    try {
        const j = await reconnectMcpServer(s.name);
        if (j.ok)
            toast(`已重连，${j.tools.length} 个工具`);
        else
            toast(`重连失败：${j.error || '未知原因'}`, 5600);
    }
    catch (e) {
        toast(e.message || '重连失败', 4200);
    }
    mcpPollLeft = 20;
    await refreshMcp();
}
/** 删除要点两下：第一下变成「确认删除」，3 秒内再点才真删 */
async function delMcp(s) {
    const name = s.name;
    if (confirmDel.value !== name) {
        confirmDel.value = name;
        if (confirmTimer)
            clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => (confirmDel.value = ''), 3000);
        return;
    }
    confirmDel.value = '';
    try {
        await delMcpServer(name);
        toast('已删除 ' + name);
    }
    catch (e) {
        toast(e.message || '删除失败');
    }
    if (mcpForm.editing === name)
        resetMcpForm();
    await refreshMcp();
}
function openToolTest(s, t) {
    if (toolTest.server === s.name && toolTest.tool === t.name) {
        toolTest.server = '';
        return;
    }
    toolTest.server = s.name;
    toolTest.tool = t.name;
    toolTest.desc = t.description;
    toolTest.args = '';
    toolTest.result = '';
    toolTest.failed = false;
}
async function runToolTest() {
    toolTest.running = true;
    try {
        const j = await callMcpTool(toolTest.server, toolTest.tool, toolTest.args.trim());
        toolTest.failed = !j.ok;
        toolTest.result = j.text || (j.images?.length ? `（返回 ${j.images.length} 张图片）` : '（执行完成，没有文本返回）');
    }
    catch (e) {
        toolTest.failed = true;
        toolTest.result = e.message || '调用失败';
    }
    finally {
        toolTest.running = false;
    }
}
/* ---------------- 费用与余额 ---------------- */
const balanceRows = ref([]);
const balanceLoading = ref(false);
const billing = ref(null);
const priceRows = ref([]);
const priceDraft = reactive({});
const priceBusy = ref('');
const priceFilter = ref('');
const showAllPrices = ref(false);
const providerList = computed(() => (state.cfg.providers || []));
const pricedCount = computed(() => priceRows.value.filter((p) => p.in != null).length);
/** 默认只列「有单价」或「用过」的模型，免得几十个模型铺满屏；可一键展开全部 */
const priceShown = computed(() => {
    const used = new Set((billing.value?.by_model || []).map((m) => m.model));
    const q = priceFilter.value.trim().toLowerCase();
    return priceRows.value.filter((p) => (!q || p.model.toLowerCase().includes(q)) && (q || showAllPrices.value || p.in != null || used.has(p.model)));
});
function fmtTok(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000)
        return (v / 1_000_000).toFixed(2) + 'M';
    return v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(v);
}
function fmtYuan(c) {
    const v = Number(c || 0);
    return v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toFixed(4);
}
function balanceMain(r) {
    if (r.kind === 'balance')
        return '¥' + Number(r.balance || 0).toFixed(2);
    if (r.kind === 'usage')
        return '已用 $' + Number(r.used || 0).toFixed(2);
    return r.kind === 'error' ? '查询失败' : '无法查询';
}
/** 最近 14 天每天的估算费用（没数据的日子补 0），用来画小柱状图 */
const last14 = computed(() => {
    const out = [];
    const now = new Date();
    for (let i = 13; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const hit = billing.value?.by_day.find((x) => x.day === key);
        out.push({ day: key, cost: hit?.cost || 0, tokens: hit?.tokens || 0 });
    }
    return out;
});
const last14Max = computed(() => Math.max(0.000001, ...last14.value.map((d) => d.cost)));
function barHeight(cost) {
    if (!cost)
        return 3;
    return Math.max(8, Math.round((cost / last14Max.value) * 100));
}
/* ---------------- 日历热力图 ---------------- */
const usageView = ref('bars');
const cal = reactive({ y: new Date().getFullYear(), m: new Date().getMonth() + 1 });
const calUsage = ref(null);
const calLoading = ref(false);
const calAtLatest = computed(() => cal.y === new Date().getFullYear() && cal.m === new Date().getMonth() + 1);
async function loadCal() {
    calLoading.value = true;
    try {
        const last = new Date(cal.y, cal.m, 0).getDate();
        const mm = String(cal.m).padStart(2, '0');
        calUsage.value = await loadBillingUsage(30, {
            start: `${cal.y}-${mm}-01`,
            end: `${cal.y}-${mm}-${String(last).padStart(2, '0')}`,
        });
    }
    finally {
        calLoading.value = false;
    }
}
function calShift(delta) {
    let m = cal.m + delta;
    let y = cal.y;
    if (m < 1) {
        m = 12;
        y--;
    }
    if (m > 12) {
        m = 1;
        y++;
    }
    cal.y = y;
    cal.m = m;
    if (usageView.value === 'cal')
        loadCal();
}
watch(usageView, (v) => {
    if (v === 'cal' && !calUsage.value)
        loadCal();
});
const calCells = computed(() => {
    const byDay = new Map((calUsage.value?.by_day || []).map((d) => [d.day, d]));
    const daysInMonth = new Date(cal.y, cal.m, 0).getDate();
    const firstWd = (new Date(cal.y, cal.m - 1, 1).getDay() + 6) % 7; // 周一=0
    const maxTokens = Math.max(1, ...(calUsage.value?.by_day || []).map((d) => d.tokens || 0));
    const cells = [];
    for (let d = 1; d <= daysInMonth; d++) {
        const key = `${cal.y}-${String(cal.m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const hit = byDay.get(key);
        const tokens = hit?.tokens || 0;
        const lv = tokens <= 0 ? 0 : Math.min(4, 1 + Math.floor((tokens / maxTokens) * 4));
        cells.push({ day: d, tokens, cost: hit?.cost || 0, requests: hit?.requests || 0, lv });
    }
    return { blank: firstWd, cells };
});
async function refreshBalance() {
    balanceLoading.value = true;
    try {
        balanceRows.value = await loadBalance();
    }
    finally {
        balanceLoading.value = false;
    }
}
function syncPriceDraft() {
    for (const p of priceRows.value) {
        if (!priceDraft[p.model]) {
            priceDraft[p.model] = {
                in: p.in == null ? '' : String(p.in),
                cached_in: p.cached_in == null ? '' : String(p.cached_in),
                out: p.out == null ? '' : String(p.out),
            };
        }
    }
}
async function refreshBilling() {
    refreshBalance();
    billing.value = await loadBillingUsage(30);
    priceRows.value = await loadPrices();
    syncPriceDraft();
}
function replacePriceRow(row) {
    const i = priceRows.value.findIndex((x) => x.model === row.model);
    if (i >= 0)
        priceRows.value[i] = row;
    delete priceDraft[row.model];
    syncPriceDraft();
}
async function savePrice(p) {
    const d = priceDraft[p.model];
    const pin = Number(d?.in);
    const pout = Number(d?.out);
    if (!d || d.in === '' || d.out === '' || !(pin >= 0) || !(pout >= 0)) {
        toast('输入和输出单价要填数字（元 / 百万 tokens）', 3600);
        return;
    }
    priceBusy.value = p.model;
    try {
        replacePriceRow(await setPrice(p.model, { in: pin, cached_in: d.cached_in === '' ? pin : Number(d.cached_in), out: pout }));
        toast('已保存 ' + p.model + ' 的单价');
    }
    catch (e) {
        toast(e.message || '保存失败', 3600);
    }
    finally {
        priceBusy.value = '';
    }
}
async function clearPriceRow(p) {
    priceBusy.value = p.model;
    try {
        const row = await clearPrice(p.model);
        replacePriceRow(row);
        toast(row.in == null ? '已清除，这个模型暂不计价' : '已清除自填价，回到内置官方价');
    }
    catch (e) {
        toast(e.message || '操作失败', 3600);
    }
    finally {
        priceBusy.value = '';
    }
}
async function pullPrices(pid, name) {
    priceBusy.value = 'pull:' + pid;
    try {
        const j = await refreshPrices(pid);
        if (j.ok) {
            toast(`已从 ${j.system || name} 拉取 ${j.updated?.length || 0} 个模型的单价`);
            priceRows.value = await loadPrices();
            syncPriceDraft();
        }
        else {
            toast(j.error || '这家没有公开价目接口', 5600);
        }
    }
    catch (e) {
        toast(e.message || '拉取失败', 5600);
    }
    finally {
        priceBusy.value = '';
    }
}
/* ---------------- 自动化任务 ---------------- */
const weekDays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const jobs = ref([]);
const adding = ref(false);
const jobForm = reactive({ title: '', time: '08:30', repeat: 'daily', weekdays: [], ai: false });
async function loadJobs() {
    try {
        const res = await fetch(withToken('/api/jobs'));
        const j = await res.json();
        jobs.value = Array.isArray(j) ? j : [];
    }
    catch {
        jobs.value = [];
    }
}
async function addJob() {
    if (!jobForm.title.trim()) {
        toast('先填写任务内容');
        return;
    }
    adding.value = true;
    try {
        const res = await fetch(withToken('/api/jobs'), {
            method: 'POST',
            headers: apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ ...jobForm }),
        });
        const j = await res.json();
        if (!j.ok) {
            toast(j.error || '添加失败');
            return;
        }
        jobs.value = j.jobs || [];
        jobForm.title = '';
        toast('任务已添加');
    }
    catch (e) {
        toast('添加失败：' + e.message);
    }
    finally {
        adding.value = false;
    }
}
async function delJob(id) {
    try {
        const res = await fetch(withToken('/api/jobs/' + id), { method: 'DELETE', headers: apiHeaders() });
        const j = await res.json();
        if (j?.ok) {
            jobs.value = j.jobs || [];
            toast('已删除');
        }
        else {
            toast(j?.error || '删除失败');
        }
    }
    catch {
        toast('删除失败');
    }
}
async function toggleJob(j) {
    try {
        const res = await fetch(withToken(`/api/jobs/${j.id}/toggle`), { method: 'POST', headers: apiHeaders() });
        const r = await res.json();
        if (r?.ok) {
            const i = jobs.value.findIndex((x) => x.id === j.id);
            if (i >= 0)
                jobs.value[i] = { ...jobs.value[i], enabled: r.job.enabled, next_run: r.job.enabled ? jobs.value[i].next_run : '' };
            toast(r.job.enabled ? '任务已恢复' : '任务已暂停');
        }
        else {
            toast(r?.error || '操作失败');
        }
    }
    catch {
        toast('操作失败');
    }
}
/* ---------------- iPhone 通知推送（Web Push） ---------------- */
const pushEnabled = ref(false);
const pushSupported = ref(true);
const pushTesting = ref(false);
async function refreshPushStatus() {
    try {
        const st = await pushReady();
        pushEnabled.value = st.enabled;
        pushSupported.value = st.supported && st.standalone;
    }
    catch {
        pushEnabled.value = false;
    }
}
async function togglePush() {
    pushTesting.value = true;
    try {
        if (pushEnabled.value) {
            const r = await disablePush();
            if (r.ok) {
                pushEnabled.value = false;
                toast('通知已关闭');
            }
            else {
                toast(r.error, 3600);
            }
        }
        else {
            const r = await enablePush();
            if (r.ok) {
                pushEnabled.value = true;
                toast('通知已开启，iPhone 收得到');
            }
            else {
                toast(r.error, 4200);
            }
        }
    }
    finally {
        pushTesting.value = false;
    }
}
async function testPush() {
    pushTesting.value = true;
    try {
        const res = await fetch(withToken('/api/push_test'), { headers: apiHeaders() });
        const j = await res.json();
        if (j.ok)
            toast('已发送，看 iPhone 通知');
        else
            toast('推送失败：' + (j.error || ''), 4200);
    }
    catch (e) {
        toast('测试失败：' + e.message);
    }
    finally {
        pushTesting.value = false;
    }
}
function toggleWeekday(w) {
    const i = jobForm.weekdays.indexOf(w);
    if (i >= 0)
        jobForm.weekdays.splice(i, 1);
    else
        jobForm.weekdays.push(w);
}
function repeatLabel(j) {
    if (j.repeat === 'daily')
        return '每天';
    if (j.repeat === 'weekly')
        return '每周 ' + (j.weekdays || []).map((w) => weekDays[w - 1]).join(' ');
    return '仅一次';
}
/* ---------------- 长期记忆 ---------------- */
const memoryNotes = ref([]);
async function loadMemory() {
    try {
        const res = await fetch(withToken('/api/memory'));
        const j = await res.json();
        memoryNotes.value = Array.isArray(j.notes) ? j.notes : [];
    }
    catch {
        memoryNotes.value = [];
    }
}
async function delMemory(i) {
    try {
        const res = await fetch(withToken('/api/memory/' + i), { method: 'DELETE', headers: apiHeaders() });
        const j = await res.json();
        if (j?.ok) {
            memoryNotes.value = j.notes || [];
            toast('已删除');
        }
        else {
            toast(j?.error || '删除失败');
        }
    }
    catch {
        toast('删除失败');
    }
}
function sheetEl() {
    return document.getElementById('settingsSheet');
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeSettings);
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(saving, {});
    __VLS_withDotValue(tab, {});
    __VLS_withDotValue(theme, {});
    __VLS_withDotValue(state, {});
    __VLS_withDotValue(form, {});
    __VLS_withDotValue(balanceLoading, {});
    __VLS_withDotValue(balanceRows, {});
    __VLS_withDotValue(usageView, {});
    __VLS_withDotValue(billing, {});
    __VLS_withDotValue(last14, {});
    __VLS_withDotValue(cal, {});
    __VLS_withDotValue(calCells, {});
    __VLS_withDotValue(calUsage, {});
    __VLS_withDotValue(showAllPrices, {});
    __VLS_withDotValue(priceBusy, {});
    __VLS_withDotValue(priceRows, {});
    __VLS_withDotValue(priceDraft, {});
    __VLS_withDotValue(priceShown, {});
    __VLS_withDotValue(mcpServers, {});
    __VLS_withDotValue(toolTest, {});
    __VLS_withDotValue(mcpForm, {});
    __VLS_withDotValue(openLogs, {});
    __VLS_withDotValue(confirmDel, {});
    __VLS_withDotValue(mcpAddMode, {});
    __VLS_withDotValue(mcpSavingName, {});
    __VLS_withDotValue(mcpImporting, {});
    __VLS_withDotValue(importInput, {});
    __VLS_withDotValue(memoryNotes, {});
    __VLS_withDotValue(pushEnabled, {});
    __VLS_withDotValue(pushSupported, {});
    __VLS_withDotValue(pushTesting, {});
    __VLS_withDotValue(jobForm, {});
    __VLS_withDotValue(jobs, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['tab-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['tab-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['tab-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['week-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['week-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['job-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    /** @type {__VLS_StyleScopedClasses['with-ops']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['stack']} */ ;
    /** @type {__VLS_StyleScopedClasses['stack']} */ ;
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    /** @type {__VLS_StyleScopedClasses['bill-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['bill-val']} */ ;
    /** @type {__VLS_StyleScopedClasses['bill-val']} */ ;
    /** @type {__VLS_StyleScopedClasses['usage-big']} */ ;
    /** @type {__VLS_StyleScopedClasses['usage-big']} */ ;
    /** @type {__VLS_StyleScopedClasses['usage-grid']} */ ;
    /** @type {__VLS_StyleScopedClasses['usage-grid']} */ ;
    /** @type {__VLS_StyleScopedClasses['usage-grid']} */ ;
    /** @type {__VLS_StyleScopedClasses['bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['price-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['price-inputs']} */ ;
    /** @type {__VLS_StyleScopedClasses['price-inputs']} */ ;
    /** @type {__VLS_StyleScopedClasses['price-inputs']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-card']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-dot']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-dot']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-dot']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['dim']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-test']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-test']} */ ;
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-result']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-log']} */ ;
    /** @type {__VLS_StyleScopedClasses['mcp-ops']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['preset-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['preset-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['preset-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['preset-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-week']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
    /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "settingsSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.settings }) },
        inert: (!ui.value.settings),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onPointerdown: (__VLS_unwrap(onHeadDown, {})) },
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(closeSettings, {})) },
        ...{ class: "icon-btn" },
        'aria-label': "关闭",
    });
    /** @type {__VLS_StyleScopedClasses['icon-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "20",
        height: "20",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M6 6l12 12M18 6L6 18",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.h2, __VLS_intrinsics.h2)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (save) },
        ...{ class: "save" },
        disabled: (saving.value),
    });
    /** @type {__VLS_StyleScopedClasses['save']} */ ;
    (saving.value ? '保存中…' : '保存');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "sheet-body" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-body']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "tab-bar" },
    });
    /** @type {__VLS_StyleScopedClasses['tab-bar']} */ ;
    const __VLS_0 = __VLS_tryAsConstant((__VLS_unwrap(TABS, {})));
    for (const [t] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (tab.value = t.id);
                    // @ts-ignore
                    [ui, ui, onHeadDown, closeSettings, saving, saving, TABS, tab,];
                } },
            key: (t.id),
            ...{ class: ({ on: tab.value === t.id }) },
        });
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        (t.label);
        // @ts-ignore
        [tab,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    const __VLS_1 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_1(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (tab.value === 'general'), }, ...__VLS_directiveHookArgsRest(__VLS_1));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "seg" },
    });
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    const __VLS_2 = __VLS_tryAsConstant([['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']]);
    for (const [o] of __VLS_vFor(__VLS_nonNull(__VLS_2))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (__VLS_unwrap(setTheme, {})(o[0]));
                    // @ts-ignore
                    [tab, setTheme,];
                } },
            key: (o[0]),
            ...{ class: ({ on: theme.value.mode === o[0] }) },
        });
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        (o[1]);
        // @ts-ignore
        [theme,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    const __VLS_3 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_3(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (tab.value === 'assistant'), }, ...__VLS_directiveHookArgsRest(__VLS_3));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title with-ops" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    /** @type {__VLS_StyleScopedClasses['with-ops']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(openModelSheet, {})) },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    (state.value.cfg.model || '未设置');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
        value: (form.value.system_prompt),
        placeholder: "你是一个简洁、友好的语音助手…",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ style: {} },
    });
    (Number(form.value.temperature).toFixed(1));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "range-row" },
    });
    /** @type {__VLS_StyleScopedClasses['range-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        type: "range",
        min: "0",
        max: "2",
        step: "0.1",
    });
    (form.value.temperature);
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.max_tokens),
        type: "text",
        placeholder: "0",
        inputmode: "numeric",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.vision_model),
        type: "text",
        placeholder: "step-1o-turbo-vision",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.asr_model),
        type: "text",
        placeholder: "whisper-1",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.tts_model),
        type: "text",
        placeholder: "tts-1",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.tts_voice),
        type: "text",
        list: "voiceList",
        placeholder: "qingchunshaonv",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.datalist, __VLS_intrinsics.datalist)({
        id: "voiceList",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "qingchunshaonv",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "elegantgentle-female",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "linjiajiejie",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "jilingshaonv",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "wenrounansheng",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "cixingnansheng",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "zhengpaiqingnian",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "alloy",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "nova",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "shimmer",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.option, __VLS_intrinsics.option)({
        value: "echo",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "switch-row" },
    });
    /** @type {__VLS_StyleScopedClasses['switch-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onClick: (toggleTts) },
        ...{ class: "switch" },
        ...{ class: ({ on: state.value.speakOn }) },
    });
    /** @type {__VLS_StyleScopedClasses['switch']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "switch-row" },
    });
    /** @type {__VLS_StyleScopedClasses['switch-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onClick: (...[$event]) => {
                void $event;
                __VLS_withDotValue(state, {});
                return (state.value.handsFree = !state.value.handsFree);
                // @ts-ignore
                [tab, openModelSheet, state, state, state, state, form, form, form, form, form, form, form, form,];
            } },
        ...{ class: "switch" },
        ...{ class: ({ on: state.value.handsFree }) },
    });
    /** @type {__VLS_StyleScopedClasses['switch']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    const __VLS_4 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_4(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (tab.value === 'billing'), }, ...__VLS_directiveHookArgsRest(__VLS_4));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title with-ops" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    /** @type {__VLS_StyleScopedClasses['with-ops']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (refreshBalance) },
        ...{ class: "mini-btn" },
        disabled: (balanceLoading.value),
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    (balanceLoading.value ? '查询中…' : '刷新');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    const __VLS_5 = __VLS_tryAsConstant((balanceRows.value));
    for (const [r] of __VLS_vFor(__VLS_nonNull(__VLS_5))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            key: (r.provider_id),
            ...{ class: "bill-row" },
        });
        /** @type {__VLS_StyleScopedClasses['bill-row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "bill-line" },
        });
        /** @type {__VLS_StyleScopedClasses['bill-line']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "bill-name" },
        });
        /** @type {__VLS_StyleScopedClasses['bill-name']} */ ;
        (r.name);
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({
            ...{ class: "bill-val" },
            ...{ class: ({ warn: r.kind === 'balance' && Number(r.balance) < 5, dim: r.kind === 'none' || r.kind === 'error' }) },
        });
        /** @type {__VLS_StyleScopedClasses['bill-val']} */ ;
        /** @type {__VLS_StyleScopedClasses['warn']} */ ;
        /** @type {__VLS_StyleScopedClasses['dim']} */ ;
        (balanceMain(r));
        if (r.detail || r.text) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "hint" },
            });
            /** @type {__VLS_StyleScopedClasses['hint']} */ ;
            (r.detail || r.text);
        }
        // @ts-ignore
        [tab, state, balanceLoading, balanceLoading, balanceRows,];
    }
    if (!balanceRows.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
        (balanceLoading.value ? '正在向运营商查询…' : '还没有配置运营商');
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title with-ops" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    /** @type {__VLS_StyleScopedClasses['with-ops']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "seg" },
        ...{ style: {} },
    });
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (usageView.value = 'bars');
                // @ts-ignore
                [balanceLoading, balanceRows, usageView,];
            } },
        ...{ class: ({ on: usageView.value === 'bars' }) },
        ...{ style: {} },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (usageView.value = 'cal');
                // @ts-ignore
                [usageView, usageView,];
            } },
        ...{ class: ({ on: usageView.value === 'cal' }) },
        ...{ style: {} },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    if (billing.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "usage-card" },
        });
        /** @type {__VLS_StyleScopedClasses['usage-card']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "usage-big" },
        });
        /** @type {__VLS_StyleScopedClasses['usage-big']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (fmtYuan(billing.value.total.cost));
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "usage-grid" },
        });
        /** @type {__VLS_StyleScopedClasses['usage-grid']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (billing.value.total.requests);
        __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (fmtTok(billing.value.total.prompt));
        __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (fmtTok(billing.value.total.completion));
        __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (fmtTok(billing.value.total.cached));
        __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
        if (usageView.value === 'bars') {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "bars" },
            });
            /** @type {__VLS_StyleScopedClasses['bars']} */ ;
            const __VLS_6 = __VLS_tryAsConstant((last14.value));
            for (const [d] of __VLS_vFor(__VLS_nonNull(__VLS_6))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    key: (d.day),
                    ...{ class: "bar" },
                    ...{ class: ({ zero: !d.cost }) },
                    ...{ style: ({ height: barHeight(d.cost) + '%' }) },
                    title: (`${d.day}：¥${fmtYuan(d.cost)} · ${fmtTok(d.tokens)} tokens`),
                });
                /** @type {__VLS_StyleScopedClasses['bar']} */ ;
                /** @type {__VLS_StyleScopedClasses['zero']} */ ;
                // @ts-ignore
                [usageView, usageView, billing, billing, billing, billing, billing, billing, last14,];
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "bar-axis" },
            });
            /** @type {__VLS_StyleScopedClasses['bar-axis']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            (last14.value[0]?.day.slice(5));
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
        }
        else {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cal" },
                ...{ class: ({ loading: __VLS_unwrap(calLoading, {}) }) },
            });
            /** @type {__VLS_StyleScopedClasses['cal']} */ ;
            /** @type {__VLS_StyleScopedClasses['loading']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cal-head" },
            });
            /** @type {__VLS_StyleScopedClasses['cal-head']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(billing.value))
                            throw 0;
                        if (!!(usageView.value === 'bars'))
                            throw 0;
                        return (calShift(-1));
                        // @ts-ignore
                        [last14, calLoading,];
                    } },
                ...{ class: "mini-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
            (cal.value.y);
            (cal.value.m);
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(billing.value))
                            throw 0;
                        if (!!(usageView.value === 'bars'))
                            throw 0;
                        return (calShift(1));
                        // @ts-ignore
                        [cal, cal,];
                    } },
                ...{ class: "mini-btn" },
                disabled: (__VLS_unwrap(calAtLatest, {})),
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cal-week" },
            });
            /** @type {__VLS_StyleScopedClasses['cal-week']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cal-grid" },
            });
            /** @type {__VLS_StyleScopedClasses['cal-grid']} */ ;
            const __VLS_7 = __VLS_tryAsConstant((calCells.value.blank));
            for (const [n] of __VLS_vFor(__VLS_nonNull(__VLS_7))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    key: ('b' + n),
                });
                // @ts-ignore
                [calAtLatest, calCells,];
            }
            const __VLS_8 = __VLS_tryAsConstant((calCells.value.cells));
            for (const [cellData] of __VLS_vFor(__VLS_nonNull(__VLS_8))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    key: (cellData.day),
                    ...{ class: "cal-cell" },
                    ...{ class: ('lv' + cellData.lv) },
                    title: (`${cal.value.y}-${String(cal.value.m).padStart(2, '0')}-${String(cellData.day).padStart(2, '0')}：${fmtTok(cellData.tokens)} tokens · ¥${fmtYuan(cellData.cost)} · ${cellData.requests} 次`),
                });
                /** @type {__VLS_StyleScopedClasses['cal-cell']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
                (cellData.day);
                if (cellData.tokens) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
                    (fmtTok(cellData.tokens));
                }
                // @ts-ignore
                [cal, cal, calCells,];
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cal-foot" },
            });
            /** @type {__VLS_StyleScopedClasses['cal-foot']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            if (calUsage.value) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
                (fmtTok(calUsage.value.total.prompt + calUsage.value.total.completion));
                (fmtYuan(calUsage.value.total.cost));
            }
            else {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            }
        }
        if (billing.value.total.unpriced) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "hint" },
            });
            /** @type {__VLS_StyleScopedClasses['hint']} */ ;
            (billing.value.total.unpriced);
        }
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    if (billing.value && billing.value.by_model.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "field" },
        });
        /** @type {__VLS_StyleScopedClasses['field']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
        const __VLS_9 = __VLS_tryAsConstant((billing.value.by_model));
        for (const [m] of __VLS_vFor(__VLS_nonNull(__VLS_9))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                key: (m.model + '@' + m.provider),
                ...{ class: "bill-row" },
            });
            /** @type {__VLS_StyleScopedClasses['bill-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "bill-line" },
            });
            /** @type {__VLS_StyleScopedClasses['bill-line']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "bill-name" },
            });
            /** @type {__VLS_StyleScopedClasses['bill-name']} */ ;
            (m.model);
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({
                ...{ class: "bill-val" },
                ...{ class: ({ dim: !m.priced }) },
            });
            /** @type {__VLS_StyleScopedClasses['bill-val']} */ ;
            /** @type {__VLS_StyleScopedClasses['dim']} */ ;
            (m.priced ? '¥' + fmtYuan(m.cost) : '未计价');
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "hint" },
            });
            /** @type {__VLS_StyleScopedClasses['hint']} */ ;
            (m.provider || '未知运营商');
            (m.requests);
            (fmtTok(m.prompt));
            (fmtTok(m.completion));
            // @ts-ignore
            [billing, billing, billing, billing, billing, calUsage, calUsage, calUsage, calUsage,];
        }
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title with-ops" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    /** @type {__VLS_StyleScopedClasses['with-ops']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({
        ...{ class: "sec-note" },
    });
    /** @type {__VLS_StyleScopedClasses['sec-note']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (showAllPrices.value = !showAllPrices.value);
                // @ts-ignore
                [showAllPrices, showAllPrices,];
            } },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    (showAllPrices.value ? '只看常用的' : '显示全部');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
        ...{ style: {} },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    const __VLS_10 = __VLS_tryAsConstant((__VLS_unwrap(providerList, {})));
    for (const [p] of __VLS_vFor(__VLS_nonNull(__VLS_10))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (pullPrices(p.id, p.name || ''));
                    // @ts-ignore
                    [showAllPrices, providerList,];
                } },
            key: (p.id),
            ...{ class: "mini-btn" },
            disabled: (priceBusy.value === 'pull:' + p.id),
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        (priceBusy.value === 'pull:' + p.id ? '拉取中…' : '拉取 ' + (p.name || '站点') + ' 价目');
        // @ts-ignore
        [priceBusy, priceBusy,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    (__VLS_unwrap(pricedCount, {}));
    (priceRows.value.length);
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (__VLS_unwrap(priceFilter, {})),
        type: "text",
        placeholder: "搜模型名，如 step-5",
        autocapitalize: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "price-list" },
    });
    /** @type {__VLS_StyleScopedClasses['price-list']} */ ;
    const __VLS_11 = __VLS_tryAsConstant((priceShown.value));
    for (const [p] of __VLS_vFor(__VLS_nonNull(__VLS_11))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.template)({
            key: (p.model),
        });
        if (priceDraft.value[p.model]) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "price-row" },
            });
            /** @type {__VLS_StyleScopedClasses['price-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "price-head" },
            });
            /** @type {__VLS_StyleScopedClasses['price-head']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "bill-name" },
            });
            /** @type {__VLS_StyleScopedClasses['bill-name']} */ ;
            (p.model);
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "price-src" },
            });
            /** @type {__VLS_StyleScopedClasses['price-src']} */ ;
            (p.source);
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "price-inputs" },
            });
            /** @type {__VLS_StyleScopedClasses['price-inputs']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                value: (priceDraft.value[p.model].in),
                type: "text",
                inputmode: "decimal",
                placeholder: "—",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                value: (priceDraft.value[p.model].cached_in),
                type: "text",
                inputmode: "decimal",
                placeholder: "同输入",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                value: (priceDraft.value[p.model].out),
                type: "text",
                inputmode: "decimal",
                placeholder: "—",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(priceDraft.value[p.model]))
                            throw 0;
                        return (savePrice(p));
                        // @ts-ignore
                        [pricedCount, priceRows, priceFilter, priceShown, priceDraft, priceDraft, priceDraft, priceDraft,];
                    } },
                ...{ class: "mini-btn" },
                disabled: (priceBusy.value === p.model),
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            if (p.in != null && p.source !== '阶跃官方价目（2026-11-26）') {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(priceDraft.value[p.model]))
                                throw 0;
                            if (!(p.in != null && p.source !== '阶跃官方价目（2026-11-26）'))
                                throw 0;
                            return (clearPriceRow(p));
                            // @ts-ignore
                            [priceBusy,];
                        } },
                    ...{ class: "mini-btn" },
                });
                /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            }
        }
        // @ts-ignore
        [];
    }
    if (!priceShown.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    const __VLS_12 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_12(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (tab.value === 'mcp'), }, ...__VLS_directiveHookArgsRest(__VLS_12));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    if (!mcpServers.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    const __VLS_13 = __VLS_tryAsConstant((mcpServers.value));
    for (const [s] of __VLS_vFor(__VLS_nonNull(__VLS_13))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            key: (s.name),
            ...{ class: "mcp-card" },
            ...{ class: ({ off: !s.enabled }) },
        });
        /** @type {__VLS_StyleScopedClasses['mcp-card']} */ ;
        /** @type {__VLS_StyleScopedClasses['off']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "mcp-head" },
        });
        /** @type {__VLS_StyleScopedClasses['mcp-head']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
            ...{ class: "mcp-dot" },
            ...{ class: (s.enabled ? (s.status === 'running' ? 'on' : s.status === 'error' ? 'bad' : 'wait') : 'off') },
        });
        /** @type {__VLS_StyleScopedClasses['mcp-dot']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (s.name);
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "mcp-tag" },
        });
        /** @type {__VLS_StyleScopedClasses['mcp-tag']} */ ;
        (s.transport === 'http' ? '远程' : '本机');
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "mcp-state" },
        });
        /** @type {__VLS_StyleScopedClasses['mcp-state']} */ ;
        (mcpStatusText(s));
        if (s.tools.length) {
            (s.tools.length);
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (toggleMcp(s));
                    // @ts-ignore
                    [tab, priceShown, mcpServers, mcpServers,];
                } },
            ...{ class: "switch" },
            ...{ class: ({ on: s.enabled }) },
        });
        /** @type {__VLS_StyleScopedClasses['switch']} */ ;
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "mcp-desc" },
        });
        /** @type {__VLS_StyleScopedClasses['mcp-desc']} */ ;
        (s.transport === 'http' ? s.url : s.desc);
        if (s.error) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "hint mcp-err" },
            });
            /** @type {__VLS_StyleScopedClasses['hint']} */ ;
            /** @type {__VLS_StyleScopedClasses['mcp-err']} */ ;
            (s.error);
        }
        if (s.tools.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "mcp-tools" },
            });
            /** @type {__VLS_StyleScopedClasses['mcp-tools']} */ ;
            const __VLS_14 = __VLS_tryAsConstant((s.tools));
            for (const [t] of __VLS_vFor(__VLS_nonNull(__VLS_14))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(s.tools.length))
                                throw 0;
                            return (openToolTest(s, t));
                            // @ts-ignore
                            [];
                        } },
                    key: (t.name),
                    ...{ class: "mcp-chip" },
                    ...{ class: ({ on: toolTest.value.server === s.name && toolTest.value.tool === t.name, dim: s.status !== 'running' }) },
                    disabled: (s.status !== 'running'),
                });
                /** @type {__VLS_StyleScopedClasses['mcp-chip']} */ ;
                /** @type {__VLS_StyleScopedClasses['on']} */ ;
                /** @type {__VLS_StyleScopedClasses['dim']} */ ;
                (t.name);
                // @ts-ignore
                [toolTest, toolTest,];
            }
        }
        if (toolTest.value.server === s.name) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "mcp-test" },
            });
            /** @type {__VLS_StyleScopedClasses['mcp-test']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "hint" },
            });
            /** @type {__VLS_StyleScopedClasses['hint']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
            (toolTest.value.tool);
            (toolTest.value.desc || '（这个工具没有说明）');
            __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
                value: (toolTest.value.args),
                rows: "3",
                placeholder: (__VLS_unwrap(toolArgsExample, {})),
                autocapitalize: "off",
                spellcheck: "false",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "row" },
            });
            /** @type {__VLS_StyleScopedClasses['row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (runToolTest) },
                ...{ class: "mini-btn" },
                disabled: (toolTest.value.running),
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            (toolTest.value.running ? '执行中…' : '运行');
            if (toolTest.value.result) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.pre, __VLS_intrinsics.pre)({
                    ...{ class: "mcp-result" },
                    ...{ class: ({ err: toolTest.value.failed }) },
                });
                /** @type {__VLS_StyleScopedClasses['mcp-result']} */ ;
                /** @type {__VLS_StyleScopedClasses['err']} */ ;
                (toolTest.value.result);
            }
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "mcp-ops" },
        });
        /** @type {__VLS_StyleScopedClasses['mcp-ops']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (editMcp(s));
                    // @ts-ignore
                    [toolTest, toolTest, toolTest, toolTest, toolTest, toolTest, toolTest, toolTest, toolTest, toolArgsExample,];
                } },
            ...{ class: "mini-btn" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        (mcpForm.value.editing === s.name ? '编辑中' : '编辑');
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (reconnectMcp(s));
                    // @ts-ignore
                    [mcpForm,];
                } },
            ...{ class: "mini-btn" },
            disabled: (!s.enabled || s.connecting),
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (openLogs.value[s.name] = !openLogs.value[s.name]);
                    // @ts-ignore
                    [openLogs, openLogs,];
                } },
            ...{ class: "mini-btn" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (delMcp(s));
                    // @ts-ignore
                    [];
                } },
            ...{ class: "mini-btn danger" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        /** @type {__VLS_StyleScopedClasses['danger']} */ ;
        (confirmDel.value === s.name ? '确认删除' : '删除');
        if (openLogs.value[s.name]) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.pre, __VLS_intrinsics.pre)({
                ...{ class: "mcp-log" },
            });
            /** @type {__VLS_StyleScopedClasses['mcp-log']} */ ;
            (mcpLog(s));
        }
        // @ts-ignore
        [openLogs, confirmDel,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "seg" },
    });
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (mcpAddMode.value = 'preset');
                // @ts-ignore
                [mcpAddMode,];
            } },
        ...{ class: ({ on: mcpAddMode.value === 'preset' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (mcpAddMode.value = 'json');
                // @ts-ignore
                [mcpAddMode, mcpAddMode,];
            } },
        ...{ class: ({ on: mcpAddMode.value === 'json' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (startManual());
                // @ts-ignore
                [mcpAddMode,];
            } },
        ...{ class: ({ on: mcpAddMode.value === 'manual' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    if (mcpAddMode.value === 'preset') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "field" },
        });
        /** @type {__VLS_StyleScopedClasses['field']} */ ;
        const __VLS_15 = __VLS_tryAsConstant((__VLS_unwrap(mcpPresets, {})));
        for (const [p] of __VLS_vFor(__VLS_nonNull(__VLS_15))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                key: (p.id),
                ...{ class: "preset-row" },
            });
            /** @type {__VLS_StyleScopedClasses['preset-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "preset-txt" },
            });
            /** @type {__VLS_StyleScopedClasses['preset-txt']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
            (p.title);
            __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
            (p.desc);
            if (p.needs_key) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({
                    ...{ class: "preset-key" },
                });
                /** @type {__VLS_StyleScopedClasses['preset-key']} */ ;
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(mcpAddMode.value === 'preset'))
                            throw 0;
                        return (addPreset(p));
                        // @ts-ignore
                        [mcpAddMode, mcpAddMode, mcpPresets,];
                    } },
                ...{ class: "mini-btn" },
                disabled: (hasServer(p.name) || mcpSavingName.value === p.name),
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            (hasServer(p.name) ? '已接入' : mcpSavingName.value === p.name ? '连接中…' : p.needs_key ? '去填写' : '添加');
            // @ts-ignore
            [mcpSavingName, mcpSavingName,];
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    if (mcpAddMode.value === 'json') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "field stack" },
        });
        /** @type {__VLS_StyleScopedClasses['field']} */ ;
        /** @type {__VLS_StyleScopedClasses['stack']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
            value: (__VLS_unwrap(mcpJson, {})),
            rows: "7",
            placeholder: (__VLS_unwrap(jsonExample, {})),
            autocapitalize: "off",
            spellcheck: "false",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "row" },
        });
        /** @type {__VLS_StyleScopedClasses['row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (importMcp) },
            ...{ class: "mini-btn" },
            disabled: (mcpImporting.value),
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        (mcpImporting.value ? '连接中…' : '导入并连接');
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    if (mcpAddMode.value === 'manual') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "field stack" },
        });
        /** @type {__VLS_StyleScopedClasses['field']} */ ;
        /** @type {__VLS_StyleScopedClasses['stack']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
        (mcpForm.value.editing ? '编辑 ' + mcpForm.value.editing : '手动填写');
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "seg" },
        });
        /** @type {__VLS_StyleScopedClasses['seg']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    if (!(mcpAddMode.value === 'manual'))
                        throw 0;
                    return (mcpForm.value.kind = 'stdio');
                    // @ts-ignore
                    [mcpForm, mcpForm, mcpForm, mcpAddMode, mcpAddMode, mcpJson, jsonExample, mcpImporting, mcpImporting,];
                } },
            ...{ class: ({ on: mcpForm.value.kind === 'stdio' }) },
        });
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    if (!(mcpAddMode.value === 'manual'))
                        throw 0;
                    return (mcpForm.value.kind = 'http');
                    // @ts-ignore
                    [mcpForm, mcpForm,];
                } },
            ...{ class: ({ on: mcpForm.value.kind === 'http' }) },
        });
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
            value: (mcpForm.value.name),
            type: "text",
            placeholder: "名称（字母/数字/-/_），如 files",
            disabled: (!!mcpForm.value.editing),
            autocapitalize: "off",
            spellcheck: "false",
        });
        if (mcpForm.value.kind === 'stdio') {
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                value: (mcpForm.value.command),
                type: "text",
                placeholder: "启动命令，如 npx、node、uvx 或完整路径",
                autocapitalize: "off",
                spellcheck: "false",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
                value: (mcpForm.value.args),
                ...{ class: "short" },
                rows: "2",
                placeholder: (__VLS_unwrap(argsExample, {})),
                autocapitalize: "off",
                spellcheck: "false",
            });
            /** @type {__VLS_StyleScopedClasses['short']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
                value: (mcpForm.value.env),
                ...{ class: "short" },
                rows: "2",
                placeholder: "环境变量（可选），每行一个：KEY=值",
                autocapitalize: "off",
                spellcheck: "false",
            });
            /** @type {__VLS_StyleScopedClasses['short']} */ ;
        }
        else {
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                value: (mcpForm.value.url),
                type: "text",
                placeholder: "https://…/mcp",
                autocapitalize: "off",
                spellcheck: "false",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
                value: (mcpForm.value.headers),
                ...{ class: "short" },
                rows: "2",
                placeholder: "请求头（可选），每行一个：Authorization: Bearer 令牌",
                autocapitalize: "off",
                spellcheck: "false",
            });
            /** @type {__VLS_StyleScopedClasses['short']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "row" },
        });
        /** @type {__VLS_StyleScopedClasses['row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (submitMcp) },
            ...{ class: "mini-btn" },
            disabled: (!!mcpSavingName.value),
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        (mcpSavingName.value ? '连接中…' : mcpForm.value.editing ? '保存修改' : '添加并连接');
        if (mcpForm.value.editing) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (resetMcpForm) },
                ...{ class: "mini-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    const __VLS_16 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_16(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (tab.value === 'general'), }, ...__VLS_directiveHookArgsRest(__VLS_16));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (state.value.cfg.access_token || ''),
        readonly: true,
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (copyToken) },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (exportConfig) },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (importInput.value?.click());
                // @ts-ignore
                [tab, state, mcpForm, mcpForm, mcpForm, mcpForm, mcpForm, mcpForm, mcpForm, mcpForm, mcpForm, mcpForm, mcpForm, mcpSavingName, mcpSavingName, argsExample, importInput,];
            } },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        ...{ onChange: (onImportFile) },
        ref: "importInput",
        type: "file",
        accept: ".json,application/json",
        ...{ style: {} },
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    (memoryNotes.value.length);
    const __VLS_17 = __VLS_tryAsConstant((memoryNotes.value));
    for (const [n, i] of __VLS_vFor(__VLS_nonNull(__VLS_17))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            key: (i),
            ...{ class: "job-row" },
        });
        /** @type {__VLS_StyleScopedClasses['job-row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "job-txt" },
        });
        /** @type {__VLS_StyleScopedClasses['job-txt']} */ ;
        (n);
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (delMemory(i));
                    // @ts-ignore
                    [memoryNotes, memoryNotes,];
                } },
            ...{ class: "mini-btn" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        // @ts-ignore
        [];
    }
    if (!memoryNotes.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    const __VLS_18 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_18(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (tab.value === 'push'), }, ...__VLS_directiveHookArgsRest(__VLS_18));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "switch-row" },
    });
    /** @type {__VLS_StyleScopedClasses['switch-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    (pushEnabled.value ? '通知已开启（本设备）' : pushSupported.value ? '开启通知' : '需先添加到主屏幕');
    (state.value.cfg.push_count ? ` · 共 ${state.value.cfg.push_count} 台设备` : '');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onClick: (togglePush) },
        ...{ class: "switch" },
        ...{ class: ({ on: pushEnabled.value }) },
    });
    /** @type {__VLS_StyleScopedClasses['switch']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
        ...{ style: {} },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (testPush) },
        ...{ class: "mini-btn" },
        disabled: (pushTesting.value || !pushEnabled.value),
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (jobForm.value.title),
        type: "text",
        placeholder: "内容：如 喝水 / 总结今日科技新闻",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        type: "time",
    });
    (jobForm.value.time);
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (addJob) },
        ...{ class: "mini-btn" },
        disabled: (__VLS_unwrap(adding, {})),
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "seg" },
    });
    /** @type {__VLS_StyleScopedClasses['seg']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (jobForm.value.repeat = 'daily');
                // @ts-ignore
                [tab, state, state, memoryNotes, pushEnabled, pushEnabled, pushEnabled, pushSupported, pushTesting, jobForm, jobForm, jobForm, adding,];
            } },
        ...{ class: ({ on: jobForm.value.repeat === 'daily' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (jobForm.value.repeat = 'weekly');
                // @ts-ignore
                [jobForm, jobForm,];
            } },
        ...{ class: ({ on: jobForm.value.repeat === 'weekly' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (jobForm.value.repeat = 'once');
                // @ts-ignore
                [jobForm, jobForm,];
            } },
        ...{ class: ({ on: jobForm.value.repeat === 'once' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    if (jobForm.value.repeat === 'weekly') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "week-chips" },
        });
        /** @type {__VLS_StyleScopedClasses['week-chips']} */ ;
        const __VLS_19 = __VLS_tryAsConstant((__VLS_unwrap(weekDays, {})));
        for (const [d, i] of __VLS_vFor(__VLS_nonNull(__VLS_19))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(jobForm.value.repeat === 'weekly'))
                            throw 0;
                        return (toggleWeekday(i + 1));
                        // @ts-ignore
                        [jobForm, jobForm, weekDays,];
                    } },
                key: (d),
                ...{ class: ({ on: jobForm.value.weekdays.includes(i + 1) }) },
            });
            /** @type {__VLS_StyleScopedClasses['on']} */ ;
            (d);
            // @ts-ignore
            [jobForm,];
        }
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "switch-row" },
    });
    /** @type {__VLS_StyleScopedClasses['switch-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (jobForm.value.ai = !jobForm.value.ai);
                // @ts-ignore
                [jobForm, jobForm,];
            } },
        ...{ class: "switch" },
        ...{ class: ({ on: jobForm.value.ai }) },
    });
    /** @type {__VLS_StyleScopedClasses['switch']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    if (jobs.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "field" },
        });
        /** @type {__VLS_StyleScopedClasses['field']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
        (jobs.value.length);
        const __VLS_20 = __VLS_tryAsConstant((jobs.value));
        for (const [j] of __VLS_vFor(__VLS_nonNull(__VLS_20))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                key: (j.id),
                ...{ class: "job-row" },
            });
            /** @type {__VLS_StyleScopedClasses['job-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "job-txt" },
            });
            /** @type {__VLS_StyleScopedClasses['job-txt']} */ ;
            (j.title);
            (j.time);
            (repeatLabel(j));
            if (j.enabled !== false && j.next_run) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({
                    ...{ class: "job-next" },
                });
                /** @type {__VLS_StyleScopedClasses['job-next']} */ ;
                (j.next_run);
            }
            else {
                __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({
                    ...{ class: "job-next" },
                });
                /** @type {__VLS_StyleScopedClasses['job-next']} */ ;
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "job-ops" },
            });
            /** @type {__VLS_StyleScopedClasses['job-ops']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(jobs.value.length))
                            throw 0;
                        return (toggleJob(j));
                        // @ts-ignore
                        [jobForm, jobs, jobs, jobs,];
                    } },
                ...{ class: "mini-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            (j.enabled === false ? '继续' : '暂停');
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(jobs.value.length))
                            throw 0;
                        return (delJob(j.id));
                        // @ts-ignore
                        [];
                    } },
                ...{ class: "mini-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            // @ts-ignore
            [];
        }
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "field" },
        });
        /** @type {__VLS_StyleScopedClasses['field']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
