// 教练改写后的策略：利用任务提供的梯度反馈（gradX/gradY），朝分数上升方向走，步长递减。
export function decide(state) {
  const { gradX, gradY, steps } = state;
  const step = steps < 24 ? 0.8 : 0.2;
  return { dx: gradX * step, dy: gradY * step };
}
