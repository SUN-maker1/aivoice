// 初始策略：无视反馈，固定交替大步走，在最优解附近来回震荡。
export function decide(state) {
  return state.steps % 2 === 0 ? 'right' : 'up';
}
