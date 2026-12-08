// 代码修复场景的策略骨架。真实使用时由大模型（教练）根据复盘摘要改写此文件的 decide。
// 这里 decide 返回的是"补丁后的完整源码字符串"，由 task.step 写入目标文件并跑测试。
// 示例占位：原样返回（实际必须由教练生成修复代码）。

export function decide(state) {
  // 教练应在此处：读 state.source 和 state.lastOutput（报错），生成修复后的完整源码。
  return state.source;
}
