---
name: 自进化引擎
description: |-
  让 AI 从失败中持续学习变强，直到把游戏打通。当用户想让 AI 自动玩游戏通关、反复调试代码直到测试通过、优化提示词、搜索最优参数，或做任何"重复尝试→看反馈→改进→验证"的迭代任务时使用。核心是把大模型从实时循环中移出：本地程序执行策略，大模型只在复盘时改写策略，再用 A/B 对测择优晋升。典型说法："让 AI 自己玩我的游戏并通关""AI 总是过不了关怎么让它自己学""帮我优化这个提示词/参数"。
allowed-tools: [ws_run_command, ws_read_file, ws_write_file, ws_edit_file, ws_list_dir, ws_glob, ws_grep]
version: 1.4.0
---

# 自进化引擎（Evolver）

## 首选：自主训练模式（用户说"自动通关/自己练/一直跑"时用）

**用户要的是 AI 帮他通关，不是看 AI 读源码。** 最高优先级做法：启动本地常驻进程，让它自己无限跑局、自动进化策略，AI 不逐轮介入。

训练系统已内置在工作区 `evolver/` 目录（game.js / task.js / train.mjs / policy.gene.js 都齐了，不依赖外部路径）。

**第一步：用 ws_run_command 的 background 模式启动**（这样训练归 aivoice 后台任务管理，用户能在界面看到、随时停）：

```
ws_run_command {
  "kind": "cmd",
  "command": "D:\\work\\aivoice\\ios\\tools\\node\\node.exe evolver\\train.mjs --rounds 0 --pop 16 --seeds 4 --maxsteps 12000 --out evolver\\best.json",
  "background": true
}
```

启动后会给一个任务 ID。**把 ID 记下来，告诉用户"训练已在后台跑"**，不要再自己去读源码改 autoplay.js。

- 进程内部：遗传算法（种群16×4局×8000帧）→ 按分数/关卡排序 → 精英保留+变异 → 下一代 → 无限循环
- 每轮打印分数/关卡/是否新最优；最优基因存 `evolver/best.json`，进度存 `evolver/best.state.json`
- **用户问进度**：用 `ws_task_output`（id=启动时的任务ID）看实时日志，或直接读 `evolver/best.state.json`（round / bestEval.bestLevel / avgScore）
- **验收是否真通关**：跑 `D:\work\aivoice\ios\tools\node\node.exe evolver\verify.mjs evolver\best.state.json 1000,1001,1002,1003 12000`。它用当前最优基因在固定种子上复跑，`通关 N/4` 且某局 `success=true` 才算真通关；不要只看分数。
- **训练有提升后同步到网页**：跑 `node evolver\sync-autoplay.mjs`，再刷新预览。网页脚本 `autoplay.browser.js` 里的基因是快照，不同步的话网页用的还是旧策略。
- **用户说「我要看着你玩 / 在右视图里操作」**：先读一次 `evolver/best.state.json`，`round>0` 说明训练已在跑，**绝对不要重复启动训练**；直接 `ws_preview` 打开 `index.html`（游戏页），告诉他点左下角「AI 托管」；想全自动可打开 `play.html`。只有 `best.state.json` 不存在或 `round=0` 才启动 `train.mjs`。训练面板 `evolver/训练面板.html` 只用于看训练进度。不要读 train.mjs 源码；严禁 `ws_browser` / eval 读游戏状态。**`训练面板.html` 已随工作区提供，绝对不要自己创建或改写它；如果打不开就如实告诉用户，不要用 ws_write_file 重建、也不要写脚本校验 HTML。**
- **用户要停**：用 ws_task_output 找到任务，或让用户点界面上的后台任务停止
- 卡在某关不再提升时：跑 `node evolver/report.mjs` 生成结构改进报告，**只改一次** `evolver/policy.gene.js` 的结构再重启训练
- 只有用户明确要"手动逐步迭代/教学"时，才用下面的 phase1/phase2 手动循环

**严禁**：读 game.js / ui.js 源码、改 autoplay.js、往浏览器注入脚本。那些是低效老路，会导致死循环。

## 核心原则（必须理解）

**绝不用大模型逐帧读源码手操游戏。** 那样只会死循环（同一文件读十几遍、写 peek 脚本分段读、几十轮不推进）。正确做法：

- **大模型 = 教练**：本地程序批量跑完后，读一次复盘摘要，改写一次策略。一轮一次调用。
- **本地程序 = 驾驶员**：用 `ws_run_command` 跑 Node，游戏引擎在 Node 里确定性执行，策略是纯函数逐帧决策。零延迟、零模型调用。
- **A/B 对测 = 裁判**：候选策略在同一批种子上分数/胜率更高才转正。

## 环境

本机 Node：`D:\work\aivoice\ios\tools\node\node.exe`。引擎脚本：`D:\work\aivoice\.aivoice\skills\evolver\scripts\iterate.mjs`。所有路径用绝对路径。

## 游戏通关标准流程（拿来即用）

用户的游戏是标准贪吃蛇引擎 `game.js`（CommonJS，导出 `NeonSnakeGame`），已做好适配器。**引用本 skill 后直接按以下步骤执行，不要读源码。**

### 第 0 步：确认适配器存在

工作目录 `C:\Users\GT029604\Desktop\AI_Coding\网页游戏\evolver\` 下应有 `task.js`、`policy.v*.js`、`README.md`。若不存在，按 `README.md` 重建；存在则直接进循环。

### 第 1 步：批量跑局 + 复盘（phase1）

```
D:\work\aivoice\ios\tools\node\node.exe D:\work\aivoice\.aivoice\skills\evolver\scripts\iterate.mjs phase1 --task C:\Users\GT029604\Desktop\AI_Coding\网页游戏\evolver\task.js --policy C:\Users\GT029604\Desktop\AI_Coding\网页游戏\evolver\policy.v3.js --runs 8 --seed 1000 --maxsteps 12000 --out C:\Users\GT029604\Desktop\AI_Coding\网页游戏\evolver\exp.jsonl --digest C:\Users\GT029604\Desktop\AI_Coding\网页游戏\evolver\digest.json
```

**必须带 `--maxsteps 12000`**（一局约 4000-6000 帧，默认 2000 会误判为 0 分）。

输出里的「教练摘要」给出本轮成功率和首要死因。读 `digest.json` 的 `representativeFailures` 看死前状况。

### 第 2 步：你（教练）改写策略

复制当前策略为 `policy.vN.js`（N 递增），针对首要死因改写 `decide(state)`。已验证的关键教训（v1→v3，均分 490→10086）：

1. **避敌别过度**：只把敌人/墙/蛇身当致命障碍，不要扩一圈缓冲，否则 timeout。
2. **BOSS 战是通关关键**：
   - `pulse`（能量≥25、BOSS 6 格内）是主力，能清子弹+伤 BOSS，务必常放
   - `phase`（能量≥20、贴身时）开无敌帧，免伤且能磨血
   - `dash`（能量≥15、BOSS 2.5 格内）贴身磨血
   - 与 BOSS 保持约 2 格距离：太远靠近、太近绕开
3. **非 BOSS 阶段**：朝最近 core/prism 走，避开致命格。
4. **升级优先**：shield / battery / revive / pulseDamage。

策略接口：`decide(state) -> { dx, dy, skill? }`。state 含 head/snake/pickups/walls/enemies/boss/energy/cooldowns/cols/rows。可用 skill：`pulse`/`phase`/`dash`/`slow`。

### 第 3 步：A/B 对测 + 晋升

```
D:\work\aivoice\ios\tools\node\node.exe D:\work\aivoice\.aivoice\skills\evolver\scripts\iterate.mjs phase2 --task <task.js> --current <旧策略.js> --candidate <新策略.js> --runs 10 --seed 1000 --maxsteps 12000
```

候选分数/胜率更高 → 用它继续下一轮；更低 → 换思路重写候选。**绝不晋升退化策略。**

### 第 4 步：重复 1-3，直到 victory

通关判定：odyssey 打完 5 个赛区（`level >= 5` 且击败 BOSS），result 里 `success=true`。当前 v3 已到 level 2-3，继续迭代可冲通关。**每轮都要如实向用户汇报**：本轮分数、到达关卡、首要死因、改了什么策略。

## 关键约束

- 实时游戏循环里**绝不调用大模型**；只在复盘点介入。
- 种子固定 + `--maxsteps 12000`，A/B 才公平、才不误判。
- 只读复盘摘要，不要读整份 exp.jsonl，更不要读 game.js 源码。
- 每轮教训写进 `lessons.json`，跨轮积累。
- 游戏引擎偶发 bug（updateBullets 数组 undefined）适配器已兜底，不要改游戏源码。

## 当前基线（别退步）

| 策略 | 均分 | 到达 |
|---|---|---|
| v0 贪心 | 350 | level 1 死 |
| v1 避敌 | 490 | 避敌过度 timeout |
| v2 平衡 | 2136 | level 1 |
| v3 BOSS 战 | **10086** | level 2-3 |

## 遇到新游戏怎么办（泛化）

**引擎是通用的，不用重写。** `train.mjs` 已从写死文件名改为动态加载，支持任意游戏：

```
ws_run_command {
  "kind": "cmd",
  "command": "D:\\work\\aivoice\\ios\\tools\\node\\node.exe evolver\\train.mjs --task <新游戏>/task.js --policy <新游戏>/policy.gene.js --out <新游戏>/best.json --rounds 0 --pop 16 --seeds 4 --maxsteps 12000",
  "background": true
}
```

换游戏只写两个文件（详见 `references/new-game.md`）：

- **`task.js` 适配器**：把新游戏接进统一接口 `createTask(seed) -> { observe, step, result }`
  - 加载新游戏引擎（CommonJS/ESM 直接 require；浏览器游戏用 `window.__GAME_ADAPTER__` + Playwright）
  - observe 返回主角位置/分数/目标/障碍/技能/地图尺寸
  - step 把动作翻译成游戏操作并推进一帧
  - result 返回胜负/死因/分数/关卡
- **`policy.gene.js` 策略**：导出 `decide` / `setGenes` / `GENE_DEFAULTS` / `GENE_BOUNDS`
  - 所有决策阈值写成基因（从 G 读），不写死数字
  - 按新游戏目标写决策逻辑（通用骨架：避致命→朝目标→危险放技能→高级阶段特殊处理）

接入步骤：探测引擎类型 → 生成 task.js → 生成 policy.gene.js → 跑 1 轮小样本验证 → 放开无限训练 → 卡关时读 report 改一次结构。

**代码调试 / 提示词优化 / 参数调优**见 `assets/examples/` 和 `references/adapter-spec.md`，接口相同——万物皆任务，适配器不同，引擎不变。
