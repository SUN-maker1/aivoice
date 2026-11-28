'use strict';
/**
 * AI 语音助手 · 自研更新器（2026-11 重构，替代 electron-updater）
 *
 * 为什么换：electron-updater 只有单线程下载，GitHub 直连在国内实测 ~30KB/s，
 * 社区镜像（gh-proxy 等）也限速、经常挂 → 用户更新一次要几十分钟。
 *
 * 行业做法 = 快主源 + 专业下载器，本模块实现三件事：
 *   1. 元数据/安装包主源放 Gitee Release（国内免费、实测 2-4MB/s），
 *      GitHub 直连与镜像只做兜底；仓库地址在 release-config.json 统一配置
 *   2. 下载策略按源能力自动选择（实测结论：Gitee 附件 CDN 不支持 HTTP Range，
 *      回 200 全量 → 对它整流直下最快；GitHub/镜像支持 Range → 多线程分片 +
 *      断点续传，进度落盘 update-cache\*.state.json）
 *   3. SHA512 校验（值来自 latest.yml），通过后交给 NSIS 静默安装（/S），
 *      重启即新版（main.cjs 负责调度）
 *
 * 本模块刻意不依赖 electron，纯 node 即可测试。
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---- 发布配置：仓库地址一处定义（发布脚本 release.ps1 也读这份） ----
const CFG = {
  githubOwner: 'SUN-maker1',
  githubRepo: 'aivoice-releases',
  giteeOwner: 'SUN-maker1', // ← 改成你的 Gitee 用户名
  giteeRepo: 'aivoice-releases',
};
try {
  Object.assign(CFG, JSON.parse(fs.readFileSync(path.join(__dirname, 'release-config.json'), 'utf8')));
} catch {
  /* 没有配置文件就用上面的默认值 */
}

// GitHub 兜底用的社区镜像前缀（治标不治本，Gitee 永远排第一）
const GH_MIRRORS = ['https://gh-proxy.com/', 'https://ghfast.top/'];

// 分卷大小：Gitee 附件 CDN 不支持 Range（回 200 全量），把安装包切成 8MB/卷的
// 独立附件（release.ps1 上传时切好），客户端并行整流下载每卷再按偏移拼回 ——
// 不需要 Range 也能多线程；每卷 8MB 也远低于 Gitee 免费版 100MB 单附件上限
const PART_SIZE = 8 * 1024 * 1024;

const GH_DL_BASE = `https://github.com/${CFG.githubOwner}/${CFG.githubRepo}/releases/download`;
const GITEE_DL_BASE = `https://gitee.com/${CFG.giteeOwner}/${CFG.giteeRepo}/releases/download`;
const GITEE_LATEST_API = `https://gitee.com/api/v5/repos/${CFG.giteeOwner}/${CFG.giteeRepo}/releases/latest`;
const GITEE_LIST_API = `https://gitee.com/api/v5/repos/${CFG.giteeOwner}/${CFG.giteeRepo}/releases`;
const GH_LATEST_API = `https://api.github.com/repos/${CFG.githubOwner}/${CFG.githubRepo}/releases/latest`;

const UA = 'aivoice-updater';

// ---- 长连接复用：分片下载频繁建连，keep-alive 省掉每次 TLS 握手 ----
let httpsAgent = null;
let httpAgent = null;
function getAgent(url) {
  if (/^http:/.test(url)) {
    if (!httpAgent) httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    return httpAgent;
  }
  if (!httpsAgent) httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
  return httpsAgent;
}

/** GET 一路跟随跳转（GitHub 附件→objects.githubusercontent.com，Gitee 附件→CDN），返回响应流 */
function httpGet(url, { headers = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http:') ? http : https;
    const req = mod.get(url, { headers: { 'User-Agent': UA, ...headers }, agent: getAgent(url) }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        httpGet(new URL(res.headers.location, url).toString(), { headers, timeoutMs }).then(resolve, reject);
        return;
      }
      resolve(res);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/** GET 小文本（API JSON / latest.yml），非 200 抛错 */
async function httpText(url, timeoutMs = 15000) {
  const res = await httpGet(url, { timeoutMs });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`HTTP ${res.statusCode}`);
  }
  let s = '';
  for await (const c of res) s += c;
  return s;
}

/** 探测一个源：文件大小 + 是否支持 Range（分片下载的前提），拿到头就掐断不拉正文 */
async function probeSource(url) {
  try {
    const res = await httpGet(url, { headers: { Range: 'bytes=0-0' }, timeoutMs: 10000 });
    const st = res.statusCode;
    const cr = res.headers['content-range']; // 形如 bytes 0-0/103111305
    const cl = parseInt(res.headers['content-length'], 10) || 0;
    res.destroy();
    if (st === 206 && cr) return { range: true, size: parseInt(String(cr).split('/')[1], 10) || 0 };
    if (st === 200) return { range: false, size: cl };
    return { range: false, size: 0 };
  } catch {
    return { range: false, size: 0 };
  }
}

/** 版本号比较：a > b 返回 1，等 0，小 -1 */
function cmpVer(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 4; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

/**
 * 拉最新 release 元数据：多源并发探测，取版本号最新的一份。
 * 源优先级：
 *   1. 指针文件 update/latest.json（仓库 raw 文件，走 CDN 不受 API 限流；release.ps1 每次发版更新）
 *   2. Gitee API（未鉴权有限流，高峰可能 403）
 *   3. GitHub API（兜底；只发 Gitee 的版本在这里看不到，属正常）
 * 全挂才抛错。
 */
async function fetchLatestMeta() {
  // 指针文件：仓库里的静态 JSON（release.ps1 每次发版同步更新），raw 直链走 CDN 无 API 限流
  const LATEST_POINTER = `https://gitee.com/${CFG.giteeOwner}/${CFG.giteeRepo}/raw/master/update/latest.json`;
  const cands = [];
  const errs = [];

  // 源 1：指针文件（raw，无限流）
  try {
    const j = JSON.parse(await httpText(LATEST_POINTER, 12000));
    const tag = String(j.tag || j.tag_name || '').replace(/^v/, '');
    const ver = String(j.version || tag).replace(/^v/, '');
    if (ver) {
      const exeName = `AIVoice-Setup-${ver}.exe`;
      cands.push({
        from: 'pointer',
        tag: ver,
        assets: [
          { name: exeName, size: 0, url: `${GITEE_DL_BASE}/v${ver}/${exeName}` },
          { name: 'latest.yml', size: 0, url: `${GITEE_DL_BASE}/v${ver}/latest.yml` },
        ],
      });
    }
  } catch (e) {
    errs.push(`pointer: ${(e && e.message) || e}`);
  }

  // 源 2/3：Gitee API + GitHub API
  const tries = [
    { name: 'gitee', urls: [GITEE_LATEST_API, `${GITEE_LIST_API}?per_page=1&direction=desc`] },
    { name: 'github', urls: [GH_LATEST_API] },
  ];
  for (const src of tries) {
    for (const u of src.urls) {
      try {
        const j = JSON.parse(await httpText(u, 12000));
        const rel = Array.isArray(j) ? j[0] : j;
        const tag = String((rel && rel.tag_name) || '').replace(/^v/, '');
        if (!tag) continue;
        const assets = ((rel && rel.assets) || [])
          .filter((a) => a && a.name && a.browser_download_url)
          .map((a) => ({ name: a.name, size: a.size || 0, url: a.browser_download_url }));
        cands.push({ from: src.name, tag, assets });
        break; // 该源拿到一个就够了
      } catch (e) {
        errs.push(`${src.name}: ${(e && e.message) || e}`);
      }
    }
  }

  if (!cands.length) throw new Error('所有源都拿不到版本信息（' + errs.join('；') + '）');
  // 多源可能各报各的（比如 Gitee 限流只剩 GitHub 旧版）：取版本号最新的一份
  cands.sort((a, b) => -cmpVer(a.tag, b.tag));
  return cands[0];
}

/**
 * 极简 YAML 解析，只认 electron-builder latest.yml 的结构：
 *   顶层 version / path / sha512（在 files 块之后！）+ files[0]（url / sha512 / size）
 */
function parseLatestYml(text) {
  const top = {};
  let firstFile = null;
  let cur = null;
  let inFiles = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const indent = raw.match(/^\s*/)[0].length;
    const t = raw.trim();
    if (!t) continue;
    if (indent === 0) {
      // 顶层键：结束 files 块
      const m = t.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
      if (!m) continue;
      inFiles = m[1] === 'files';
      cur = null;
      if (!inFiles) top[m[1]] = m[2];
      continue;
    }
    if (!inFiles) continue;
    if (t.startsWith('- ')) {
      cur = {};
      if (!firstFile) firstFile = cur;
      const m = t.slice(2).match(/^([A-Za-z0-9_]+):\s*(.*)$/);
      if (m) cur[m[1]] = m[2];
    } else if (cur) {
      const m = t.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
      if (m) cur[m[1]] = m[2];
    }
  }
  return { version: top.version, path: top.path, sha512: top.sha512, firstFile: firstFile || {} };
}

/**
 * 检查更新：返回 { version, from, exe: {urls,size,sha512}, zip: {urls,size}, assetNames }
 * exe/zip 的 urls 是按速度排的下载链：Gitee → GitHub 直连 → 社区镜像
 */
async function checkUpdate({ log = () => {} } = {}) {
  const meta = await fetchLatestMeta();
  const find = (re) => meta.assets.filter((a) => re.test(a.name));
  const ymlAsset = find(/^latest\.yml$/)[0];
  const zipAssets = find(/^desktop-dist\.zip$/);

  // latest.yml 带权威的版本号 / 大小 / SHA512（几 KB，顺手下载）
  let yml = null;
  if (ymlAsset) {
    try {
      yml = parseLatestYml(await httpText(ymlAsset.url, 12000));
    } catch (e) {
      log(`latest.yml 拉取失败（用 release 元数据兜底）：${e.message}`);
    }
  }
  const version = (yml && yml.version) || meta.tag;
  const exeName = `AIVoice-Setup-${version}.exe`;
  const partsRe = new RegExp(`^${exeName.replace(/\./g, '\\.')}\\.part\\d+$`);
  const hasExe = meta.assets.some((a) => a.name === exeName);
  const hasParts = meta.assets.some((a) => partsRe.test(a.name));
  if (!hasExe && !hasParts && !ymlAsset) throw new Error(`release v${meta.tag} 里没有安装包或分卷`);

  const ghUrl = (name) => `${GH_DL_BASE}/v${meta.tag}/${name}`;
  const giteeUrl = (name) => `${GITEE_DL_BASE}/v${meta.tag}/${name}`;
  // 谁响应了检查就用谁的原生 URL 打头，另一个平台的 URL 也补进链（文件双发后都存在）
  const chain = (asset) => {
    const urls = [];
    const gh = asset.url && /github\.com/.test(asset.url) ? asset.url : ghUrl(asset.name);
    const gt = asset.url && /gitee\.com/.test(asset.url) ? asset.url : giteeUrl(asset.name);
    if (/gitee\.com/.test(asset.url)) urls.push(asset.url, gh);
    else urls.push(gt, asset.url);
    for (const m of GH_MIRRORS) urls.push(m + gh);
    return [...new Set(urls)];
  };

  // 安装包：Gitee 只放分卷（release.ps1 不传整包，避开单附件 100MB 上限），
  // 所以 URL 一律按命名规则构造 —— 整包 URL 给 GitHub/镜像与整流模式，
  // 分卷模式自己会探测 gitee 的 part00，整包在 Gitee 404 不影响
  const exeSize = (yml && yml.firstFile && parseInt(yml.firstFile.size, 10)) || 0;
  const exeUrls = [giteeUrl(exeName), ghUrl(exeName)];
  for (const m of GH_MIRRORS) exeUrls.push(m + ghUrl(exeName));
  return {
    version,
    from: meta.from,
    assetNames: meta.assets.map((a) => a.name),
    exe: { urls: exeUrls, size: exeSize, sha512: (yml && yml.sha512) || '' },
    zip: { urls: zipAssets.length ? chain(zipAssets[0]) : [], size: (zipAssets[0] && zipAssets[0].size) || 0 },
  };
}

/** 下载并校验完整安装包：检查 → 智能下载 → SHA512，成功返回 { dest, version, via } */
async function downloadUpdate({ cacheDir, onProgress = () => {}, log = () => {} } = {}) {
  if (!cacheDir) throw new Error('缺 cacheDir');
  fs.mkdirSync(cacheDir, { recursive: true });
  const meta = await checkUpdate({ log });
  const dest = path.join(cacheDir, `AIVoice-Setup-${meta.version}.exe`);
  await downloadFile({ urls: meta.exe.urls, dest, size: meta.exe.size, sha512: meta.exe.sha512, onProgress, log });
  // 元数据落盘：安装器万一没生效，下次启动可校验缓存里的包直接续用，不必重下
  try {
    fs.writeFileSync(
      path.join(cacheDir, 'meta.json'),
      JSON.stringify({ version: meta.version, sha512: meta.exe.sha512, size: meta.exe.size }),
    );
  } catch {
    /* 写不进去只影响救援，不影响本次安装 */
  }
  return { dest, version: meta.version, via: meta.from };
}

/**
 * 智能下载（核心入口）：先探测各源能力，再按源特性选策略
 *   urls      下载链，按速度排序（Gitee 第一）
 *   dest      目标文件；分片模式旁边会写 dest.state.json 记录进度（中断续传用）
 *   size      总字节数；未知时自动探测
 *   sha512    base64（latest.yml 原样），校验失败会清掉缓存文件并抛错
 *   workers   分片模式并发连接数
 *   onProgress({ received, size, percent, speed })
 *
 * 策略：不支持 Range 的源（Gitee 附件 CDN 回 200 全量）整流直下，单流就有 2-4MB/s；
 *       整流失败/太慢再切支持 Range 的源（GitHub/镜像）走多线程分片 + 断点续传。
 */
async function downloadFile({
  urls,
  dest,
  size = 0,
  sha512: wantSha = '',
  workers = 8,
  onProgress = () => {},
  log = () => {},
} = {}) {
  if (!Array.isArray(urls) || !urls.length) throw new Error('没有可用的下载地址');
  const statePath = dest + '.state.json';

  // 逐个探测（最多 4 个源，每个 ~几百 ms）：拿到大小 + Range 能力
  const sources = [];
  for (const u of urls.slice(0, 4)) {
    const p = await probeSource(u);
    if (p.size) {
      if (!size) size = p.size;
      sources.push({ url: u, range: p.range });
    } else {
      log(`源不可用：${shorten(u)}`);
    }
    if (sources.length >= 3) break;
  }
  if (!size) throw new Error('拿不到文件大小，无法下载');

  const verify = async () => {
    if (!wantSha) return;
    const got = await sha512File(dest);
    if (got !== wantSha) {
      fs.rmSync(dest, { force: true });
      fs.rmSync(statePath, { force: true });
      fs.rmSync(statePath + '.parts.json', { force: true });
      throw new Error('安装包校验失败（下载不完整或被篡改），已清理缓存，请重试下载');
    }
  };

  // ---- 策略 0：分卷并行（源不支持 Range 时最快的方案，如 Gitee 附件 CDN） ----
  // 8MB/卷、8 并发整流，103MB 约 15-25 秒。注意：Gitee 只放分卷不放整包，
  // 所以分卷候选源直接从原始 URL 链里挑 gitee 的（整包 URL 在 Gitee 404 是正常的，
  // part00 是否存在由 partsDownload 自己探测，探测失败自然回退）
  const giteeWhole = urls.find((u) => /gitee\.com/.test(u));
  const wholeSrc = sources.find((x) => !x.range);
  const partsSrc = giteeWhole || (wholeSrc && wholeSrc.url);
  if (partsSrc && size > PART_SIZE) {
    try {
      await partsDownload({
        dir: partsSrc.replace(/\/[^/]+$/, ''),
        exeName: partsSrc.split('/').pop(),
        dest,
        size,
        workers,
        onProgress,
        log,
        statePath: statePath + '.parts.json',
      });
      await verify();
      fs.rmSync(statePath, { force: true });
      return dest;
    } catch (e) {
      log(`分卷并行不可用（${(e && e.message) || e}），改走整流/分片`);
    }
  }

  // ---- 策略 1：整流直下（Gitee 等不支持 Range 的源，速度快就赢在简单） ----
  for (const s of sources.filter((x) => !x.range)) {
    const got = await singleStream(s.url, dest, { onProgress, log, expect: size });
    if (got === size) {
      await verify();
      fs.rmSync(statePath, { force: true }); // 清掉可能残留的分片快照
      return dest;
    }
    log(`整流下载不完整（${got}/${size}）via ${shorten(s.url)}，换源`);
  }

  // ---- 策略 2：Range 源多线程分片 + 断点续传（GitHub/镜像） ----
  const rangeUrls = sources.filter((x) => x.range).map((x) => x.url);
  if (!rangeUrls.length) throw new Error('所有下载源都失败了');
  log(`整流源都不可用，改走多线程分片（${rangeUrls.length} 个源）`);
  await chunkedDownload({ urls: rangeUrls, dest, size, wantSha, workers, onProgress, log, statePath });
  await verify();
  return dest;
}

/**
 * 整流下载单个 URL（从头写 dest）。返回收到的字节数（成功 = expect）；
 * 带低速熔断：连上 12 秒后平均速度仍 < 200KB/s 就放弃，把机会让给分片源。
 */
function singleStream(url, dest, { onProgress = () => {}, log = () => {}, expect = 0 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let got = 0;
    let firstDataAt = 0;
    let lastT = 0;
    let lastBytes = 0;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const report = () => {
      const now = Date.now();
      if (!onProgress || now - lastT < 400) return;
      const dt = lastT ? (now - lastT) / 1000 : 0;
      const speed = dt > 0 ? Math.max(0, Math.round((got - lastBytes) / dt)) : 0;
      lastT = now;
      lastBytes = got;
      onProgress({ received: got, size: expect, percent: expect ? Math.min(100, Math.floor((got / expect) * 100)) : 0, speed });
    };
    const mod = url.startsWith('http:') ? http : https;
    const req = mod.get(url, { headers: { 'User-Agent': UA }, agent: getAgent(url) }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        singleStream(new URL(res.headers.location, url).toString(), dest, { onProgress, log, expect }).then(finish, () => finish(got));
        return;
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume();
        return finish(-1);
      }
      const out = fs.createWriteStream(dest);
      res.on('data', (d) => {
        got += d.length;
        if (!firstDataAt) firstDataAt = Date.now();
        report();
        // 低速熔断：给整流 12 秒机会，太慢就掐掉换分片源
        if (firstDataAt && Date.now() - firstDataAt > 12000 && got / ((Date.now() - firstDataAt) / 1000) < 200 * 1024) {
          log(`整流太慢（<200KB/s），掐掉换分片源`);
          req.destroy();
          try {
            out.destroy();
          } catch {}
          finish(got);
        }
      });
      res.pipe(out);
      out.on('finish', () => {
        report();
        if (onProgress && expect) onProgress({ received: got, size: expect, percent: 100, speed: 0 });
        finish(got);
      });
      out.on('error', () => finish(got));
      res.on('error', () => {
        try {
          out.destroy();
        } catch {}
        finish(got);
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error('连接超时')));
    req.on('error', () => finish(got));
  });
}

/**
 * 多线程分片下载（Range 源专用）：4MB 一片、8 并发、断点续传
 *   statePath 快照记录每片进度；进程中断后重跑接着下
 */
async function chunkedDownload({ urls, dest, size, wantSha = '', workers = 8, onProgress = () => {}, log = () => {}, statePath }) {
  // 断点续传：本地有同一文件同一尺寸的进度快照才复用
  let chunks;
  try {
    const old = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (old && old.size === size && Array.isArray(old.chunks) && fs.existsSync(dest) && fs.statSync(dest).size === size) {
      chunks = old.chunks;
      const done = chunks.filter((c) => c.done).length;
      if (done) log(`续传：${done}/${chunks.length} 片已完成，接着下`);
    }
  } catch {
    /* 没有快照就从零开始 */
  }
  if (!chunks) {
    // 按 ~4MB 一片切，至少 8 片（小文件没必要切太碎）、至多 32 片
    const n = Math.max(8, Math.min(32, Math.ceil(size / (4 * 1024 * 1024))));
    const per = Math.ceil(size / n);
    chunks = Array.from({ length: n }, (_, i) => ({
      start: i * per,
      end: Math.min(size, (i + 1) * per) - 1,
      got: 0,
      done: false,
    }));
    chunks[n - 1].end = size - 1;
    // 预分配文件大小，各分片按绝对位置写入
    const fh = fs.openSync(dest, 'w');
    try {
      fs.ftruncateSync(fh, size);
    } finally {
      fs.closeSync(fh);
    }
  }

  const fd = fs.openSync(dest, 'r+');
  let closed = false;

  // 进度节流：~0.4s 汇报一次（force=true 强制上报，用于每轮收尾补报 100%），speed 为字节/秒
  const report = makeReporter(chunks, size, onProgress);

  const saveState = () => {
    try {
      fs.writeFileSync(statePath, JSON.stringify({ size, chunks }));
    } catch {
      /* 快照写不进去最多丢失续传点 */
    }
  };

  // 单分片：沿下载链换源重试，直到拿满或全挂
  async function downloadChunk(c) {
    if (c.done) return true;
    for (const url of urls) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await pullRange(url, c);
          if (c.got >= c.end - c.start + 1) {
            c.done = true;
            saveState();
            return true;
          }
          log(`分片 ${c.start}..${c.end} 提前断流（got ${c.got}），重试`);
        } catch (e) {
          log(`分片 ${c.start}..${c.end} via ${shorten(url)}：${(e && e.message) || e}`);
        }
      }
    }
    return false;
  }

  // 拉一段 Range 追加进文件（c.got 为该片已落盘的累计字节；服务器忽略 Range 回 200 时只截属于本片的字节）
  function pullRange(url, c) {
    return new Promise((resolve, reject) => {
      const wantStart = c.start + c.got;
      const wantEnd = c.end;
      if (wantStart > wantEnd) {
        c.done = true;
        return resolve();
      }
      const target = c.end - c.start + 1; // 片总长（got 是累计值，完成判定用累计值比）
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        err ? reject(err) : resolve();
      };
      const mod = url.startsWith('http:') ? http : https;
      const req = mod.get(
        url,
        { headers: { Range: `bytes=${wantStart}-${wantEnd}`, 'User-Agent': UA }, agent: getAgent(url) },
        (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            pullRange(new URL(res.headers.location, url).toString(), c).then(
              () => finish(),
              finish,
            );
            return;
          }
          if (res.statusCode === 416) {
            // Range Not Satisfiable：这片其实已经拿全了（快照与实际不同步的兜底）
            c.got = target;
            c.done = true;
            res.resume();
            return finish();
          }
          if (res.statusCode !== 206 && res.statusCode !== 200) {
            res.resume();
            return finish(new Error(`HTTP ${res.statusCode}`));
          }
          let skipped = 0;
          res.on('data', (buf) => {
            let piece = buf;
            if (res.statusCode === 200) {
              // 全量响应里跳过本片起点之前的部分
              if (skipped + piece.length <= wantStart) {
                skipped += piece.length;
                return;
              }
              const drop = Math.min(wantStart - skipped, piece.length);
              piece = piece.slice(drop);
              skipped = wantStart;
            }
            const remain = target - c.got;
            if (piece.length > remain) piece = piece.slice(0, remain);
            if (piece.length > 0) {
              fs.writeSync(fd, piece, 0, piece.length, c.start + c.got);
              c.got += piece.length;
              report();
            }
            if (c.got >= target) {
              req.destroy(); // 200 全量模式下拿到本片就掐断连接
              finish();
            }
          });
          res.on('error', (e) => (c.got >= target ? finish() : finish(e)));
          res.on('end', () => (c.got >= target ? finish() : finish(new Error('服务器提前断流'))));
        },
      );
      req.setTimeout(20000, () => req.destroy(new Error('连接超时')));
      req.on('error', (e) => finish(e));
    });
  }

  try {
    // 分轮下载：一轮 = workers 并发把没完成的片跑一遍，全完则收工，否则再来（最多 3 轮）
    for (let pass = 1; pass <= 3; pass++) {
      const queue = chunks.map((c, i) => (c.done ? -1 : i)).filter((i) => i >= 0);
      let qi = 0;
      const worker = async () => {
        for (;;) {
          const i = qi++;
          if (i >= queue.length) return;
          await downloadChunk(chunks[queue[i]]);
        }
      };
      await Promise.all(Array.from({ length: workers }, worker));
      report(true);
      if (chunks.every((c) => c.done)) break;
      log(`第 ${pass} 轮后仍有 ${chunks.filter((c) => !c.done).length} 片未完成，换源再来`);
    }
    if (!chunks.every((c) => c.done)) throw new Error('所有下载源都不行了，分片下载失败');
    fs.rmSync(statePath, { force: true });
    return dest;
  } finally {
    if (!closed) {
      closed = true;
      fs.closeSync(fd);
    }
  }
}

/** 进度汇报器：items 里每项有 .got（已落盘字节），节流 ~0.4s 上报一次聚合进度 */
function makeReporter(items, size, onProgress) {
  let lastT = 0;
  let lastBytes = 0;
  return (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastT < 400) return;
    const received = items.reduce((s, it) => s + (it.got || 0), 0);
    const dt = lastT ? (now - lastT) / 1000 : 0;
    const speed = dt > 0 ? Math.max(0, Math.round((received - lastBytes) / dt)) : 0;
    lastT = now;
    lastBytes = received;
    onProgress({
      received,
      size,
      percent: size ? Math.min(100, Math.floor((received / size) * 100)) : 0,
      speed,
    });
  };
}

/**
 * 分卷并行下载（为不支持 Range 的源准备的提速方案，如 Gitee 附件 CDN）：
 * 服务端把安装包切成 8MB/卷的独立附件（release.ps1 上传时切好），客户端并行
 * 整流下载每个卷、按偏移写回同一文件 —— 不需要 Range 也能多线程。
 * 任何一卷拉不下来就整体抛错（上层回退整流/分片），SHA512 由上层统一校验。
 */
async function partsDownload({
  dir,
  exeName,
  dest,
  size,
  workers = 8,
  onProgress = () => {},
  log = () => {},
  statePath,
}) {
  const n = Math.min(99, Math.ceil(size / PART_SIZE));
  const pad = (i) => String(i).padStart(2, '0');
  const partUrl = (i) => `${dir}/${exeName}.part${pad(i)}`;
  const partLen = (i) => Math.min(PART_SIZE, size - i * PART_SIZE);

  // 探测 0 号卷存在且大小吻合（没传过分卷的旧版在这里快速失败，让上层回退）
  const p0 = await probeSource(partUrl(0));
  if (!p0.size || p0.size !== partLen(0)) throw new Error('分卷不存在或大小不符');

  // 断点续传：快照里已完成的卷直接跳过（卷内容早已按偏移写进目标文件）
  let done;
  try {
    const old = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (old && old.size === size && old.n === n && Array.isArray(old.done)) done = old.done;
  } catch {
    /* 没有快照就全部重下 */
  }
  if (!done || done.length !== n) done = Array.from({ length: n }, () => false);

  // 预分配目标文件
  const fh = fs.openSync(dest, 'w');
  try {
    fs.ftruncateSync(fh, size);
  } finally {
    fs.closeSync(fh);
  }
  const fd = fs.openSync(dest, 'r+');
  let closed = false;

  const parts = done.map((d, i) => ({ got: d ? partLen(i) : 0 }));
  const report = makeReporter(parts, size, onProgress);
  const saveState = () => {
    try {
      fs.writeFileSync(statePath, JSON.stringify({ size, n, done }));
    } catch {
      /* 快照写不进去最多丢失续传点 */
    }
  };

  try {
    let qi = 0;
    const queue = parts.map((p, i) => (done[i] ? -1 : i)).filter((i) => i >= 0);
    const worker = async () => {
      for (;;) {
        const i = qi++;
        if (i >= queue.length) return;
        const temp = `${dest}.p${pad(i)}`;
        let ok = false;
        for (let attempt = 0; attempt < 2 && !ok; attempt++) {
          const got = await singleStream(partUrl(i), temp, { expect: partLen(i) });
          ok = got === partLen(i);
          if (!ok) log(`分卷 ${i} 不完整（${got}/${partLen(i)}），重试`);
        }
        if (!ok) throw new Error(`分卷 ${i} 下载失败`);
        const buf = fs.readFileSync(temp);
        if (buf.length !== partLen(i)) throw new Error(`分卷 ${i} 大小异常`);
        fs.writeSync(fd, buf, 0, buf.length, i * PART_SIZE);
        fs.rmSync(temp, { force: true });
        done[i] = true;
        parts[i].got = partLen(i);
        saveState();
        report();
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
    report(true);
    if (!done.every(Boolean)) throw new Error('分卷未全部完成');
    fs.rmSync(statePath, { force: true });
    return dest;
  } finally {
    if (!closed) {
      closed = true;
      fs.closeSync(fd);
    }
    // 兜底清理卷临时文件（成功路径已逐个删过；失败路径可能有正在写的残留）
    for (let i = 0; i < n; i++) {
      try {
        fs.rmSync(`${dest}.p${pad(i)}`, { force: true });
      } catch {}
    }
  }
}

/** 流式算文件 SHA512（base64，与 latest.yml 同格式） */
function sha512File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha512');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('base64')));
    s.on('error', reject);
  });
}

/** 语义化版本比较：next > cur 才返回 true（只比数字段） */
function isNewer(next, cur) {
  const a = String(cur || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const b = String(next || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 4; i++) {
    if ((b[i] || 0) > (a[i] || 0)) return true;
    if ((b[i] || 0) < (a[i] || 0)) return false;
  }
  return false;
}

function shorten(u) {
  try {
    const x = new URL(u);
    return x.host.replace(/^www\./, '');
  } catch {
    return u;
  }
}

module.exports = {
  CFG,
  PART_SIZE,
  checkUpdate,
  downloadUpdate,
  downloadFile,
  singleStream,
  chunkedDownload,
  partsDownload,
  probeSource,
  sha512File,
  parseLatestYml,
  isNewer,
  httpText,
  GH_DL_BASE,
  GITEE_DL_BASE,
  GITEE_LATEST_API,
  GH_LATEST_API,
};
