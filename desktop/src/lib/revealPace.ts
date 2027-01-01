// 正文流式揭示策略（Codex `frameTextDeltaQueue` 式节奏）：
//   - 显示流速贴人读速率：基础 200 字/秒（Codex/Onyx 业界对齐值 120~200cps），
//     积压越多小幅加速（每字积压 +0.5cps）把稳态落后量钉在 (R−200)/0.5 字——
//     突发大 chunk 被摊成连续水流，绝不「一大段瞬现」，也不会越积越多；
//   - 流式中单帧上限 15 字（≈900cps）；收流结束的排水追赶加强（每字积压 +2cps）上限 60 字/帧，
//     大积压尾段 ~1.5s 柔和流完——替代旧「8 帧硬排空」的「结尾砸一大段」（Codex 同款：
//     模型说完后文字继续匀速流一小段是特性，不是卡顿）；
//   - 切后台 / 系统减少动态效果时由调用方直接整段吐出（无障碍优先），不拖 TTS/收尾队列。

/** 基础可见流速：200 字/秒 ≈ 3.3 字/帧（60fps）。想更慢改这里。 */
export const REVEAL_BASE_CPS = 200
/** 每 1 字积压额外提速 0.5 cps：模型出字越快落后越多，追赶速率随之升高，稳态落后量 = (R−200)/0.5 字 */
export const REVEAL_CATCHUP_RATIO = 0.5
/** 流式阶段单帧揭示上限（≈900 字/秒）：突发 chunk 的最小摊开时长由此决定 */
export const REVEAL_MAX_STEP_CHARS = 15
/** 收流排水阶段单帧上限（≈3600 字/秒）：大积压尾段 ~1.5s 排空，远柔于旧「8 帧硬排空」 */
export const REVEAL_DRAIN_MAX_STEP_CHARS = 60

/** 流式揭示：Codex 式贴人读速率 + 按积压自适应加速。返回本帧应揭示的字数。 */
export function revealFrameChars(backlog: number): number {
  if (backlog <= 0) return 0
  if (backlog <= 2) return 1
  const n = Math.ceil((REVEAL_BASE_CPS + backlog * REVEAL_CATCHUP_RATIO) / 60)
  return Math.min(backlog, Math.min(REVEAL_MAX_STEP_CHARS, Math.max(2, n)))
}

/** 收流后排水：追赶系数加强到 2（流式 0.5），5000 字积压 ~1.5s 柔和流完不瞬砸（调用方有 fuse 兜底整段吐出）。 */
export function revealDrainFrameChars(backlog: number): number {
  if (backlog <= 0) return 0
  const n = Math.ceil((REVEAL_BASE_CPS + backlog * 2) / 60)
  return Math.min(backlog, Math.min(REVEAL_DRAIN_MAX_STEP_CHARS, Math.max(4, n)))
}
