// 场景：代码调试修复。反馈=真实跑测试命令的通过率。
// 这是适配器骨架：action 是一段补丁内容（字符串），由策略（大模型）生成。
// 接入你的项目时，改 TEST_CMD 和 applyPatch 的实现即可。
// 注意：需要 Node 子进程执行测试，非纯确定性；适合"大模型当教练改代码"的场景。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TARGET = process.env.EVOLVER_TARGET_FILE || path.resolve('./target.js');
const TEST_CMD = (process.env.EVOLVER_TEST_CMD || 'node ./test.js').split(' ');

export function createTask(seed = 1, opts = {}) {
  let steps = 0, done = false, success = false, failureCause = null;
  let lastOutput = '';
  let baseline = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : '';

  function runTests() {
    try {
      const out = execFileSync(TEST_CMD[0], TEST_CMD.slice(1), { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
      return { ok: true, output: out };
    } catch (e) {
      return { ok: false, output: (e.stdout || '') + (e.stderr || '') };
    }
  }
  function observe() {
    return {
      steps, source: baseline.slice(0, 600),
      lastOutput: lastOutput.slice(-600),
      passed: success,
    };
  }
  function step(action) {
    if (done) return;
    // action 是补丁后的完整源码字符串；拒绝空动作
    if (typeof action !== 'string' || !action.trim()) { done = true; failureCause = 'empty_patch'; return; }
    fs.writeFileSync(TARGET, action, 'utf8');
    baseline = action;
    const r = runTests();
    lastOutput = r.output;
    steps++;
    if (r.ok) { done = true; success = true; }
    else if (steps >= (opts.maxSteps || 8)) { done = true; failureCause = 'tests_still_failing'; }
  }
  function result() {
    return { success, done, failureCause: success ? null : failureCause, score: success ? 100 : 0, steps };
  }
  // 先跑一次基线，把初始报错放进 observe
  const base = runTests();
  lastOutput = base.output;
  if (base.ok) { done = true; success = true; }
  return { observe, step, result };
}
