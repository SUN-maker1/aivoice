// 提示词优化场景的策略骨架。教练根据复盘摘要（哪些问题没答好）改写 decide，
// 返回改进后的完整提示词字符串。

export function decide(state) {
  // 教练应在此处：读 state.prompt、state.score、代表性失败案例，生成更优提示词。
  return state.prompt;
}
