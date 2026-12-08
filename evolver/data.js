(function (root) {
  'use strict';
  const ZONES = [
    { name: '电流花园', en: 'VOLTAGE GARDEN', color: '#39f6e8', accent: '#5271ff', bg: '#050d16', quota: 10, boss: '矢量守门人', mechanic: '标准矩阵 · 追猎信号已接入', enemies: ['chaser', 'drifter'] },
    { name: '紫罗兰深渊', en: 'VIOLET ABYSS', color: '#ad58ff', accent: '#ff3fa4', bg: '#0d0717', quota: 13, boss: '镜像我', mechanic: '折射力场 · 传送与交叉火力', enemies: ['chaser', 'charger', 'sentinel'] },
    { name: '熔金光谱', en: 'GOLDEN REACTOR', color: '#ffc857', accent: '#ff6b57', bg: '#130d08', quota: 16, boss: '熔核吞噬者', mechanic: '反应堆过载 · 地雷与环形弹幕', enemies: ['drifter', 'miner', 'sentinel', 'chaser'] },
    { name: '绯红断层', en: 'CRIMSON RIFT', color: '#ff3fa4', accent: '#ad58ff', bg: '#140711', quota: 19, boss: '百目巨蟒', mechanic: '空间断层 · 激光与分裂无人机', enemies: ['charger', 'miner', 'chaser', 'sentinel'] },
    { name: '零号奇点', en: 'ZERO SINGULARITY', color: '#72a7ff', accent: '#39f6e8', bg: '#050817', quota: 22, boss: '零号奇点', mechanic: '最终协议 · 全部敌对信号混合', enemies: ['chaser', 'charger', 'miner', 'sentinel', 'drifter'] }
  ];
  const DIFFICULTIES = {
    story: { name: '漫游', interval: 0.165, enemySpeed: 0.72, bulletSpeed: 0.78, spawnRate: 0.72, score: 0.8, shields: 2, energyRegen: 9 },
    arcade: { name: '街机', interval: 0.135, enemySpeed: 1, bulletSpeed: 1, spawnRate: 1, score: 1, shields: 1, energyRegen: 6 },
    nightmare: { name: '梦魇', interval: 0.108, enemySpeed: 1.27, bulletSpeed: 1.25, spawnRate: 1.38, score: 1.5, shields: 0, energyRegen: 4.5 }
  };
  const MODES = {
    odyssey: { name: '霓虹远征', en: 'ODYSSEY', description: '5 个赛区 · 阶段 BOSS · 局内强化' },
    endless: { name: '无尽深潜', en: 'DEEP DIVE', description: '无限赛区 · 每 3 层 BOSS · 难度递增' },
    zen: { name: '量子禅境', en: 'ZEN FLOW', description: '150 秒 · 安全穿墙 · 连击竞分' }
  };
  const PICKUPS = {
    core: { name: '能量核心', color: '#39f6e8', description: '+1 长度、能量与连击，最基本的同步资源。' },
    prism: { name: '棱镜核心', color: '#ad58ff', description: '+2 长度与 3 倍基础分，稀有高价值目标。' },
    surge: { name: '超频电池', color: '#ffc857', description: '恢复 55 能量，短暂提高能量回复。' },
    shield: { name: '防火墙', color: '#72a7ff', description: '获得 1 层护盾，抵挡一次致命碰撞。' },
    magnet: { name: '引力奇点', color: '#5271ff', description: '8 秒内吸引附近核心与道具。' },
    lock: { name: '连击锁', color: '#ff3fa4', description: '8 秒内连击计时不衰减，并立即延续连击。' },
    chrono: { name: '时间碎片', color: '#d5f7ff', description: '禅境 +8 秒；其他模式获得 3 秒时间裂隙。' },
    data: { name: '数据碎片', color: '#ffc857', description: '带出本局的永久货币，用于霓虹车库。' },
    nova: { name: '新星弹头', color: '#ff8ce1', description: '立刻释放一次免费强化脉冲。' }
  };
  const ENEMIES = {
    chaser: { name: '追猎者', color: '#ff3fa4', hp: 1, speed: 2.25, description: '持续预测你的路线；冲刺撞击或用脉冲清除。' },
    drifter: { name: '巡弋体', color: '#ff8a66', hp: 1, speed: 1.8, description: '沿直线高速巡弋，碰壁后反弹。' },
    charger: { name: '穿刺者', color: '#ff526d', hp: 2, speed: 1.25, description: '红光亮起后锁定方向，随后直线冲锋。' },
    miner: { name: '布雷者', color: '#ffc857', hp: 2, speed: 1.15, description: '在矩阵留下感应地雷；脉冲可以拆除。' },
    sentinel: { name: '哨兵', color: '#ad58ff', hp: 3, speed: 0.7, description: '保持距离并发射追踪预判弹。' }
  };
  const SKILLS = {
    dash: { name: '超频冲刺', cost: 25, cooldown: 5, duration: 2.1, key: 'SPACE' },
    phase: { name: '幽灵相位', cost: 35, cooldown: 9, duration: 3, key: 'Q' },
    pulse: { name: '震荡脉冲', cost: 45, cooldown: 8, duration: 0.65, key: 'E' },
    slow: { name: '时间裂隙', cost: 60, cooldown: 16, duration: 5, key: 'R' }
  };
  const UPGRADES = [
    { id: 'pulseRadius', name: '扩频震荡', icon: '◎', rarity: 'TACTICAL', max: 4, description: '脉冲半径 +1.5 格。更大范围清除弹幕和地雷。' },
    { id: 'pulseDamage', name: '谐振弹头', icon: '✦', rarity: 'WEAPON', max: 3, description: '脉冲伤害 +1，对 BOSS 尤其有效。' },
    { id: 'phaseDuration', name: '幽灵协议', icon: '◇', rarity: 'PHASE', max: 4, description: '相位持续时间 +0.8 秒。' },
    { id: 'dashDuration', name: '持久超频', icon: '»', rarity: 'MOBILITY', max: 4, description: '冲刺持续时间 +0.45 秒。' },
    { id: 'efficiency', name: '高效回路', icon: '⌁', rarity: 'ENERGY', max: 4, description: '所有技能能量消耗降低 10%。' },
    { id: 'regen', name: '回流电容', icon: '∿', rarity: 'ENERGY', max: 4, description: '每秒能量回复 +2。' },
    { id: 'battery', name: '外接电池', icon: '▥', rarity: 'ENERGY', max: 3, description: '能量上限 +20，并立刻充满新增容量。' },
    { id: 'comboWindow', name: '余热保持', icon: '×', rarity: 'SCORING', max: 4, description: '连击保留时间 +1.5 秒。' },
    { id: 'magnet', name: '核心引力', icon: '⊙', rarity: 'UTILITY', max: 4, description: '被动拾取吸引范围 +1.5 格。' },
    { id: 'shield', name: '镜像防火墙', icon: '⬡', rarity: 'DEFENSE', max: 3, description: '获得 1 层护盾，护盾上限 +1。' },
    { id: 'score', name: '黄金编译', icon: '◆', rarity: 'SCORING', max: 5, description: '所有得分 +20%。' },
    { id: 'growth', name: '增殖算法', icon: '∞', rarity: 'MUTATION', max: 2, description: '每个核心额外 +1 长度，但移动略微加快。' },
    { id: 'trail', name: '等离子光轨', icon: '≈', rarity: 'WEAPON', max: 3, description: '光轨灼伤敌人；BOSS 触碰光轨受到更多伤害。' },
    { id: 'chrono', name: '深时裂隙', icon: '◴', rarity: 'TIME', max: 3, description: '时间裂隙持续 +1.5 秒，冷却 -1 秒。' },
    { id: 'revive', name: '备份意识', icon: '✚', rarity: 'LEGENDARY', max: 1, description: '受到致命伤时重构：清空周围威胁并保留一半长度。' }
  ];
  const GARAGE = [
    { id: 'battery', name: '初始电池', icon: '▥', max: 5, baseCost: 35, description: '每级初始与最大能量 +8。' },
    { id: 'capacitor', name: '永久电容', icon: '∿', max: 5, baseCost: 45, description: '每级基础能量回复 +0.7/秒。' },
    { id: 'armor', name: '预装防火墙', icon: '⬡', max: 3, baseCost: 90, description: '每级开局自带 1 层护盾。' },
    { id: 'fortune', name: '数据解码器', icon: '◆', max: 5, baseCost: 55, description: '每级永久数据碎片收益 +10%。' },
    { id: 'magnet', name: '引力线圈', icon: '⊙', max: 4, baseCost: 50, description: '每级开局吸引范围 +0.6 格。' }
  ];
  const DATA = { COLS: 40, ROWS: 25, ZONES, DIFFICULTIES, MODES, PICKUPS, ENEMIES, SKILLS, UPGRADES, GARAGE };
  root.KIMITAN_DATA = DATA;
  if (typeof module !== 'undefined' && module.exports) module.exports = DATA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
