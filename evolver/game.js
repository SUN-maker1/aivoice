(function (root) {
  'use strict';
  const D = root.KIMITAN_DATA || (typeof require !== 'undefined' ? require('./data.js') : null);
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const copy = p => ({ x: p.x, y: p.y });
  const key = p => `${p.x},${p.y}`;
  class NeonSnakeGame {
    constructor(options = {}) {
      this.options = options;
      this.onEvent = options.onEvent || (() => {});
      this.random = options.random || Math.random;
      this.visualRandom = Math.random;
      this.state = 'idle';
      this.particles = [];
      this.waves = [];
      this.run = null;
    }
    emit(type, detail = {}) { this.onEvent({ type, ...detail }); }
    rand(a, b) { return a + this.random() * (b - a); }
    randi(a, b) { return Math.floor(this.rand(a, b + 1)); }
    pick(list) { return list[Math.floor(this.random() * list.length)]; }
    start(mode = 'odyssey', difficulty = 'arcade', profile = {}) {
      this.mode = D.MODES[mode] ? mode : 'odyssey';
      this.difficultyId = D.DIFFICULTIES[difficulty] ? difficulty : 'arcade';
      this.difficulty = D.DIFFICULTIES[this.difficultyId];
      this.profile = profile;
      this.level = 1;
      this.zoneIndex = 0;
      this.zone = D.ZONES[0];
      this.state = 'intro';
      this.stateTimer = 2.2;
      this.elapsed = 0;
      this.remaining = this.mode === 'zen' ? 150 : 0;
      this.score = 0;
      this.kills = 0;
      this.cores = 0;
      this.runCredits = 0;
      this.totalCores = 0;
      this.upgradeCount = 0;
      this.upgrades = {};
      this.combo = 0;
      this.comboTimer = 0;
      this.multiplier = 1;
      this.energyMax = 100 + (profile.garage?.battery || 0) * 8;
      this.energy = this.energyMax;
      this.shields = this.difficulty.shields + (profile.garage?.armor || 0);
      this.shieldMax = Math.max(2, this.shields);
      this.revives = 0;
      this.enemies = [];
      this.bullets = [];
      this.mines = [];
      this.walls = [];
      this.pickups = [];
      this.lasers = [];
      this.particles = [];
      this.waves = [];
      this.effects = { dash: 0, phase: 0, pulse: 0, slow: 0, magnet: 0, lock: 0, surge: 0, invulnerable: 0 };
      this.cooldowns = { dash: 0, phase: 0, pulse: 0, slow: 0 };
      this.stepTimer = 0;
      this.enemySpawnTimer = 5;
      this.wallTimer = 12;
      this.anomalyTimer = 20;
      this.boss = null;
      this.bossPending = false;
      this.flash = 0;
      this.shake = 0;
      this.turnQueue = [];
      this.mouseTarget = null;
      this.brake = false;
      this.snake = [];
      const startLength = this.mode === 'zen' ? 8 : 6;
      for (let i = 0; i < startLength; i++) this.snake.push({ x: 10 - i, y: 12 });
      this.previousSnake = this.snake.map(copy);
      this.direction = { x: 1, y: 0 };
      this.lastDirection = copy(this.direction);
      this.setupZone(true);
      this.emit('start', { mode: this.mode });
      return this;
    }
    setupZone(first = false) {
      this.zoneIndex = (this.level - 1) % D.ZONES.length;
      this.zone = D.ZONES[this.zoneIndex];
      this.cores = 0;
      this.quota = this.mode === 'endless' ? 8 + this.level * 2 : this.zone.quota;
      this.enemies = [];
      this.bullets = [];
      this.mines = [];
      this.pickups = [];
      this.lasers = [];
      this.boss = null;
      this.bossPending = false;
      this.enemySpawnTimer = 4;
      this.wallTimer = 11;
      this.anomalyTimer = 18;
      this.buildWalls();
      this.snake = [{ x: 7, y: 12 }, { x: 6, y: 12 }, { x: 5, y: 12 }, { x: 4, y: 12 }];
      const targetLength = first ? (this.mode === 'zen' ? 8 : 6) : Math.min(this.snakeMax || 12, 12 + this.level);
      this.snakeMax = Math.max(targetLength, this.snakeMax || 6);
      while (this.snake.length < targetLength) this.snake.push(copy(this.snake[this.snake.length - 1]));
      this.previousSnake = this.snake.map(copy);
      this.direction = { x: 1, y: 0 };
      this.lastDirection = copy(this.direction);
      this.turnQueue = [];
      this.stepTimer = 0;
      this.state = 'intro';
      this.stateTimer = 2.2;
      this.effects.invulnerable = 2.5;
      this.spawnPickup('core');
      this.spawnPickup(this.random() < 0.5 ? 'surge' : 'data');
      const initialEnemies = this.mode === 'zen' ? 0 : Math.min(1 + Math.floor(this.level / 2), 3);
      for (let i = 0; i < initialEnemies; i++) this.spawnEnemy();
      this.emit('zone', { zone: this.zone, level: this.level, first });
    }
    buildWalls() {
      this.walls = [];
      if (this.mode === 'zen' || this.level === 1) return;
      const count = Math.min(2 + this.level, 9);
      for (let n = 0; n < count; n++) {
        const horizontal = this.random() > 0.5;
        const length = this.randi(2, 4);
        const x = this.randi(12, D.COLS - 8);
        const y = this.randi(3, D.ROWS - 4);
        for (let i = 0; i < length; i++) {
          const p = { x: x + (horizontal ? i : 0), y: y + (horizontal ? 0 : i) };
          if (p.x < D.COLS - 2 && p.y < D.ROWS - 2 && !this.walls.some(w => key(w) === key(p))) this.walls.push(p);
        }
      }
    }
    occupied(p, includePickups = false) {
      if (this.snake.some(s => s.x === p.x && s.y === p.y)) return true;
      if (this.walls.some(s => s.x === p.x && s.y === p.y)) return true;
      if (this.enemies.some(e => Math.floor(e.x) === p.x && Math.floor(e.y) === p.y)) return true;
      if (includePickups && this.pickups.some(e => Math.floor(e.x) === p.x && Math.floor(e.y) === p.y)) return true;
      return false;
    }
    freeCell(minHeadDistance = 5) {
      for (let i = 0; i < 150; i++) {
        const p = { x: this.randi(1, D.COLS - 2), y: this.randi(1, D.ROWS - 2) };
        if (!this.occupied(p, true) && distance(p, this.snake[0]) >= minHeadDistance) return p;
      }
      return { x: D.COLS - 3, y: 2 };
    }
    spawnPickup(type = 'core', at = null) {
      if (this.pickups.filter(p => p.type === 'core' || p.type === 'prism').length >= 4 && (type === 'core' || type === 'prism')) return;
      const p = at ? { x: clamp(Math.round(at.x), 1, D.COLS - 2), y: clamp(Math.round(at.y), 1, D.ROWS - 2) } : this.freeCell(4);
      this.pickups.push({ ...p, type, age: 0, life: type === 'core' ? 999 : 16, pulse: this.rand(0, TAU) });
    }
    randomDrop(at) {
      const roll = this.random();
      const type = roll < 0.19 ? 'surge' : roll < 0.32 ? 'data' : roll < 0.43 ? 'shield' : roll < 0.55 ? 'magnet' : roll < 0.66 ? 'lock' : roll < 0.76 ? 'chrono' : roll < 0.86 ? 'nova' : 'prism';
      this.spawnPickup(type, at || this.freeCell());
    }
    spawnEnemy(type = null, at = null) {
      if (this.mode === 'zen' || this.enemies.length >= 7 + this.level * 2) return;
      const p = at || this.freeCell(9);
      type = type || this.pick(this.zone.enemies);
      const spec = D.ENEMIES[type];
      this.enemies.push({ id: ++NeonSnakeGame.nextId, type, x: p.x + 0.5, y: p.y + 0.5, hp: spec.hp + Math.floor((this.level - 1) / 4), maxHp: spec.hp + Math.floor((this.level - 1) / 4), dir: this.rand(0, TAU), timer: this.rand(1, 3), state: 'move', age: 0, hit: 0, trailTimer: 0 });
    }
    queueDirection(x, y) {
      if (this.state !== 'playing' && this.state !== 'intro') return false;
      const last = this.turnQueue.length ? this.turnQueue[this.turnQueue.length - 1] : this.direction;
      if ((last.x === -x && last.y === -y) || (last.x === x && last.y === y)) return false;
      if (this.turnQueue.length < 2) this.turnQueue.push({ x, y });
      this.mouseTarget = null;
      return true;
    }
    steerTo(x, y) {
      if (this.state !== 'playing') return;
      const rect = this.options.getRect?.();
      if (rect) { x = (x - rect.left) / rect.width * D.COLS; y = (y - rect.top) / rect.height * D.ROWS; }
      this.mouseTarget = { x: clamp(x, 0, D.COLS - 1), y: clamp(y, 0, D.ROWS - 1) };
    }
    skillCost(id) { return Math.ceil(D.SKILLS[id].cost * Math.pow(0.9, this.upgrades.efficiency || 0)); }
    skillCooldown(id) {
      let value = D.SKILLS[id].cooldown;
      if (id === 'slow') value -= (this.upgrades.chrono || 0);
      return Math.max(2, value);
    }
    useSkill(id, free = false) {
      if (this.state !== 'playing' || !D.SKILLS[id]) return false;
      if (this.cooldowns[id] > 0) { this.emit('notice', { text: '协议冷却中' }); return false; }
      const cost = free ? 0 : this.skillCost(id);
      if (this.energy < cost) { this.emit('notice', { text: '能量不足 · 收集核心回复' }); return false; }
      this.energy -= cost;
      this.cooldowns[id] = this.skillCooldown(id);
      if (id === 'pulse') this.firePulse(free ? 1 : 0);
      else {
        let duration = D.SKILLS[id].duration;
        if (id === 'phase') duration += (this.upgrades.phaseDuration || 0) * 0.8;
        if (id === 'dash') duration += (this.upgrades.dashDuration || 0) * 0.45;
        if (id === 'slow') duration += (this.upgrades.chrono || 0) * 1.5;
        this.effects[id] = Math.max(this.effects[id], duration);
        if (id === 'dash') this.effects.invulnerable = Math.max(this.effects.invulnerable, 0.25);
      }
      this.emit('skill', { id });
      return true;
    }
    firePulse(bonus = 0) {
      this.effects.pulse = 0.65;
      const radius = 5 + (this.upgrades.pulseRadius || 0) * 1.5 + bonus * 2;
      const damage = 1 + (this.upgrades.pulseDamage || 0) + bonus;
      const head = this.snake[0];
      this.waves.push({ x: head.x + 0.5, y: head.y + 0.5, age: 0, life: 0.65, radius, color: this.zone.color });
      const beforeBullets = this.bullets.length;
      this.bullets = this.bullets.filter(b => distance(b, { x: head.x + 0.5, y: head.y + 0.5 }) > radius);
      this.mines = this.mines.filter(m => distance(m, head) > radius);
      if (beforeBullets > this.bullets.length) this.addScore((beforeBullets - this.bullets.length) * 20);
      [...this.enemies].forEach(enemy => {
        if (distance(enemy, { x: head.x + 0.5, y: head.y + 0.5 }) <= radius) this.damageEnemy(enemy, damage, 'pulse');
      });
      if (this.boss && distance(this.boss, head) <= radius + this.boss.radius) this.damageBoss(damage);
      this.lasers = this.lasers.filter(l => l.age < 0.7 || distance(l, head) > radius);
      this.shake = Math.max(this.shake, 5);
    }
    tick(dt) {
      if (!this.snake.length || this.state === 'paused' || this.state === 'upgrade' || this.state === 'gameover' || this.state === 'victory' || this.state === 'idle') return;
      dt = Math.min(Math.max(dt, 0), 0.05);
      this.updateCosmetics(dt);
      if (this.state === 'intro') {
        this.stateTimer -= dt;
        if (this.stateTimer <= 0) { this.state = 'playing'; this.emit('notice', { text: this.mode === 'zen' ? '150 秒自由同步开始' : '连接稳定 · 开始同步' }); }
        return;
      }
      this.elapsed += dt;
      this.flash = Math.max(0, this.flash - dt * 2);
      this.shake = Math.max(0, this.shake - dt * 20);
      const timeScale = this.effects.slow > 0 ? 0.42 : 1;
      for (const id of Object.keys(this.cooldowns)) this.cooldowns[id] = Math.max(0, this.cooldowns[id] - dt);
      for (const id of Object.keys(this.effects)) this.effects[id] = Math.max(0, this.effects[id] - dt);
      const regen = this.difficulty.energyRegen + (this.profile.garage?.capacitor || 0) * 0.7 + (this.upgrades.regen || 0) * 2;
      this.energy = Math.min(this.energyMax, this.energy + regen * (this.effects.surge > 0 ? 2.4 : 1) * dt);
      if (this.comboTimer > 0 && this.effects.lock <= 0) {
        this.comboTimer -= dt;
        if (this.comboTimer <= 0) { this.combo = 0; this.multiplier = 1; }
      }
      if (this.mode === 'zen') {
        this.remaining -= dt;
        if (this.remaining <= 0) { this.remaining = 0; this.finish(true, '时间同步完成'); return; }
      }
      this.stepTimer += dt;
      let safety = 0;
      while (this.stepTimer >= this.stepInterval() && safety++ < 3) {
        this.stepTimer -= this.stepInterval();
        this.stepSnake();
        if (this.state !== 'playing') return;
      }
      this.updatePickups(dt);
      this.updateEnemies(dt * timeScale);
      this.updateBullets(dt * timeScale);
      this.updateMines(dt);
      this.updateLasers(dt * timeScale);
      this.updateBoss(dt * timeScale);
      this.updateSpawning(dt);
      this.checkTailCombat(dt);
    }
    stepInterval() {
      let interval = this.difficulty.interval - Math.min(0.025, this.totalCores * 0.00035);
      if (this.mode === 'zen') interval = 0.14 - Math.min(0.025, this.totalCores * 0.0005);
      interval -= (this.upgrades.growth || 0) * 0.006;
      if (this.effects.dash > 0) interval *= 0.48;
      if (this.brake) interval *= 1.85;
      return Math.max(0.055, interval);
    }
    stepSnake() {
      this.previousSnake = this.snake.map(copy);
      if (this.turnQueue.length) this.direction = this.turnQueue.shift();
      else if (this.mouseTarget) this.autoNavigate();
      this.lastDirection = copy(this.direction);
      const head = this.snake[0];
      let next = { x: head.x + this.direction.x, y: head.y + this.direction.y };
      const outside = next.x < 0 || next.x >= D.COLS || next.y < 0 || next.y >= D.ROWS;
      if (outside) {
        if (this.mode === 'zen' || this.effects.phase > 0) {
          next.x = (next.x + D.COLS) % D.COLS;
          next.y = (next.y + D.ROWS) % D.ROWS;
          this.effects.invulnerable = Math.max(this.effects.invulnerable, 0.1);
          this.emit('wrap');
        } else { this.hitPlayer('撞上矩阵边界'); return; }
      }
      const bodyHit = this.snake.slice(0, -1).some(s => s.x === next.x && s.y === next.y);
      if (bodyHit && this.effects.phase <= 0) {
        if (this.effects.dash > 0 && this.snake.length > 6) {
          const cut = this.snake.findIndex(s => s.x === next.x && s.y === next.y);
          this.snake = this.snake.slice(0, Math.max(4, cut));
          this.snakeMax = Math.max(6, this.snakeMax - 2);
          this.addScore(75);
          this.emit('notice', { text: '光轨切割 · 牺牲长度换取生路' });
        } else { this.hitPlayer('咬到自己的光轨'); return; }
      }
      if (this.walls.some(w => w.x === next.x && w.y === next.y)) {
        if (this.effects.phase > 0 || this.effects.dash > 0) {
          this.walls = this.walls.filter(w => w.x !== next.x || w.y !== next.y);
          this.addScore(35);
          this.burst(next.x + 0.5, next.y + 0.5, this.zone.color, 10);
        } else { this.hitPlayer('撞上防火墙'); return; }
      }
      this.snake.unshift(next);
      this.snake.pop();
      const pickupIndex = this.pickups.findIndex(p => Math.round(p.x) === next.x && Math.round(p.y) === next.y);
      if (pickupIndex >= 0) this.collectPickup(this.pickups[pickupIndex], pickupIndex);
      if (this.mode !== 'zen') this.checkEnemyCollision();
    }
    autoNavigate() {
      const head = this.snake[0], target = this.mouseTarget;
      if (Math.abs(head.x + 0.5 - target.x) < 0.7 && Math.abs(head.y + 0.5 - target.y) < 0.7) { this.mouseTarget = null; return; }
      const choices = [];
      if (Math.abs(target.x - head.x) > 0.6) choices.push({ x: Math.sign(target.x - head.x), y: 0 });
      if (Math.abs(target.y - head.y) > 0.6) choices.push({ x: 0, y: Math.sign(target.y - head.y) });
      for (const dir of choices) {
        if (dir.x === -this.direction.x && dir.y === -this.direction.y) continue;
        const next = { x: head.x + dir.x, y: head.y + dir.y };
        const blocked = this.walls.some(w => key(w) === key(next)) || this.snake.slice(0, -2).some(s => key(s) === key(next));
        if (!blocked || this.effects.phase > 0) { this.direction = dir; return; }
      }
    }
    updatePickups(dt) {
      const head = this.snake[0];
      const magnetRadius = (this.upgrades.magnet || 0) * 1.5 + (this.profile.garage?.magnet || 0) * 0.6 + (this.effects.magnet > 0 ? 7 : 0);
      for (let i = this.pickups.length - 1; i >= 0; i--) {
        const p = this.pickups[i];
        p.age += dt;
        p.life -= dt;
        const headCenter = { x: head.x + 0.5, y: head.y + 0.5 };
        const center = { x: p.x + (Number.isInteger(p.x) ? 0.5 : 0), y: p.y + (Number.isInteger(p.y) ? 0.5 : 0) };
        const dist = distance(center, headCenter);
        if (magnetRadius > 0 && dist < magnetRadius && dist > 0.1) {
          if (Number.isInteger(p.x)) p.x += 0.5;
          if (Number.isInteger(p.y)) p.y += 0.5;
          const speed = (2.5 + (magnetRadius - dist) * 0.6) * dt;
          p.x += (headCenter.x - center.x) / dist * speed;
          p.y += (headCenter.y - center.y) / dist * speed;
        }
        const collectionCenter = { x: p.x + (Number.isInteger(p.x) ? 0.5 : 0), y: p.y + (Number.isInteger(p.y) ? 0.5 : 0) };
        if (distance(collectionCenter, headCenter) < 0.7) { this.collectPickup(p, i); continue; }
        if (p.life <= 0) this.pickups.splice(i, 1);
      }
      if (!this.pickups.some(p => p.type === 'core' || p.type === 'prism') && this.state === 'playing' && !this.boss) this.spawnPickup(this.random() < 0.12 ? 'prism' : 'core');
    }
    collectPickup(p, index) {
      if (!p || !this.pickups.includes(p)) return;
      if (index >= 0 && this.pickups[index] === p) this.pickups.splice(index, 1);
      else this.pickups.splice(this.pickups.indexOf(p), 1);
      const growth = 1 + (this.upgrades.growth || 0);
      if (p.type === 'core' || p.type === 'prism') {
        const prism = p.type === 'prism';
        this.grow(prism ? growth * 2 : growth);
        this.cores++;
        this.totalCores++;
        this.energy = Math.min(this.energyMax, this.energy + (prism ? 35 : 18));
        this.addCombo();
        this.addScore((prism ? 300 : 100) * this.multiplier);
        this.runCredits += prism ? 3 : 1;
        this.burst(p.x + 0.5, p.y + 0.5, D.PICKUPS[p.type].color, prism ? 25 : 12);
        this.emit('pickup', { pickup: p.type, combo: this.combo });
        if (!this.boss) this.spawnPickup(this.random() < 0.11 ? 'prism' : 'core');
        if (this.random() < 0.17 && this.pickups.length < 5) this.randomDrop();
        if (this.mode !== 'zen' && this.cores >= this.quota && !this.boss && !this.bossPending) {
          if (this.mode === 'endless' && this.level % 3 !== 0) {
            this.state = 'upgrade';
            this.emit('waveClear', { level: this.level });
            this.offerUpgrades();
          } else this.summonBoss();
        }
      } else {
        if (p.type === 'surge') { this.energy = Math.min(this.energyMax, this.energy + 55); this.effects.surge = 8; }
        if (p.type === 'shield') this.shields = Math.min(this.shieldMax, this.shields + 1);
        if (p.type === 'magnet') this.effects.magnet = Math.max(this.effects.magnet, 8);
        if (p.type === 'lock') { this.effects.lock = Math.max(this.effects.lock, 8); this.addCombo(); }
        if (p.type === 'chrono') {
          if (this.mode === 'zen') this.remaining += 8;
          else this.effects.slow = Math.max(this.effects.slow, 3);
        }
        if (p.type === 'data') this.runCredits += 12;
        if (p.type === 'nova') this.firePulse(1);
        this.addScore(75);
        this.burst(p.x + 0.5, p.y + 0.5, D.PICKUPS[p.type].color, 14);
        this.emit('pickup', { pickup: p.type });
      }
    }
    grow(amount) {
      for (let i = 0; i < amount; i++) this.snake.push(copy(this.snake[this.snake.length - 1]));
      this.snakeMax = Math.max(this.snakeMax || 0, this.snake.length);
    }
    addCombo() {
      this.combo++;
      this.comboTimer = 5 + (this.upgrades.comboWindow || 0) * 1.5;
      this.multiplier = Math.min(8, 1 + Math.floor(this.combo / 3) * 0.5);
    }
    addScore(base) {
      const value = Math.round(base * this.difficulty.score * (1 + (this.upgrades.score || 0) * 0.2));
      this.score += value;
      return value;
    }
    updateSpawning(dt) {
      if (this.mode === 'zen') {
        if (this.random() < dt * 0.14 && this.pickups.length < 4) this.randomDrop();
        return;
      }
      if (!this.bossPending && !this.boss) {
        this.enemySpawnTimer -= dt;
        if (this.enemySpawnTimer <= 0) {
          this.spawnEnemy();
          this.enemySpawnTimer = Math.max(2.4, 8 - this.level * 0.45) / this.difficulty.spawnRate;
        }
      }
      this.anomalyTimer -= dt;
      if (this.anomalyTimer <= 0) {
        this.anomalyTimer = Math.max(10, 23 - this.level);
        const roll = this.random();
        if (roll < 0.34) {
          for (let i = 0; i < 3; i++) this.randomDrop();
          this.emit('anomaly', { text: '矩阵异变：核心雨 · 稀有道具已投放' });
        } else if (roll < 0.67 && this.level > 1) {
          const horizontal = this.random() > 0.5;
          const fixed = horizontal ? this.randi(2, D.ROWS - 3) : this.randi(2, D.COLS - 3);
          this.lasers.push({ horizontal, fixed, age: 0, warning: 1.4, duration: 0.65, x: 0, y: 0 });
          this.emit('anomaly', { text: '矩阵异变：扫描激光即将贯穿赛区' });
        } else {
          this.spawnEnemy('drifter');
          if (this.level > 2) this.spawnEnemy('drifter');
          this.emit('anomaly', { text: '矩阵异变：巡弋体增援抵达' });
        }
      }
    }
    updateEnemies(dt) {
      if (this.mode === 'zen') return;
      const head = this.snake[0];
      for (const enemy of [...this.enemies]) {
        enemy.age += dt;
        enemy.timer -= dt;
        enemy.hit = Math.max(0, enemy.hit - dt * 4);
        const spec = D.ENEMIES[enemy.type];
        let speed = spec.speed * this.difficulty.enemySpeed * (1 + (this.level - 1) * 0.035);
        if (enemy.type === 'chaser') {
          const lead = { x: head.x + this.direction.x * 2 + 0.5, y: head.y + this.direction.y * 2 + 0.5 };
          const targetAngle = Math.atan2(lead.y - enemy.y, lead.x - enemy.x);
          enemy.dir = this.turnToward(enemy.dir, targetAngle, dt * 2.4);
        } else if (enemy.type === 'drifter') {
          const nx = enemy.x + Math.cos(enemy.dir) * speed * dt;
          const ny = enemy.y + Math.sin(enemy.dir) * speed * dt;
          if (nx < 0.6 || nx > D.COLS - 0.6 || this.wallAt(nx, enemy.y)) { enemy.dir = Math.PI - enemy.dir; enemy.hit = 0.3; }
          if (ny < 0.6 || ny > D.ROWS - 0.6 || this.wallAt(enemy.x, ny)) { enemy.dir = -enemy.dir; enemy.hit = 0.3; }
        } else if (enemy.type === 'charger') {
          if (enemy.state === 'move' && enemy.timer <= 0) {
            enemy.state = 'telegraph'; enemy.timer = 0.85;
            enemy.dir = Math.atan2(head.y + 0.5 - enemy.y, head.x + 0.5 - enemy.x);
          } else if (enemy.state === 'telegraph') {
            speed = 0;
            if (enemy.timer <= 0) { enemy.state = 'charge'; enemy.timer = 0.8; this.emit('enemyCharge'); }
          } else if (enemy.state === 'charge') {
            speed *= 6;
            if (enemy.timer <= 0) { enemy.state = 'move'; enemy.timer = this.rand(2.5, 4); }
          }
        } else if (enemy.type === 'miner') {
          enemy.dir += Math.sin(enemy.age * 1.3) * dt * 0.6;
          if (enemy.timer <= 0) {
            if (this.mines.length < 18) this.mines.push({ x: enemy.x, y: enemy.y, age: 0, life: 14, armed: false });
            enemy.timer = this.rand(2.4, 4);
          }
        } else if (enemy.type === 'sentinel') {
          const dist = distance(enemy, head);
          const targetAngle = Math.atan2(head.y - enemy.y, head.x - enemy.x);
          enemy.dir = this.turnToward(enemy.dir, dist < 7 ? targetAngle + Math.PI : targetAngle + Math.PI / 2, dt * 2);
          if (enemy.timer <= 0) {
            this.fireBullet(enemy.x, enemy.y, targetAngle, 5.1, 'enemy');
            enemy.timer = Math.max(1.3, 2.8 - this.level * 0.1);
          }
        }
        const nextX = enemy.x + Math.cos(enemy.dir) * speed * dt;
        const nextY = enemy.y + Math.sin(enemy.dir) * speed * dt;
        if (nextX > 0.5 && nextX < D.COLS - 0.5) enemy.x = nextX; else enemy.dir = Math.PI - enemy.dir;
        if (nextY > 0.5 && nextY < D.ROWS - 0.5) enemy.y = nextY; else enemy.dir = -enemy.dir;
        if (this.effects.dash <= 0 && this.effects.phase <= 0 && distance(enemy, { x: head.x + 0.5, y: head.y + 0.5 }) < 0.65) this.hitPlayer(`${spec.name}突破了光轨`);
      }
    }
    turnToward(current, target, amount) {
      let diff = ((target - current + Math.PI * 3) % TAU) - Math.PI;
      return current + clamp(diff, -amount, amount);
    }
    wallAt(x, y) { return this.walls.some(w => Math.floor(x) === w.x && Math.floor(y) === w.y); }
    fireBullet(x, y, angle, speed = 5, owner = 'enemy') {
      this.bullets.push({ x, y, vx: Math.cos(angle) * speed * this.difficulty.bulletSpeed, vy: Math.sin(angle) * speed * this.difficulty.bulletSpeed, age: 0, life: 8, owner, radius: 0.17 });
    }
    updateBullets(dt) {
      const head = this.snake[0];
      for (let i = this.bullets.length - 1; i >= 0; i--) {
        const b = this.bullets[i];
        b.x += b.vx * dt; b.y += b.vy * dt; b.age += dt; b.life -= dt;
        if (b.life <= 0 || b.x < -1 || b.x > D.COLS + 1 || b.y < -1 || b.y > D.ROWS + 1 || this.wallAt(b.x, b.y)) { this.bullets.splice(i, 1); continue; }
        if (this.effects.phase <= 0 && distance(b, { x: head.x + 0.5, y: head.y + 0.5 }) < 0.48) {
          this.bullets.splice(i, 1);
          if (this.effects.dash > 0) this.addScore(15);
          else { this.hitPlayer('被追踪弹击中'); if (this.state !== 'playing') return; }
        }
      }
    }
    updateMines(dt) {
      const head = this.snake[0];
      for (let i = this.mines.length - 1; i >= 0; i--) {
        const m = this.mines[i]; m.age += dt; m.life -= dt;
        if (m.age > 0.7) m.armed = true;
        if (m.life <= 0) { this.mines.splice(i, 1); continue; }
        if (m.armed && distance(m, { x: head.x + 0.5, y: head.y + 0.5 }) < 0.7) {
          this.mines.splice(i, 1);
          if (this.effects.phase <= 0 && this.effects.dash <= 0) this.hitPlayer('触发感应地雷');
          else this.addScore(30);
          this.waves.push({ x: m.x, y: m.y, age: 0, life: 0.4, radius: 2.3, color: '#ffc857' });
        }
      }
    }
    updateLasers(dt) {
      const head = this.snake[0];
      for (let i = this.lasers.length - 1; i >= 0; i--) {
        const l = this.lasers[i]; l.age += dt;
        if (l.age > l.warning + l.duration) { this.lasers.splice(i, 1); continue; }
        if (l.age >= l.warning && this.effects.phase <= 0 && this.effects.invulnerable <= 0) {
          const hit = l.horizontal ? Math.abs(head.y + 0.5 - l.fixed) < 0.55 : Math.abs(head.x + 0.5 - l.fixed) < 0.55;
          if (hit) { this.hitPlayer('被矩阵扫描激光命中'); return; }
        }
      }
    }
    checkEnemyCollision() {
      if (this.effects.dash <= 0) return;
      const head = this.snake[0];
      for (const enemy of [...this.enemies]) {
        if (distance(enemy, { x: head.x + 0.5, y: head.y + 0.5 }) < 0.95) this.damageEnemy(enemy, 99, 'dash');
      }
      if (this.boss && distance(this.boss, { x: head.x + 0.5, y: head.y + 0.5 }) < this.boss.radius + 0.8) this.damageBoss(1 + Math.floor((this.upgrades.dashDuration || 0) / 2));
    }
    damageEnemy(enemy, amount, source) {
      if (!this.enemies.includes(enemy) || enemy.hit > 0.1) return;
      enemy.hp -= amount;
      enemy.hit = 0.35;
      this.burst(enemy.x, enemy.y, D.ENEMIES[enemy.type].color, 8);
      if (enemy.hp <= 0) {
        this.enemies.splice(this.enemies.indexOf(enemy), 1);
        this.kills++;
        this.addCombo();
        this.addScore((160 + this.level * 15) * this.multiplier);
        this.runCredits += 2;
        if (this.random() < 0.42) this.randomDrop({ x: enemy.x, y: enemy.y });
        this.emit('kill', { enemy: enemy.type, source });
        if (enemy.type === 'drifter' && this.level >= 4 && this.random() < 0.3) {
          this.spawnEnemy('chaser', { x: clamp(enemy.x + 1, 1, D.COLS - 2), y: clamp(enemy.y, 1, D.ROWS - 2) });
        }
      }
    }
    checkTailCombat(dt) {
      if (!this.upgrades.trail || this.mode === 'zen') return;
      this.trailTick = (this.trailTick || 0) + dt;
      if (this.trailTick < 0.3) return;
      this.trailTick = 0;
      for (const enemy of [...this.enemies]) {
        if (this.snake.slice(4).some(s => distance(enemy, { x: s.x + 0.5, y: s.y + 0.5 }) < 0.5)) this.damageEnemy(enemy, this.upgrades.trail, 'trail');
      }
      if (this.boss && this.snake.slice(5).some(s => distance(this.boss, { x: s.x + 0.5, y: s.y + 0.5 }) < this.boss.radius)) {
        this.boss.trailHit = (this.boss.trailHit || 0) + 1;
        if (this.boss.trailHit >= 4) { this.damageBoss(this.upgrades.trail); this.boss.trailHit = 0; }
      }
    }
    summonBoss() {
      this.bossPending = true;
      this.pickups = this.pickups.filter(p => p.type !== 'core' && p.type !== 'prism');
      this.enemies = this.enemies.slice(0, 2);
      this.bullets = [];
      const cycle = Math.floor((this.level - 1) / D.ZONES.length);
      const maxHp = Math.round((10 + this.level * 4) * (this.difficultyId === 'story' ? 0.8 : this.difficultyId === 'nightmare' ? 1.35 : 1));
      this.boss = { x: D.COLS - 7, y: D.ROWS / 2, hp: maxHp, maxHp, radius: 1.45 + Math.min(cycle * 0.15, 0.6), age: 0, timer: 2.2, summonTimer: 7, hit: 0, phase: 1, angle: Math.PI, name: this.zone.boss, pattern: this.zoneIndex, charge: 0 };
      this.emit('boss', { boss: this.boss, zone: this.zone });
    }
    updateBoss(dt) {
      const b = this.boss;
      if (!b || this.state !== 'playing') return;
      b.age += dt; b.timer -= dt; b.summonTimer -= dt; b.hit = Math.max(0, b.hit - dt * 4);
      b.phase = b.hp < b.maxHp * 0.35 ? 3 : b.hp < b.maxHp * 0.7 ? 2 : 1;
      const head = this.snake[0];
      const targetAngle = Math.atan2(head.y + 0.5 - b.y, head.x + 0.5 - b.x);
      if (b.charge > 0) {
        b.charge -= dt;
        b.x += Math.cos(b.angle) * 8 * dt;
        b.y += Math.sin(b.angle) * 8 * dt;
      } else {
        b.angle = this.turnToward(b.angle, targetAngle + Math.sin(b.age * 0.7) * 0.7, dt * (0.35 + b.phase * 0.12));
        const speed = 0.75 + b.phase * 0.25;
        b.x += Math.cos(b.angle) * speed * dt;
        b.y += Math.sin(b.angle) * speed * dt;
      }
      if (b.x < 2 || b.x > D.COLS - 2) { b.angle = Math.PI - b.angle; b.charge = 0; }
      if (b.y < 2 || b.y > D.ROWS - 2) { b.angle = -b.angle; b.charge = 0; }
      b.x = clamp(b.x, 1.5, D.COLS - 1.5); b.y = clamp(b.y, 1.5, D.ROWS - 1.5);
      if (b.timer <= 0) { this.bossAttack(b); b.timer = Math.max(0.85, 2.5 - b.phase * 0.35 - this.level * 0.04); }
      if (b.summonTimer <= 0 && b.phase >= 2) {
        this.spawnEnemy(this.zoneIndex % 2 ? 'charger' : 'chaser');
        if (b.phase === 3) this.spawnEnemy('drifter');
        b.summonTimer = 8 - b.phase;
        this.emit('anomaly', { text: 'BOSS 释放了增援信号' });
      }
      if (distance(b, { x: head.x + 0.5, y: head.y + 0.5 }) < b.radius + 0.45) {
        if (this.effects.dash > 0 || this.effects.phase > 0) this.damageBoss(this.effects.dash > 0 ? 1 : 0);
        else { this.hitPlayer(`被 ${b.name} 吞噬`); return; }
      }
    }
    bossAttack(b) {
      const head = this.snake[0];
      const aim = Math.atan2(head.y + 0.5 - b.y, head.x + 0.5 - b.x);
      const pattern = (b.pattern + b.phase - 1) % 5;
      if (pattern === 0) {
        const count = 7 + b.phase * 2;
        for (let i = 0; i < count; i++) this.fireBullet(b.x, b.y, i / count * TAU + b.age * 0.2, 4.4 + b.phase * 0.4, 'boss');
      } else if (pattern === 1) {
        for (let i = -2 - b.phase; i <= 2 + b.phase; i++) this.fireBullet(b.x, b.y, aim + i * 0.17, 6.2, 'boss');
      } else if (pattern === 2) {
        b.angle = aim; b.charge = 0.85 + b.phase * 0.12;
        this.waves.push({ x: b.x, y: b.y, age: 0, life: 0.5, radius: 3, color: '#ff3fa4' });
      } else if (pattern === 3) {
        const horizontal = this.random() > 0.5;
        const positions = horizontal ? [head.y + 0.5, clamp(head.y + 4, 1, D.ROWS - 1)] : [head.x + 0.5, clamp(head.x + 5, 1, D.COLS - 1)];
        positions.slice(0, b.phase >= 2 ? 2 : 1).forEach(fixed => this.lasers.push({ horizontal, fixed, age: 0, warning: 1.15, duration: 0.7 }));
      } else {
        const count = 3 + b.phase;
        for (let i = 0; i < count; i++) {
          const angle = i / count * TAU;
          this.mines.push({ x: clamp(b.x + Math.cos(angle) * 3, 1, D.COLS - 1), y: clamp(b.y + Math.sin(angle) * 3, 1, D.ROWS - 1), age: 0, life: 10, armed: false });
        }
        this.fireBullet(b.x, b.y, aim, 7.5, 'boss');
      }
      this.emit('bossAttack', { pattern });
    }
    damageBoss(amount) {
      const b = this.boss;
      if (!b || amount <= 0 || b.hit > 0.15) return;
      b.hp -= amount;
      b.hit = 0.28;
      this.flash = Math.max(this.flash, 0.12);
      this.shake = Math.max(this.shake, 4);
      this.addScore(90 * amount);
      this.burst(b.x, b.y, this.zone.color, 12);
      this.emit('bossHit', { hp: b.hp, maxHp: b.maxHp });
      if (b.hp <= 0) {
        this.addScore(1800 + this.level * 300);
        this.runCredits += 18 + this.level * 3;
        this.kills++;
        this.burst(b.x, b.y, '#ffffff', 55);
        this.waves.push({ x: b.x, y: b.y, age: 0, life: 1.1, radius: 15, color: this.zone.color });
        this.boss = null;
        this.bossPending = false;
        this.bullets = [];
        this.mines = [];
        this.lasers = [];
        this.enemies = [];
        this.emit('bossDown', { level: this.level });
        if (this.mode === 'odyssey' && this.level >= D.ZONES.length) { this.finish(true, '零号奇点已净化'); return; }
        this.state = 'upgrade';
        this.offerUpgrades();
      }
    }
    offerUpgrades() {
      const available = D.UPGRADES.filter(u => (this.upgrades[u.id] || 0) < u.max);
      if (!available.length) {
        this.addScore(2500);
        this.advanceLevel();
        return;
      }
      const pool = [...available], offers = [];
      while (offers.length < Math.min(3, pool.length)) offers.push(pool.splice(Math.floor(this.random() * pool.length), 1)[0]);
      this.currentOffers = offers;
      this.emit('upgrade', { offers });
    }
    selectUpgrade(id) {
      if (this.state !== 'upgrade') return false;
      const upgrade = this.currentOffers?.find(u => u.id === id);
      if (!upgrade) return false;
      this.upgrades[id] = (this.upgrades[id] || 0) + 1;
      this.upgradeCount++;
      if (id === 'battery') { this.energyMax += 20; this.energy = Math.min(this.energyMax, this.energy + 20); }
      if (id === 'shield') { this.shieldMax++; this.shields = Math.min(this.shieldMax, this.shields + 1); }
      if (id === 'revive') this.revives++;
      this.energy = Math.min(this.energyMax, this.energy + 25);
      this.emit('upgradeSelected', { upgrade });
      this.advanceLevel();
      return true;
    }
    advanceLevel() {
      this.level++;
      if (this.mode === 'endless' && this.level > D.ZONES.length) this.difficulty = { ...this.difficulty, enemySpeed: D.DIFFICULTIES[this.difficultyId].enemySpeed * (1 + Math.floor((this.level - 1) / 5) * 0.1), bulletSpeed: D.DIFFICULTIES[this.difficultyId].bulletSpeed * (1 + Math.floor((this.level - 1) / 5) * 0.08) };
      this.setupZone(false);
    }
    hitPlayer(reason) {
      if (this.state !== 'playing' || this.effects.invulnerable > 0 || this.effects.phase > 0) return;
      if (this.shields > 0) {
        this.shields--;
        this.effects.invulnerable = 2;
        this.combo = 0; this.multiplier = 1; this.comboTimer = 0;
        this.bullets = this.bullets.filter(b => distance(b, this.snake[0]) > 6);
        this.enemies.forEach(e => { if (distance(e, this.snake[0]) < 5) e.hp -= 1; });
        this.shake = 12; this.flash = 0.7;
        this.waves.push({ x: this.snake[0].x, y: this.snake[0].y, age: 0, life: 0.7, radius: 7, color: '#72a7ff' });
        this.emit('shield', { reason });
        return;
      }
      if (this.revives > 0) {
        this.revives--;
        const head = copy(this.snake[0]);
        this.snake = [head];
        for (let i = 1; i < Math.max(5, Math.floor(this.snakeMax / 2)); i++) this.snake.push({ x: clamp(head.x - this.direction.x * i, 0, D.COLS - 1), y: clamp(head.y - this.direction.y * i, 0, D.ROWS - 1) });
        this.effects.invulnerable = 4;
        this.enemies = []; this.bullets = []; this.mines = []; this.lasers = [];
        if (this.boss) this.boss.hp = Math.max(1, this.boss.hp - 2);
        this.firePulse(2);
        this.emit('revive');
        return;
      }
      this.finish(false, reason);
    }
    finish(won, reason) {
      if (this.state === 'gameover' || this.state === 'victory') return;
      this.state = won ? 'victory' : 'gameover';
      const fortune = 1 + (this.profile.garage?.fortune || 0) * 0.1;
      const earned = Math.floor(this.runCredits * fortune + (won ? 25 : 0));
      const result = { won, reason, score: Math.round(this.score), kills: this.kills, cores: this.totalCores, level: this.level, credits: earned, elapsed: this.elapsed, mode: this.mode, upgrades: this.upgradeCount };
      this.emit('finish', result);
    }
    pause() {
      if (this.state === 'playing' || this.state === 'intro') { this.previousState = this.state; this.state = 'paused'; this.emit('pause'); return true; }
      return false;
    }
    resume() {
      if (this.state === 'paused') { this.state = this.previousState || 'playing'; this.emit('resume'); return true; }
      return false;
    }
    getSnapshot() {
      return {
        state: this.state, mode: this.mode, level: this.level, zone: this.zone, score: Math.round(this.score), energy: this.energy, energyMax: this.energyMax,
        length: this.snake.length, shields: this.shields, shieldMax: this.shieldMax, cores: this.cores, quota: this.quota, combo: this.combo,
        multiplier: this.multiplier, comboTimer: this.comboTimer, comboMax: 5 + (this.upgrades.comboWindow || 0) * 1.5,
        kills: this.kills, credits: this.runCredits, upgrades: this.upgradeCount, elapsed: this.elapsed, remaining: this.remaining,
        effects: { ...this.effects }, cooldowns: { ...this.cooldowns }, boss: this.boss ? { hp: Math.max(0, this.boss.hp), maxHp: this.boss.maxHp, name: this.boss.name, phase: this.boss.phase } : null,
        speed: this.stepInterval(), fps: this.fps || 60
      };
    }
    updateCosmetics(dt) {
      for (let i = this.particles.length - 1; i >= 0; i--) {
        const p = this.particles[i]; p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 0.97; p.vy *= 0.97;
        if (p.life <= 0) this.particles.splice(i, 1);
      }
      for (let i = this.waves.length - 1; i >= 0; i--) { this.waves[i].age += dt; if (this.waves[i].age >= this.waves[i].life) this.waves.splice(i, 1); }
      if (this.particles.length > 400) this.particles.splice(0, this.particles.length - 400);
    }
    burst(x, y, color, count = 10) {
      for (let i = 0; i < count; i++) {
        const angle = this.visualRandom() * TAU, speed = this.visualRandom() * 5 + 1;
        this.particles.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: this.visualRandom() * 0.6 + 0.25, maxLife: 0.85, color, size: this.visualRandom() * 0.12 + 0.04 });
      }
    }
    draw(ctx, width, height, alpha = 1) {
      if (!this.snake.length || !this.zone) return;
      const sx = width / D.COLS, sy = height / D.ROWS, size = Math.min(sx, sy);
      ctx.save();
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = this.zone.bg; ctx.fillRect(0, 0, width, height);
      const shakeX = this.shake ? (this.visualRandom() - 0.5) * this.shake : 0;
      const shakeY = this.shake ? (this.visualRandom() - 0.5) * this.shake : 0;
      ctx.translate(shakeX, shakeY);
      this.drawGrid(ctx, width, height, sx, sy);
      for (const wall of this.walls) this.drawWall(ctx, wall, sx, sy);
      for (const p of this.pickups) this.drawPickup(ctx, p, sx, sy);
      for (const m of this.mines) this.drawMine(ctx, m, sx, sy);
      for (const l of this.lasers) this.drawLaser(ctx, l, width, height, sx, sy);
      for (const b of this.bullets) this.drawBullet(ctx, b, sx, sy);
      for (const e of this.enemies) this.drawEnemy(ctx, e, sx, sy);
      if (this.boss) this.drawBoss(ctx, this.boss, sx, sy);
      this.drawSnake(ctx, sx, sy, alpha);
      for (const w of this.waves) {
        const t = w.age / w.life;
        ctx.globalAlpha = 1 - t; ctx.strokeStyle = w.color; ctx.lineWidth = Math.max(1, size * 0.13 * (1 - t));
        ctx.shadowColor = w.color; ctx.shadowBlur = 15; ctx.beginPath(); ctx.arc(w.x * sx, w.y * sy, w.radius * t * size, 0, TAU); ctx.stroke();
      }
      ctx.shadowBlur = 0;
      for (const p of this.particles) {
        ctx.globalAlpha = clamp(p.life / p.maxLife, 0, 1); ctx.fillStyle = p.color;
        ctx.fillRect(p.x * sx, p.y * sy, Math.max(1.5, p.size * size), Math.max(1.5, p.size * size));
      }
      ctx.globalAlpha = 1;
      if (this.effects.slow > 0) {
        ctx.strokeStyle = '#ffc85722'; ctx.lineWidth = 1;
        for (let i = 0; i < 5; i++) { ctx.beginPath(); ctx.arc(width / 2, height / 2, (i + 1) * width / 10 + Math.sin(this.elapsed * 2) * 5, 0, TAU); ctx.stroke(); }
        ctx.fillStyle = '#ffc85708'; ctx.fillRect(0, 0, width, height);
      }
      if (this.effects.phase > 0) { ctx.fillStyle = '#ad58ff08'; ctx.fillRect(0, 0, width, height); }
      if (this.flash > 0) { ctx.globalAlpha = this.flash * 0.35; ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, width, height); }
      ctx.restore();
    }
    drawGrid(ctx, width, height, sx, sy) {
      ctx.lineWidth = 1; ctx.strokeStyle = this.zone.color + '0d'; ctx.beginPath();
      for (let x = 0; x <= D.COLS; x++) { ctx.moveTo(x * sx, 0); ctx.lineTo(x * sx, height); }
      for (let y = 0; y <= D.ROWS; y++) { ctx.moveTo(0, y * sy); ctx.lineTo(width, y * sy); }
      ctx.stroke();
      ctx.strokeStyle = this.zone.color + '28'; ctx.strokeRect(1, 1, width - 2, height - 2);
      const glow = ctx.createRadialGradient(width / 2, height / 2, 10, width / 2, height / 2, width * 0.7);
      glow.addColorStop(0, this.zone.color + '07'); glow.addColorStop(1, '#00000000'); ctx.fillStyle = glow; ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = this.zone.color + '25'; ctx.font = `${Math.max(8, height * 0.016)}px monospace`;
      ctx.fillText(`${String(this.level).padStart(2, '0')} // ${this.zone.en}`, 13, 19);
    }
    drawWall(ctx, w, sx, sy) {
      const pad = 2;
      ctx.fillStyle = '#17182a'; ctx.strokeStyle = this.zone.accent + '88'; ctx.lineWidth = 1;
      ctx.fillRect(w.x * sx + pad, w.y * sy + pad, sx - pad * 2, sy - pad * 2); ctx.strokeRect(w.x * sx + pad, w.y * sy + pad, sx - pad * 2, sy - pad * 2);
      ctx.strokeStyle = this.zone.accent + '33'; ctx.beginPath(); ctx.moveTo(w.x * sx + 4, w.y * sy + 4); ctx.lineTo((w.x + 1) * sx - 4, (w.y + 1) * sy - 4); ctx.stroke();
    }
    drawPickup(ctx, p, sx, sy) {
      const spec = D.PICKUPS[p.type], x = (p.x + (Number.isInteger(p.x) ? 0.5 : 0)) * sx, y = (p.y + (Number.isInteger(p.y) ? 0.5 : 0)) * sy;
      const r = Math.min(sx, sy) * (p.type === 'prism' ? 0.34 : 0.26);
      const pulse = 1 + Math.sin(p.age * 5 + p.pulse) * 0.15;
      ctx.save(); ctx.translate(x, y); ctx.rotate(p.age * (p.type === 'core' ? 1.5 : 0.7)); ctx.scale(pulse, pulse);
      ctx.shadowColor = spec.color; ctx.shadowBlur = 18; ctx.strokeStyle = spec.color; ctx.fillStyle = spec.color + '33'; ctx.lineWidth = 1.5;
      if (p.type === 'core' || p.type === 'prism') {
        ctx.beginPath(); ctx.moveTo(0, -r); ctx.lineTo(r, 0); ctx.lineTo(0, r); ctx.lineTo(-r, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
        ctx.rotate(-p.age * 3); ctx.fillStyle = '#ffffff'; ctx.fillRect(-1.5, -1.5, 3, 3);
      } else {
        ctx.beginPath();
        for (let i = 0; i < 6; i++) { const a = i / 6 * TAU - Math.PI / 2; const px = Math.cos(a) * r, py = Math.sin(a) * r; i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
        ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.rotate(-p.age * 0.7); ctx.fillStyle = spec.color; ctx.font = `bold ${r * 1.2}px monospace`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        const icons = { surge: 'ϟ', shield: 'S', magnet: 'M', lock: '×', chrono: 'T', data: '$', nova: 'N' }; ctx.fillText(icons[p.type] || '+', 0, 1);
      }
      if (p.life < 4) { ctx.globalAlpha = Math.sin(p.age * 12) > 0 ? 1 : 0.2; }
      ctx.restore();
    }
    drawEnemy(ctx, e, sx, sy) {
      const spec = D.ENEMIES[e.type], x = e.x * sx, y = e.y * sy, r = Math.min(sx, sy) * 0.32;
      ctx.save(); ctx.translate(x, y); ctx.rotate(e.dir + Math.PI / 4); ctx.shadowColor = spec.color; ctx.shadowBlur = e.hit > 0 ? 25 : 12;
      ctx.strokeStyle = e.hit > 0 ? '#ffffff' : spec.color; ctx.fillStyle = '#140b19'; ctx.lineWidth = 1.5;
      if (e.type === 'sentinel') {
        ctx.rotate(e.age); ctx.beginPath();
        for (let i = 0; i < 6; i++) { const a = i / 6 * TAU; i ? ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r) : ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r); }
        ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.rotate(-e.age * 2); ctx.strokeRect(-r * 0.45, -r * 0.45, r * 0.9, r * 0.9);
      } else if (e.type === 'charger') {
        ctx.beginPath(); ctx.moveTo(0, -r * 1.4); ctx.lineTo(r, r); ctx.lineTo(0, r * 0.5); ctx.lineTo(-r, r); ctx.closePath(); ctx.fill(); ctx.stroke();
        if (e.state === 'telegraph') { ctx.rotate(-e.dir - Math.PI / 4); ctx.strokeStyle = '#ff526d88'; ctx.setLineDash([5, 6]); ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(Math.cos(e.dir) * sx * 15, Math.sin(e.dir) * sy * 15); ctx.stroke(); ctx.setLineDash([]); }
      } else if (e.type === 'miner') {
        ctx.rotate(e.age * 0.5); ctx.strokeRect(-r, -r, r * 2, r * 2); ctx.rotate(Math.PI / 4); ctx.strokeRect(-r * 0.7, -r * 0.7, r * 1.4, r * 1.4);
      } else {
        ctx.beginPath(); ctx.moveTo(0, -r); ctx.lineTo(r, 0); ctx.lineTo(0, r); ctx.lineTo(-r, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(-r * 1.4, 0); ctx.lineTo(r * 1.4, 0); ctx.moveTo(0, -r * 1.4); ctx.lineTo(0, r * 1.4); ctx.stroke();
      }
      ctx.rotate(-e.dir - Math.PI / 4); ctx.fillStyle = spec.color; ctx.shadowBlur = 8; ctx.fillRect(-2, -2, 4, 4);
      if (e.maxHp > 1) { ctx.shadowBlur = 0; ctx.fillStyle = '#2c1730'; ctx.fillRect(-r, r + 6, r * 2, 2); ctx.fillStyle = spec.color; ctx.fillRect(-r, r + 6, r * 2 * e.hp / e.maxHp, 2); }
      ctx.restore();
    }
    drawBullet(ctx, b, sx, sy) {
      const color = b.owner === 'boss' ? '#ff3fa4' : '#ad58ff';
      ctx.save(); ctx.shadowColor = color; ctx.shadowBlur = 13; ctx.fillStyle = '#ffffff'; ctx.strokeStyle = color; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(b.x * sx, b.y * sy, Math.min(sx, sy) * b.radius, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.globalAlpha = 0.45; ctx.beginPath(); ctx.moveTo(b.x * sx, b.y * sy); ctx.lineTo((b.x - b.vx * 0.15) * sx, (b.y - b.vy * 0.15) * sy); ctx.stroke(); ctx.restore();
    }
    drawMine(ctx, m, sx, sy) {
      const x = m.x * sx, y = m.y * sy, r = Math.min(sx, sy) * 0.25;
      ctx.save(); ctx.translate(x, y); ctx.rotate(m.age); ctx.strokeStyle = m.armed ? '#ffc857' : '#73613c'; ctx.shadowColor = '#ffc857'; ctx.shadowBlur = m.armed ? 10 : 0;
      for (let i = 0; i < 4; i++) { ctx.rotate(Math.PI / 2); ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r * 1.6, 0); ctx.stroke(); }
      ctx.fillStyle = m.armed && Math.sin(m.age * 8) > 0 ? '#ffffff' : '#ffc857'; ctx.fillRect(-r / 2, -r / 2, r, r); ctx.restore();
    }
    drawLaser(ctx, l, width, height, sx, sy) {
      const active = l.age >= l.warning, alpha = active ? 0.9 : 0.2 + Math.sin(l.age * 20) * 0.12;
      ctx.save(); ctx.globalAlpha = alpha; ctx.strokeStyle = active ? '#ffffff' : '#ff3fa4'; ctx.shadowColor = '#ff3fa4'; ctx.shadowBlur = active ? 25 : 8; ctx.lineWidth = active ? Math.min(sx, sy) * 0.7 : 1.5;
      if (!active) ctx.setLineDash([8, 8]);
      ctx.beginPath();
      if (l.horizontal) { ctx.moveTo(0, l.fixed * sy); ctx.lineTo(width, l.fixed * sy); }
      else { ctx.moveTo(l.fixed * sx, 0); ctx.lineTo(l.fixed * sx, height); }
      ctx.stroke(); ctx.restore();
    }
    drawBoss(ctx, b, sx, sy) {
      const x = b.x * sx, y = b.y * sy, r = b.radius * Math.min(sx, sy);
      ctx.save(); ctx.translate(x, y); ctx.shadowColor = this.zone.color; ctx.shadowBlur = b.hit > 0 ? 35 : 20;
      for (let i = 5; i >= 0; i--) {
        const angle = b.age * 0.35 - i * 0.13, bx = Math.cos(angle) * i * r * 0.45, by = Math.sin(angle) * i * r * 0.45;
        ctx.save(); ctx.translate(bx, by); ctx.rotate(b.angle + Math.PI / 4); ctx.globalAlpha = 0.35 + (5 - i) * 0.1;
        ctx.fillStyle = '#130d20'; ctx.strokeStyle = b.hit > 0 ? '#ffffff' : (i % 2 ? this.zone.accent : this.zone.color); ctx.lineWidth = 2;
        const sr = r * (0.75 - i * 0.055); ctx.fillRect(-sr / 2, -sr / 2, sr, sr); ctx.strokeRect(-sr / 2, -sr / 2, sr, sr); ctx.restore();
      }
      ctx.rotate(b.age * 0.3); ctx.strokeStyle = this.zone.color; ctx.lineWidth = 1; ctx.setLineDash([5, 8]); ctx.beginPath(); ctx.arc(0, 0, r * 1.05, 0, TAU); ctx.stroke(); ctx.setLineDash([]);
      ctx.rotate(-b.age * 0.7); ctx.fillStyle = '#ffffff'; ctx.shadowBlur = 15; ctx.beginPath(); ctx.arc(0, 0, r * 0.16, 0, TAU); ctx.fill();
      if (b.charge > 0) { ctx.strokeStyle = '#ff3fa4'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(0, 0, r * (1.2 + Math.sin(b.age * 18) * 0.15), 0, TAU); ctx.stroke(); }
      ctx.restore();
    }
    drawSnake(ctx, sx, sy, alpha) {
      const color = this.effects.phase > 0 ? '#ad58ff' : this.effects.dash > 0 ? '#ffffff' : this.zone.color;
      const points = this.snake.map((p, i) => {
        const prev = this.previousSnake[i] || p;
        let px = prev.x, py = prev.y;
        if (Math.abs(px - p.x) > 1 || Math.abs(py - p.y) > 1) { px = p.x; py = p.y; }
        return { x: (px + (p.x - px) * alpha + 0.5) * sx, y: (py + (p.y - py) * alpha + 0.5) * sy };
      });
      ctx.save();
      if (points.length > 1) {
        ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.shadowColor = color; ctx.shadowBlur = this.effects.dash > 0 ? 24 : 14;
        ctx.strokeStyle = color + '45'; ctx.lineWidth = Math.min(sx, sy) * 0.65; ctx.beginPath();
        for (let i = 0; i < points.length; i++) {
          const p = points[i], half = Math.min(sx, sy) * 0.12;
          ctx.moveTo(p.x - half, p.y); ctx.lineTo(p.x + half, p.y);
          ctx.moveTo(p.x, p.y - half); ctx.lineTo(p.x, p.y + half);
        }
        ctx.stroke();
      }
      for (let i = points.length - 1; i >= 0; i--) {
        const p = points[i], head = i === 0, t = i / Math.max(1, points.length - 1), r = Math.min(sx, sy) * (head ? 0.38 : 0.29 * (1 - t * 0.25));
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(Math.PI / 4); ctx.globalAlpha = this.effects.phase > 0 ? 0.55 + Math.sin(this.elapsed * 18) * 0.2 : 1;
        ctx.shadowColor = color; ctx.shadowBlur = head ? 20 : 9; ctx.fillStyle = head ? color + '55' : '#0b1720'; ctx.strokeStyle = i % 4 === 3 ? this.zone.accent : color; ctx.lineWidth = head ? 2 : 1.3;
        ctx.fillRect(-r, -r, r * 2, r * 2); ctx.strokeRect(-r, -r, r * 2, r * 2);
        if (!head && i % 3 === 0) { ctx.fillStyle = color; ctx.globalAlpha *= 0.65; ctx.fillRect(-r * 0.3, -r * 0.3, r * 0.6, r * 0.6); }
        ctx.restore();
      }
      if (points[0]) {
        const p = points[0]; ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(Math.atan2(this.direction.y, this.direction.x)); ctx.fillStyle = '#ffffff'; ctx.shadowColor = '#ffffff'; ctx.shadowBlur = 8;
        const off = Math.min(sx, sy) * 0.13; ctx.fillRect(off * 0.3, -off * 1.5, off * 0.7, off * 0.7); ctx.fillRect(off * 0.3, off * 0.8, off * 0.7, off * 0.7); ctx.restore();
      }
      if (this.shields > 0 && points[0]) {
        ctx.strokeStyle = '#72a7ff'; ctx.shadowColor = '#72a7ff'; ctx.shadowBlur = 12; ctx.globalAlpha = 0.5 + Math.sin(this.elapsed * 4) * 0.15; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(points[0].x, points[0].y, Math.min(sx, sy) * (0.65 + this.shields * 0.08), 0, TAU); ctx.stroke();
      }
      ctx.restore();
    }

  }
  NeonSnakeGame.nextId = 0;
  root.NeonSnakeGame = NeonSnakeGame;
  if (typeof module !== 'undefined' && module.exports) module.exports = NeonSnakeGame;
})(typeof globalThis !== 'undefined' ? globalThis : this);
