(function () {
  'use strict';
  const D = window.KIMITAN_DATA;
  const $ = id => document.getElementById(id);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const STORAGE_KEY = 'kimitanchishe_save_v1';
  const defaults = { best: 0, bestByMode: {}, credits: 0, wins: 0, kills: 0, games: 0, totalCores: 0, garage: {}, sound: true, tutorialSeen: false, selectedMode: 'odyssey', difficulty: 'arcade' };
  function loadProfile() {
    try {
      const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return { ...defaults, ...data, bestByMode: { ...defaults.bestByMode, ...(data.bestByMode || {}) }, garage: { ...(data.garage || {}) } };
    } catch (_) { return { ...defaults, bestByMode: {}, garage: {} }; }
  }
  let profile = loadProfile();
  let game = null, selectedMode = profile.selectedMode, difficulty = profile.difficulty;
  let modalKind = null, helpTab = 'controls', resultCommitted = false, lastFrame = performance.now(), uiTimer = 0, fpsFrames = 0, fpsTime = 0;
  let touchStart = null;
  const canvas = $('gameCanvas');
  const ctx = canvas.getContext('2d');
  function saveProfile() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(profile)); } catch (_) {} }
  function escapeHTML(value) { return String(value).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])); }
  function formatScore(n) { return String(Math.max(0, Math.round(n || 0))).padStart(6, '0'); }
  function formatTime(seconds) { const n = Math.max(0, Math.floor(seconds || 0)); return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`; }
  function toast(text, symbol = '◆') {
    const node = document.createElement('div'); node.className = 'toast'; node.innerHTML = `<b>${symbol}</b>${escapeHTML(text)}`;
    $('toastStack').appendChild(node); setTimeout(() => node.remove(), 2800);
  }
  class SynthAudio {
    constructor() { this.context = null; this.master = null; }
    init() {
      if (this.context) { if (this.context.state === 'suspended') this.context.resume(); return; }
      try {
        this.context = new (window.AudioContext || window.webkitAudioContext)();
        this.master = this.context.createGain(); this.master.gain.value = 0.16; this.master.connect(this.context.destination);
      } catch (_) {}
    }
    tone(freq, duration = 0.1, type = 'sine', volume = 0.25, slide = 1) {
      if (!profile.sound) return;
      this.init(); if (!this.context) return;
      const now = this.context.currentTime, oscillator = this.context.createOscillator(), gain = this.context.createGain();
      oscillator.type = type; oscillator.frequency.setValueAtTime(freq, now); oscillator.frequency.exponentialRampToValueAtTime(Math.max(20, freq * slide), now + duration);
      gain.gain.setValueAtTime(volume, now); gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
      oscillator.connect(gain); gain.connect(this.master); oscillator.start(now); oscillator.stop(now + duration + 0.02);
    }
    play(id) {
      const sounds = {
        click: [420, 0.04, 'square', 0.09, 1.3], core: [660, 0.09, 'sine', 0.22, 1.5], rare: [440, 0.25, 'triangle', 0.3, 2],
        dash: [130, 0.22, 'sawtooth', 0.25, 4], phase: [350, 0.4, 'sine', 0.3, 0.45], pulse: [100, 0.45, 'sine', 0.45, 5], slow: [500, 0.5, 'triangle', 0.25, 0.2],
        hit: [120, 0.32, 'sawtooth', 0.4, 0.25], shield: [250, 0.4, 'square', 0.22, 2.5], kill: [200, 0.13, 'square', 0.17, 0.5],
        boss: [70, 0.8, 'sawtooth', 0.35, 0.6], win: [440, 0.7, 'triangle', 0.3, 2], upgrade: [520, 0.4, 'sine', 0.25, 1.7]
      };
      if (sounds[id]) this.tone(...sounds[id]);
      if (id === 'win') setTimeout(() => this.tone(660, 0.5, 'triangle', 0.2, 1.5), 160);
    }
  }
  const audio = new SynthAudio();
  function updateMenu() {
    $('menuBest').textContent = formatScore(profile.best);
    $('menuCredits').textContent = profile.credits;
    $('menuWins').textContent = profile.wins;
    $('menuKills').textContent = profile.kills;
    $('soundButton').textContent = profile.sound ? '♫' : '×';
    $('soundButton').classList.toggle('muted', !profile.sound);
    document.querySelectorAll('[data-mode]').forEach(el => el.classList.toggle('selected', el.dataset.mode === selectedMode));
    document.querySelectorAll('[data-difficulty]').forEach(el => el.classList.toggle('active', el.dataset.difficulty === difficulty));
  }
  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(400, Math.round(rect.width * ratio)), h = Math.max(250, Math.round(rect.height * ratio));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  function launch(mode = selectedMode) {
    selectedMode = mode; profile.selectedMode = mode; profile.difficulty = difficulty; saveProfile();
    closeModal(false);
    $('menuScreen').classList.add('hidden'); $('gameScreen').classList.remove('hidden');
    audio.init();
    resultCommitted = false;
    game = new NeonSnakeGame({ onEvent: handleGameEvent, getRect: () => canvas.getBoundingClientRect() });
    window.kimitanGame = game;
    game.start(selectedMode, difficulty, profile);
    resizeCanvas(); updateHUD(true);
    if (!profile.tutorialSeen) showTutorial();
  }
  function goHome() {
    if (game && ['playing', 'intro', 'paused', 'upgrade'].includes(game.state)) {
      game.state = 'gameover';
    }
    game = null; window.kimitanGame = null;
    closeModal(false); $('gameScreen').classList.add('hidden'); $('menuScreen').classList.remove('hidden'); updateMenu();
  }
  function handleGameEvent(event) {
    if (event.type === 'start') audio.play('click');
    if (event.type === 'zone') {
      $('waveEyebrow').textContent = `SECTOR ${String(event.level).padStart(2, '0')} // ${event.zone.en}`;
      $('waveTitle').textContent = event.zone.name;
      $('waveSubtitle').textContent = event.zone.mechanic;
      $('waveBanner').classList.remove('hidden');
      setTimeout(() => $('waveBanner').classList.add('hidden'), 2000);
    }
    if (event.type === 'pickup') { audio.play(event.pickup === 'core' ? 'core' : 'rare'); feed(`${D.PICKUPS[event.pickup].name} 已同步`); }
    if (event.type === 'skill') audio.play(event.id);
    if (event.type === 'kill') { audio.play('kill'); feed(`${D.ENEMIES[event.enemy]?.name || '敌对信号'} 已击破`); }
    if (event.type === 'notice') toast(event.text, '›');
    if (event.type === 'anomaly') { feed(event.text); toast(event.text, '⚠'); }
    if (event.type === 'boss') { audio.play('boss'); toast(`警告：${event.boss.name} 已接入`, '⚠'); }
    if (event.type === 'bossHit') audio.play('kill');
    if (event.type === 'bossDown') audio.play('win');
    if (event.type === 'waveClear') audio.play('win');
    if (event.type === 'shield') { audio.play('shield'); toast(`防火墙抵挡：${event.reason}`, '⬡'); }
    if (event.type === 'revive') { audio.play('phase'); toast('备份意识已重构 · 4 秒保护', '✚'); }
    if (event.type === 'upgrade') showUpgrade(event.offers);
    if (event.type === 'upgradeSelected') { closeModal(false); audio.play('upgrade'); toast(`${event.upgrade.name} 已写入神经链路`, '+'); }
    if (event.type === 'pause') showPause();
    if (event.type === 'resume') closeModal(false);
    if (event.type === 'finish') showResult(event);
  }
  function feed(text) {
    const item = document.createElement('div'); item.className = 'feed-item'; item.textContent = text;
    $('eventFeed').prepend(item); while ($('eventFeed').children.length > 4) $('eventFeed').lastChild.remove();
    setTimeout(() => item.remove(), 3500);
  }
  function openModal(kind, html, wide = false) {
    modalKind = kind; $('modalContent').className = `modal${wide ? ' wide' : ''}`;
    $('modalContent').innerHTML = html; $('modalOverlay').classList.remove('hidden');
  }
  function closeModal(resume = true) {
    $('modalOverlay').classList.add('hidden'); $('modalContent').innerHTML = '';
    const previous = modalKind; modalKind = null;
    if (resume && game?.state === 'paused' && previous !== 'tutorial') game.resume();
  }
  function modalHeader(eyebrow, title, subtitle = '', closable = true) {
    return `${closable ? '<button class="modal-close" data-action="closeModal" aria-label="关闭">×</button>' : ''}<span class="modal-eyebrow">${eyebrow}</span><h2 id="modalTitle">${title}</h2>${subtitle ? `<p class="modal-subtitle">${subtitle}</p>` : ''}`;
  }
  function showTutorial() {
    if (game?.state === 'playing' || game?.state === 'intro') game.pause();
    modalKind = 'tutorial';
    openModal('tutorial', `${modalHeader('FIRST NEURAL LINK', '欢迎，霓虹驾驶员', '60 秒了解这套不太传统的贪吃蛇协议。', false)}
      <div class="help-grid">
        <div class="help-item"><kbd>WASD</kbd><div><strong>光轨导航</strong><p>方向键 / WASD 转向；也可以点击画布目标位置，或滑动屏幕。</p></div></div>
        <div class="help-item"><span class="help-icon">»</span><div><strong>SPACE · 冲刺</strong><p>高速移动并撞碎敌人与防火墙。撞到自身会切断部分光轨求生。</p></div></div>
        <div class="help-item"><span class="help-icon">◇</span><div><strong>Q · 相位</strong><p>短暂无敌，可穿自身、边界、子弹与激光，适合穿越险境。</p></div></div>
        <div class="help-item"><span class="help-icon">◎</span><div><strong>E · 脉冲</strong><p>范围伤害，清除弹幕和地雷。BOSS 战的主要输出手段。</p></div></div>
        <div class="help-item"><span class="help-icon">◴</span><div><strong>R · 时滞</strong><p>让敌人、弹幕与 BOSS 减速，你的蛇和技能冷却保持正常。</p></div></div>
        <div class="help-item"><span class="help-icon">×</span><div><strong>连击与成长</strong><p>连续吃核心提高倍率。完成目标后挑战 BOSS，胜利可选择三选一强化。</p></div></div>
      </div><p class="help-note">小提示：遇到危险不要只躲。SHIFT 刹车微调、冲刺主动进攻、相位穿过自己的身体，往往能打开新的路线。P / ESC 随时暂停。</p>
      <div class="modal-actions"><button class="primary-button" data-action="finishTutorial"><span>明白了，接入矩阵</span><b>↗</b></button></div>`);
  }
  function showPause() {
    if (!game) return;
    openModal('pause', `${modalHeader('CONNECTION SUSPENDED', '连接已暂停', '', false).replace('id="modalTitle"', 'id="modalTitle" class="pause-title center"')}
      <p class="pause-stats center">SCORE ${formatScore(game.score)} &nbsp; // &nbsp; SECTOR ${String(game.level).padStart(2, '0')} &nbsp; // &nbsp; ${formatTime(game.elapsed)}</p>
      <div class="modal-actions"><button class="primary-button" data-action="resume"><span>继续同步</span><small>RESUME</small></button><button class="secondary-button" data-action="restart">重新开始</button><button class="secondary-button" data-action="help">操作图鉴</button><button class="secondary-button danger-button" data-action="confirmHome">断开并返回</button></div>`, false);
  }
  function togglePause() {
    if (!game) return;
    if (game.state === 'paused' && modalKind === 'pause') { closeModal(false); game.resume(); }
    else if (game.state === 'playing' || game.state === 'intro') game.pause();
    else if (game.state === 'upgrade') toast('请先选择一项神经强化');
  }
  function showConfirmHome() {
    openModal('confirmHome', `${modalHeader('DISCONNECT?', '确定中止本次连接？', '本局未带出的临时数据将会丢失，永久档案不会受影响。')}<div class="modal-actions"><button class="secondary-button" data-action="pause">继续游戏</button><button class="primary-button" data-action="home"><span>确认断开</span></button></div>`);
  }
  function showUpgrade(offers) {
    openModal('upgrade', `${modalHeader('NEURAL EVOLUTION', '选择一项神经强化', `SECTOR ${String(game.level).padStart(2, '0')} 已净化 · 强化仅在本次连接生效`, false)}<div class="upgrade-grid">${offers.map(u => `<button class="upgrade-card" data-upgrade="${u.id}"><span class="rarity">${u.rarity} // LV.${(game.upgrades[u.id] || 0) + 1}</span><span class="upgrade-icon">${u.icon}</span><strong>${u.name}</strong><p>${u.description}</p><small>点击写入 →</small></button>`).join('')}</div>`, true);
  }
  function showResult(result) {
    if (resultCommitted) return;
    resultCommitted = true;
    const oldBest = profile.bestByMode[result.mode] || 0;
    const isRecord = result.score > oldBest;
    profile.best = Math.max(profile.best, result.score);
    profile.bestByMode[result.mode] = Math.max(oldBest, result.score);
    profile.credits += result.credits; profile.kills += result.kills; profile.totalCores += result.cores;
    profile.games++; if (result.won) profile.wins++;
    saveProfile(); audio.play(result.won ? 'win' : 'hit');
    const title = result.won ? (result.mode === 'zen' ? '同步完成' : '远征完成') : '连接中断';
    openModal('result', `${modalHeader(result.won ? 'PROTOCOL COMPLETE' : 'SIGNAL LOST', title, escapeHTML(result.reason), false)}
      <div class="result-score"><span>FINAL SCORE</span><strong class="${isRecord ? 'new-record' : ''}">${formatScore(result.score)}</strong>${isRecord ? '<small>◆ 新的个人同步纪录 ◆</small>' : `<small>本模式最高 ${formatScore(profile.bestByMode[result.mode])}</small>`}</div>
      <div class="result-grid"><div><span>抵达赛区</span><b>${String(result.level).padStart(2, '0')}</b></div><div><span>同步核心</span><b>${result.cores}</b></div><div><span>击破目标</span><b>${result.kills}</b></div><div><span>带出数据</span><b class="amber">+${result.credits}</b></div></div>
      <div class="modal-actions"><button class="primary-button" data-action="restart"><span>再次连接</span><small>RETRY</small></button><button class="secondary-button" data-action="garage">霓虹车库</button><button class="secondary-button" data-action="home">返回主菜单</button></div>`);
  }
  function showHelp(tab = helpTab) {
    helpTab = tab;
    if (game && (game.state === 'playing' || game.state === 'intro')) game.pause();
    let body = '';
    if (tab === 'controls') {
      const controls = [
        ['WASD / ↑↓←→', '网格转向', '支持两步输入缓冲，快速拐弯不会吞掉操作。'], ['鼠标 / 触屏', '目标导航', '点击画布位置自动寻路；触屏也可滑动或使用方向键。'],
        ['SPACE', '超频冲刺 · 25 EN', '2.1 秒高速与撞击伤害，可破坏防火墙、切割自身光轨。'], ['Q', '幽灵相位 · 35 EN', '3 秒无敌，穿越边界、身体、障碍与弹幕。'],
        ['E', '震荡脉冲 · 45 EN', '范围攻击并清除弹幕、地雷；可升级范围和伤害。'], ['R', '时间裂隙 · 60 EN', '敌方时间降至 42%，自身速度和冷却不变。'],
        ['SHIFT', '精密制动', '按住降低移动速度，便于密集障碍中的微调。'], ['P / ESC / H', '暂停 / 图鉴', 'P 或 ESC 暂停；H 随时打开本图鉴。']
      ];
      body = `<div class="help-grid">${controls.map(c => `<div class="help-item"><kbd>${c[0]}</kbd><div><strong>${c[1]}</strong><p>${c[2]}</p></div></div>`).join('')}</div><p class="help-note">技能消耗能量，核心可回复能量。连续拾取会提高连击倍率，最高 ×8；超过连击时限未拾取则重置。难度越高，敌人越快，但得分也越高。</p>`;
    } else if (tab === 'items') {
      body = `<div class="codex-grid">${Object.values(D.PICKUPS).map(p => `<div class="codex-item" style="--item-color:${p.color}"><i class="codex-shape"></i><div><strong>${p.name}</strong><p>${p.description}</p></div></div>`).join('')}</div>`;
    } else if (tab === 'enemies') {
      body = `<div class="codex-grid">${Object.values(D.ENEMIES).map(e => `<div class="codex-item" style="--item-color:${e.color}"><i class="codex-shape"></i><div><strong>${e.name} // ${e.hp} HP</strong><p>${e.description}</p></div></div>`).join('')}</div><p class="help-note">BOSS 有 3 个血量阶段，会在扇形弹、环形弹、冲锋、激光与布雷间变化。冲刺、脉冲和「等离子光轨」强化都能伤害 BOSS。</p>`;
    } else {
      body = `<div class="help-grid">${Object.entries(D.MODES).map(([id, m]) => `<div class="help-item"><span class="help-icon">${id === 'odyssey' ? '◇' : id === 'endless' ? '∞' : '⌁'}</span><div><strong>${m.name}</strong><p>${m.description}</p></div></div>`).join('')}</div><p class="help-note">远征共 5 区，每区都有 BOSS；无尽模式每 3 层 BOSS，敌人强度无限提升；禅境安全穿墙且无敌人，150 秒内尽可能保持连击。漫游难度自带 2 层护盾，街机 1 层，梦魇没有初始护盾。</p>`;
    }
    openModal('help', `${modalHeader('NEURAL DATABASE', '操作与矩阵图鉴', '所有信号均已解密。')}<div class="help-tabs">${[['controls','操作协议'],['items','核心道具'],['enemies','敌人档案'],['modes','模式规则']].map(t => `<button data-help-tab="${t[0]}" class="${tab === t[0] ? 'active' : ''}">${t[1]}</button>`).join('')}</div>${body}<div class="modal-actions"><button class="secondary-button" data-action="closeModal">关闭图鉴</button></div>`, true);
  }
  function garageCost(item, level) { return Math.round(item.baseCost * Math.pow(level + 1, 1.35)); }
  function showGarage() {
    openModal('garage', `${modalHeader('PERMANENT MODIFICATIONS', '霓虹车库', '消耗带出的数据碎片，永久强化之后的每一次连接。')}<div class="garage-balance"><span>可用数据碎片 // DATA SHARDS</span><b>◆ ${profile.credits}</b></div><div class="garage-list">${D.GARAGE.map(item => {
      const level = profile.garage[item.id] || 0, maxed = level >= item.max, cost = garageCost(item, level);
      return `<div class="garage-item"><span class="upgrade-icon">${item.icon}</span><div><strong>${item.name}</strong><p>${item.description}</p><div class="garage-level">${Array.from({ length: item.max }, (_, i) => `<i class="${i < level ? 'on' : ''}"></i>`).join('')}</div></div><button class="buy-button" data-buy="${item.id}" ${maxed || profile.credits < cost ? 'disabled' : ''}>${maxed ? 'MAX LEVEL' : `◆ ${cost} · 升级`}</button></div>`;
    }).join('')}</div><div class="modal-actions"><button class="secondary-button" data-action="closeModal">返回</button><button class="text-button" data-action="confirmReset">重置本地档案</button></div>`);
  }
  function buyGarage(id) {
    const item = D.GARAGE.find(g => g.id === id); if (!item) return;
    const level = profile.garage[id] || 0, cost = garageCost(item, level);
    if (level >= item.max || profile.credits < cost) { toast('数据碎片不足或已满级', '×'); return; }
    profile.credits -= cost; profile.garage[id] = level + 1; saveProfile(); audio.play('upgrade'); toast(`${item.name} 已升至 ${level + 1} 级`, '+'); showGarage(); updateMenu();
  }
  function showReset() {
    openModal('reset', `${modalHeader('LOCAL DATA', '重置所有本地进度？', '最高分、数据碎片和车库强化将被清除。此操作不可撤销。')}<div class="modal-actions"><button class="secondary-button" data-action="garage">取消</button><button class="primary-button" data-action="reset"><span>确认重置</span></button></div>`);
  }
  function updateHUD(force = false) {
    if (!game) return;
    const s = game.getSnapshot();
    $('runModeLabel').textContent = D.MODES[s.mode].name;
    $('zoneLabel').textContent = `${String(s.level).padStart(2, '0')} // ${s.zone.name}`;
    $('scoreValue').textContent = formatScore(s.score); $('bestValue').textContent = formatScore(Math.max(profile.bestByMode[s.mode] || 0, s.score));
    $('timerValue').textContent = s.mode === 'zen' ? formatTime(s.remaining) : formatTime(s.elapsed);
    $('lengthValue').textContent = s.length; $('energyValue').textContent = Math.floor(s.energy);
    $('energyBar').style.width = `${s.energy / s.energyMax * 100}%`;
    $('lengthBar').style.setProperty('--fill', `${Math.max(0, 100 - Math.min(100, s.length * 2.2))}%`);
    $('comboValue').textContent = `×${s.multiplier}`; $('comboBar').style.width = `${s.comboTimer / s.comboMax * 100}%`;
    $('runCreditsValue').textContent = s.credits; $('killsValue').textContent = s.kills; $('upgradesValue').textContent = s.upgrades; $('coresValue').textContent = s.cores;
    let objective, count, progress;
    if (s.boss) { objective = `击破 ${s.boss.name} · 阶段 ${s.boss.phase}`; count = `${Math.ceil(s.boss.hp)} HP`; progress = (1 - s.boss.hp / s.boss.maxHp) * 100; }
    else if (s.mode === 'zen') { objective = '限时同步 · 保持连击，追逐最高分'; count = `${s.cores} 核心`; progress = Math.min(100, s.cores % 10 * 10); }
    else { objective = s.mode === 'endless' && s.level % 3 !== 0 ? `同步 ${s.quota} 个核心 · 前往下一层` : `同步 ${s.quota} 个核心 · 召唤 ${s.zone.boss}`; count = `${Math.min(s.cores, s.quota)} / ${s.quota}`; progress = Math.min(100, s.cores / s.quota * 100); }
    $('objectiveText').textContent = objective; $('objectiveCount').textContent = count; $('objectiveBar').style.width = `${progress}%`; $('mobileObjective').textContent = objective;
    $('mobileEnergy').textContent = `${Math.floor(s.energy)} EN${s.shields ? ` · ${s.shields}盾` : ''}`;
    $('bossHud').classList.toggle('hidden', !s.boss);
    if (s.boss) { $('bossName').textContent = s.boss.name; $('bossHpText').textContent = `${Math.ceil(s.boss.hp / s.boss.maxHp * 100)}%`; $('bossHpBar').style.width = `${s.boss.hp / s.boss.maxHp * 100}%`; }
    const effectNames = { dash: '超频冲刺', phase: '幽灵相位', slow: '时间裂隙', magnet: '引力场', lock: '连击锁定', surge: '能量回流', invulnerable: '重构保护' };
    const effectHTML = Object.entries(s.effects).filter(([id, value]) => value > 0 && effectNames[id]).map(([id, value]) => `<div class="effect-chip"><span>${effectNames[id]}</span><b>${value.toFixed(1)}s</b></div>`).join('');
    const shieldHTML = s.shields ? `<div class="effect-chip"><span>防火墙 ×${s.shields}</span><b>ACTIVE</b></div>` : '';
    $('activeEffects').innerHTML = shieldHTML + effectHTML || '<span class="empty-effects">暂无增益效果</span>';
    document.querySelectorAll('.skill-button').forEach(button => {
      const id = button.dataset.input, cd = s.cooldowns[id], cost = game.skillCost(id), max = game.skillCooldown(id);
      button.classList.toggle('cooling', cd > 0); button.classList.toggle('active', s.effects[id] > 0); button.classList.toggle('unavailable', s.energy < cost && cd <= 0);
      button.querySelector('.skill-state').textContent = cd > 0 ? `${cd.toFixed(1)}s` : `${cost} EN`;
      button.querySelector('.cooldown').style.width = `${cd / max * 100}%`;
    });
    $('speedLabel').textContent = `VELOCITY ${(D.DIFFICULTIES.arcade.interval / s.speed).toFixed(1)}${s.shields ? ` // SHIELD ${s.shields}` : ''}`;
    $('fpsLabel').textContent = `${s.fps} FPS`;
  }
  function dispatchInput(id, pressed = true) {
    if (!game) return;
    if (['up', 'down', 'left', 'right'].includes(id)) {
      const dirs = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }; game.queueDirection(...dirs[id]);
    } else if (id === 'brake') game.brake = pressed;
    else if (pressed) { audio.init(); game.useSkill(id); }
  }
  function handleAction(action) {
    audio.play('click');
    if (action === 'launch') launch();
    else if (action === 'home') goHome();
    else if (action === 'pause') {
      if (modalKind === 'confirmHome' && game) { closeModal(false); showPause(); }
      else togglePause();
    }
    else if (action === 'resume') { closeModal(false); game?.resume(); }
    else if (action === 'restart') launch(selectedMode);
    else if (action === 'confirmHome') showConfirmHome();
    else if (action === 'help') showHelp();
    else if (action === 'garage') showGarage();
    else if (action === 'confirmReset') showReset();
    else if (action === 'reset') { profile = { ...defaults, bestByMode: {}, garage: {} }; saveProfile(); updateMenu(); goHome(); toast('本地档案已重置'); }
    else if (action === 'sound') { profile.sound = !profile.sound; saveProfile(); updateMenu(); if (profile.sound) audio.play('core'); toast(profile.sound ? '合成音效已开启' : '声音已静音'); }
    else if (action === 'fullscreen') {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => toast('浏览器不支持全屏'));
      else document.exitFullscreen?.();
    }
    else if (action === 'closeModal') {
      if (game?.state === 'paused') { closeModal(false); showPause(); }
      else if (modalKind === 'result' || modalKind === 'garage' && ['gameover', 'victory'].includes(game?.state)) goHome();
      else closeModal();
    }
    else if (action === 'finishTutorial') { profile.tutorialSeen = true; saveProfile(); closeModal(false); game?.resume(); }
  }
  document.addEventListener('click', event => {
    const mode = event.target.closest('[data-mode]');
    if (mode) { selectedMode = mode.dataset.mode; profile.selectedMode = selectedMode; saveProfile(); updateMenu(); audio.play('click'); return; }
    const diff = event.target.closest('[data-difficulty]');
    if (diff) { difficulty = diff.dataset.difficulty; updateMenu(); audio.play('click'); return; }
    const input = event.target.closest('[data-input]');
    if (input && !input.classList.contains('skill-button') && event.detail === 0) { dispatchInput(input.dataset.input); return; }
    const upgrade = event.target.closest('[data-upgrade]');
    if (upgrade) { game?.selectUpgrade(upgrade.dataset.upgrade); return; }
    const buy = event.target.closest('[data-buy]');
    if (buy) { buyGarage(buy.dataset.buy); return; }
    const tab = event.target.closest('[data-help-tab]');
    if (tab) { showHelp(tab.dataset.helpTab); return; }
    const action = event.target.closest('[data-action]');
    if (action) handleAction(action.dataset.action);
  });
  document.querySelectorAll('.skill-button').forEach(button => button.addEventListener('click', () => dispatchInput(button.dataset.input)));
  const keyDirections = { ArrowUp: [0, -1], KeyW: [0, -1], ArrowDown: [0, 1], KeyS: [0, 1], ArrowLeft: [-1, 0], KeyA: [-1, 0], ArrowRight: [1, 0], KeyD: [1, 0] };
  document.addEventListener('keydown', event => {
    const code = event.code;
    if (keyDirections[code] || ['Space', 'KeyQ', 'KeyE', 'KeyR', 'ShiftLeft', 'ShiftRight', 'KeyP', 'Escape', 'KeyH'].includes(code)) event.preventDefault();
    if (keyDirections[code]) { if (!event.repeat) dispatchInput(Object.keys({ ArrowUp: 1, KeyW: 1 }).includes(code) ? 'up' : ['ArrowDown', 'KeyS'].includes(code) ? 'down' : ['ArrowLeft', 'KeyA'].includes(code) ? 'left' : 'right'); return; }
    if ((code === 'ShiftLeft' || code === 'ShiftRight')) { dispatchInput('brake', true); return; }
    if (event.repeat) return;
    if (code === 'Space') dispatchInput('dash');
    else if (code === 'KeyQ') dispatchInput('phase');
    else if (code === 'KeyE') dispatchInput('pulse');
    else if (code === 'KeyR') dispatchInput('slow');
    else if (code === 'KeyP' || code === 'Escape') {
      if (code === 'Escape' && ['help', 'garage'].includes(modalKind)) handleAction('closeModal');
      else if (code === 'Escape' && modalKind === 'confirmHome') handleAction('pause');
      else if (!['upgrade', 'result', 'tutorial', 'reset'].includes(modalKind)) togglePause();
    } else if (code === 'KeyH') { if (modalKind === 'help') handleAction('closeModal'); else showHelp(); }
  });
  document.addEventListener('keyup', event => { if (event.code === 'ShiftLeft' || event.code === 'ShiftRight') dispatchInput('brake', false); });
  canvas.addEventListener('pointerdown', event => {
    touchStart = { x: event.clientX, y: event.clientY, time: performance.now(), id: event.pointerId };
    canvas.setPointerCapture?.(event.pointerId);
  });
  canvas.addEventListener('pointerup', event => {
    if (!touchStart) return;
    const dx = event.clientX - touchStart.x, dy = event.clientY - touchStart.y;
    if (Math.hypot(dx, dy) > 22) dispatchInput(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
    else if (event.pointerType === 'mouse') game?.steerTo(event.clientX, event.clientY);
    touchStart = null;
  });
  document.querySelectorAll('.dpad button, .touch-skills button').forEach(button => {
    button.addEventListener('pointerdown', event => { event.preventDefault(); dispatchInput(button.dataset.input); });
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden && game && (game.state === 'playing' || game.state === 'intro')) game.pause(); });
  window.addEventListener('blur', () => { if (game && (game.state === 'playing' || game.state === 'intro')) game.pause(); });
  window.addEventListener('resize', resizeCanvas);
  $('modalOverlay').addEventListener('click', event => { if (event.target === $('modalOverlay') && ['help', 'garage'].includes(modalKind)) handleAction('closeModal'); });
  function frame(now) {
    const dt = Math.min((now - lastFrame) / 1000, 0.05); lastFrame = now;
    fpsFrames++; fpsTime += dt;
    if (fpsTime >= 0.6) { if (game) game.fps = Math.round(fpsFrames / fpsTime); fpsFrames = 0; fpsTime = 0; }
    if (game) {
      game.tick(dt);
      resizeCanvas();
      game.draw(ctx, canvas.width, canvas.height, clamp(game.stepTimer / game.stepInterval(), 0, 1));
      uiTimer += dt; if (uiTimer >= 0.08) { updateHUD(); uiTimer = 0; }
    }
    requestAnimationFrame(frame);
  }
  updateMenu(); resizeCanvas(); requestAnimationFrame(frame);
  window.KIMITAN_UI = { launch, getProfile: () => profile, getGame: () => game, showHelp, showGarage };

})();
