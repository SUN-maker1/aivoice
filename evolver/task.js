// 真实游戏适配器：把 NeonSnakeGame 接进 evolver 引擎。
// 让策略在 Node 里确定性跑游戏，不再靠大模型逐帧读源码手操。
// 用法：node <evolver>/scripts/iterate.mjs phase1 --task <此文件> --policy <策略.js> ...

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
import fs from 'node:fs';
// game.js 可能在本目录（aivoice 工作区副本）或上级目录（原始桌面目录）
const GAME_DIR = fs.existsSync(path.join(HERE, 'game.js')) ? HERE : path.resolve(HERE, '..');
const NeonSnakeGame = require(path.join(GAME_DIR, 'game.js'));

// 固定随机种子，保证 A/B 对测公平可复现
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DT = 1 / 60; // 每步 1 帧

export function createTask(seed = 1, opts = {}) {
  const game = new NeonSnakeGame({ random: mulberry32(seed) });
  game.start('odyssey', 'arcade', {});
  let steps = 0;
  let lastState = game.state;
  const maxSteps = opts.maxSteps || 12000; // 后期赛区需要更长时间，默认给足 200 秒

  function observe() {
    const g = game;
    const head = g.snake[0];
    return {
      state: g.state,
      level: g.level,
      score: Math.round(g.score),
      cores: g.cores, quota: g.quota, totalCores: g.totalCores,
      head: head ? { x: head.x, y: head.y } : null,
      snake: g.snake.map((s) => ({ x: s.x, y: s.y })),
      direction: { ...g.direction },
      pickups: g.pickups.map((p) => ({ x: p.x, y: p.y, type: p.type })),
      walls: g.walls.map((w) => ({ x: w.x, y: w.y })),
      enemies: g.enemies.map((e) => ({ x: e.x, y: e.y })),
      boss: g.boss ? { x: g.boss.x, y: g.boss.y, charge: g.boss.charge || 0, angle: g.boss.angle || 0 } : null,
      // 危险预警：激光（horizontal+fixed+warning）与地雷（armed）
      lasers: (g.lasers || []).map((l) => ({ horizontal: l.horizontal, fixed: l.fixed, warning: l.warning || 0 })),
      mines: (g.mines || []).filter((m) => m.armed).map((m) => ({ x: m.x, y: m.y })),
      bullets: (g.bullets || []).map((b) => ({ x: b.x, y: b.y })),
      energy: Math.round(g.energy), energyMax: g.energyMax,
      cooldowns: { ...g.cooldowns },
      shields: g.shields,
      cols: 40, rows: 25,
      steps,
    };
  }

  // action: { dx, dy, skill? } 或方向字符串 'up'|'down'|'left'|'right'
  function step(action) {
    if (isOver()) return;
    if (game.state === 'upgrade') {
      // 升级：优先选护盾/电池/复兴，其次第一张；策略可通过 action.upgrade 指定
      const offers = game.currentOffers || [];
      const pick = (typeof action === 'object' && action.upgrade) || null;
      const pref = ['shield', 'battery', 'revive', 'pulseDamage', 'trail', 'growth'];
      let chosen = offers.find((u) => u.id === pick);
      if (!chosen) chosen = pref.map((id) => offers.find((u) => u.id === id)).find(Boolean);
      if (!chosen) chosen = offers[0];
      if (chosen) game.selectUpgrade(chosen.id);
      return;
    }
    if (game.state === 'intro') { game.tick(DT); return; }
    if (game.state === 'playing') {
      let dx, dy;
      if (typeof action === 'string') {
        const M = { up: [0,-1], down: [0,1], left: [-1,0], right: [1,0] };
        [dx, dy] = M[action] || [0, 0];
      } else if (action && typeof action === 'object') {
        dx = action.dx ?? 0; dy = action.dy ?? 0;
        if (action.skill && game.useSkill) game.useSkill(action.skill);
      }
      if (dx || dy) game.queueDirection(dx, dy);
    }
    try {
      game.tick(DT);
    } catch (e) {
      // 游戏引擎自身的偶发 bug（如 updateBullets 遍历时数组被 splice 导致 undefined），
      // 不修改游戏源码，这里兜底判为战斗失败，保证批量跑局不中断。
      game.state = 'gameover';
      steps++;
      return;
    }
    steps++;
    // 固定步长推进（每帧决策一次），超时判失败
    if (steps >= maxSteps && !isOver()) lastState = 'gameover';
  }

  function isOver() {
    return ['gameover', 'victory'].includes(game.state) || steps >= maxSteps;
  }

  function result() {
    const won = game.state === 'victory';
    let failureCause = null;
    if (!won) {
      if (steps >= maxSteps) failureCause = 'timeout';
      else if (game.state === 'gameover') failureCause = detectCause();
      else failureCause = 'unknown';
    }
    return {
      success: won,
      done: isOver(),
      failureCause,
      score: Math.round(game.score),
      level: game.level,
      totalCores: game.totalCores,
      steps,
    };
  }

  function detectCause() {
    const s = observe();
    if (!s.head) return 'no_head';
    // 撞墙
    if (s.head.x < 0 || s.head.y < 0 || s.head.x >= s.cols || s.head.y >= s.rows) return 'wall';
    // 撞自己
    if (s.snake.slice(1).some((p) => p.x === s.head.x && p.y === s.head.y)) return 'self';
    // 撞墙块
    if (s.walls.some((w) => w.x === s.head.x && w.y === s.head.y)) return 'wall_block';
    return 'combat'; // 敌人/BOSS/激光
  }

  return { observe, step, result };
}
