// apply_patch（Codex 式补丁协议）离线测试：解析/多级容错/缩进补偿、跨文件原子回滚、CRLF 保留、
// 安全护栏（.git/越界/.bak）、办公 write_scopes 隔离、权限确认卡（批准/拒绝/预演失败不弹卡/会话放行）。
// 全部读写均在系统临时目录进行，不触碰仓库 ios/ 真实用户数据，不连外网。
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'
import { runTool, fullToolSpec, selectToolSpec, confirmRouteHandler, planApplyPatch } from './src/tools.ts'
import { parsePatch, applyChunksToText, patchTargetPaths } from './src/lib/tools/applyPatch.ts'
import { handleApplyPatchTool } from './src/lib/agent/chatToolHandlers.ts'
import { configure as configurePermissions, allows } from './src/lib/agent/permissions.ts'
import { officeToolGate } from './src/lib/office/policy.ts'
import { isWriteTool } from './src/lib/agent/longtask.ts'
import { runOfficeWriteWithLock, activeOfficeFileLocks } from './src/lib/office/fileLocks.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label} -- ${String(detail).slice(0, 500)}`) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-apply-patch-'))
const wsDir = join(root, 'ws')
mkdirSync(wsDir, { recursive: true })
const store = new SessionStore(join(root, 'db'))
store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('ws1', wsDir, 't', 'full')
const wsrow = { id: 'ws1', path: wsDir, name: 't', perm: 'full' }
const ctx = () => ({ store, body: { ws_id: 'ws1', conv_id: 'c_patch_test' }, readState: {} })
const cfgStoreAt = (file) => {
  mkdirSync(join(root, file), { recursive: true })
  return { dataDir: join(root, file), configPath: join(join(root, file), 'config.json') }
}
const writeCfg = (cs, obj) => writeFileSync(cs.configPath, JSON.stringify(obj), 'utf8')

// —— 1. 纯解析与格式宽容 ——
const p1 = parsePatch([
  '我来说明一下修改：',
  '```diff',
  '*** Begin Patch',
  '*** Update File: ./src/a.ts',
  '*** Move to: src/b.ts',
  '@@',
  ' const keep = 1',
  '-const oldVal = 2',
  '+const newVal = 3',
  '*** Add File: src/new.ts',
  '+export const x = 1',
  '+',
  '+export const y = 2',
  '*** Delete File: src/unused.ts',
  '*** End Patch',
  '```',
].join('\n'))
check('带说明与 ```diff 围栏的补丁解析成功，Add/Update(Move)/Delete 各就各位', p1.ok && p1.ops.length === 3 && p1.ops[0].kind === 'update' && p1.ops[0].moveTo === 'src/b.ts' && p1.ops[1].lines.length === 3, JSON.stringify(p1))
check('patchTargetPaths 提取含 Move to 全部路径', p1.ok && patchTargetPaths(['*** Begin Patch', '*** Update File: ./src/a.ts', '*** Move to: src/b.ts', '+x', '*** End Patch'].join('\n')).join(',') === 'src/a.ts,src/b.ts')

const pNoAt = parsePatch(['*** Begin Patch', '*** Update File: a.ts', '-a', '+b', '*** End Patch'].join('\n'))
check('省略首个 @@ 的 Update 段仍能解析出有效 hunk', pNoAt.ok && pNoAt.ops[0].chunks.length === 1)

// —— 2. 多级容错与缩进补偿 ——
const indBase = [
  'export function run() {',
  '  if (true) {',
  '    const a = 1;',
  '    return a;',
  '  }',
  '}',
  '',
].join('\n')
// 模型少写了 2 格缩进：写 "  const a = 2;" 而原文件是 "    const a = 1;"
const indRes = applyChunksToText(indBase, [{
  lines: [
    { tag: ' ', text: '  if (true) {' },
    { tag: '-', text: '  const a = 1;' },
    { tag: '+', text: '  const a = 42;' },
    { tag: ' ', text: '    return a;' },
  ],
}], 'x.ts')
check('缩进少写时用 trim 容错命中且新增行自动补齐原文件缩进（4 空格）', indRes.ok && indRes.content.includes('\n    const a = 42;\n'), indRes.content)

const tailBase = 'line1\n\nline3' // 无末尾换行，中间有真实空行
const tailRes = applyChunksToText(tailBase, [{ lines: [
  { tag: ' ', text: 'line1' }, { tag: ' ', text: '' }, { tag: '-', text: 'line3' }, { tag: '+', text: 'line3-new' },
] }], 't.txt')
check('中间真实空行上下文保留、末尾无换行不多加换行', tailRes.ok && tailRes.content === 'line1\n\nline3-new', JSON.stringify(tailRes))

// —— 3. planApplyPatch 预演不写盘 + 跨文件原子回滚 ——
writeFileSync(join(wsDir, 'a.js'), 'const alpha = 1;\nconsole.log(alpha);\n')
writeFileSync(join(wsDir, 'b.js'), 'const beta = 1;\n')
const mixedPatch = [
  '*** Begin Patch',
  '*** Update File: a.js',
  '@@',
  '-const alpha = 1;',
  '+const alpha = 99;',
  '*** Update File: b.js',
  '@@',
  '-const beta = 999999;',
  '+const beta = 2;',
  '*** End Patch',
].join('\n')
const dryPlan = planApplyPatch(wsrow, mixedPatch)
check('第 2 个文件上下文不匹配时整份预演失败并附最接近真实原文行号', !dryPlan.ok && dryPlan.quiet === true && /\d+\t/.test(dryPlan.for_model) && dryPlan.for_model.includes('beta'), dryPlan.for_model)
check('预演失败后内存 plan 结果干净（ok=false）', !dryPlan.ok)

const goodPatch = [
  '*** Begin Patch',
  '*** Update File: a.js',
  '@@',
  ' const alpha = 1;',
  '-console.log(alpha);',
  '+console.log(alpha + 1);',
  '*** End Patch',
].join('\n')
const dryOk = planApplyPatch(wsrow, goodPatch)
check('可命中的预演返回计划且不触碰磁盘原文件', dryOk.ok && readFileSync(join(wsDir, 'a.js'), 'utf8') === 'const alpha = 1;\nconsole.log(alpha);\n', JSON.stringify(dryOk.summary))

const rMixed = await runTool('apply_patch', { patch: mixedPatch }, ctx())
check('runTool 跨文件原子回滚：后一文件失败时前一文件也不落盘', rMixed.ok === false && rMixed.quiet === true && readFileSync(join(wsDir, 'a.js'), 'utf8') === 'const alpha = 1;\nconsole.log(alpha);\n', JSON.stringify(rMixed))

// —— 4. 多文件全成功落盘 + uiExtraTools + CRLF 保留 ——
const crlfFile = join(wsDir, 'win.js')
writeFileSync(crlfFile, 'const a = 1;\r\nconst b = 2;\r\n')
const multiPatch = [
  '*** Begin Patch',
  '*** Update File: a.js',
  '@@',
  '-const alpha = 1;',
  '+const alpha = 7;',
  '*** Add File: sub/new.ts',
  '+export const n = 1;',
  '*** End Patch',
].join('\n')
const rMulti = await runTool('apply_patch', { patch: multiPatch }, ctx())
check('多文件补丁一次原子落盘（修改已有 + 新建子目录文件），返回 touchedPaths 与 uiExtraTools',
  rMulti.ok === true && readFileSync(join(wsDir, 'a.js'), 'utf8').includes('alpha = 7') && readFileSync(join(wsDir, 'sub/new.ts'), 'utf8').includes('export const n = 1')
  && Array.isArray(rMulti.uiExtraTools) && rMulti.uiExtraTools.length === 1 && rMulti.uiExtraTools[0].label === '工作区 › 写入 sub/new.ts'
  && Array.isArray(rMulti.touchedPaths) && rMulti.touchedPaths.includes('sub/new.ts'), JSON.stringify(rMulti))

const rCrlf = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Update File: win.js', '@@', ' const a = 1;', '-const b = 2;', '+const b = 20;', '*** End Patch'].join('\n'),
}, ctx())
const winOut = readFileSync(crlfFile, 'utf8')
check('CRLF 文件经补丁修改后保持 CRLF 换行风格', rCrlf.ok === true && winOut === 'const a = 1;\r\nconst b = 20;\r\n', JSON.stringify(winOut))

// Move to 重命名
writeFileSync(join(wsDir, 'oldName.js'), 'export const v = 1;\n')
const rMove = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Update File: oldName.js', '*** Move to: newName.js', '@@', '-export const v = 1;', '+export const v = 2;', '*** End Patch'].join('\n'),
}, ctx())
check('Move to 重命名：新文件写入新内容且旧文件被移除', rMove.ok === true && !existsSync(join(wsDir, 'oldName.js')) && readFileSync(join(wsDir, 'newName.js'), 'utf8').includes('v = 2'), JSON.stringify(rMove))

// —— 5. 安全护栏（.git / 越界 / .bak / Add 冲突 / 目录拒绝） ——
mkdirSync(join(wsDir, '.git'), { recursive: true })
writeFileSync(join(wsDir, '.git', 'config'), 'original-git-config')
const rGit = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Update File: .git/config', '@@', '-original-git-config', '+hacked', '*** End Patch'].join('\n'),
}, ctx())
check('.git/ 只读目录被硬拦截且内容不变', rGit.ok === false && readFileSync(join(wsDir, '.git/config'), 'utf8') === 'original-git-config', JSON.stringify(rGit))

const rEsc = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Add File: ../escaped-outside.txt', '+bad', '*** End Patch'].join('\n'),
}, ctx())
check('工作区外路径越界被拒绝且外部无文件生成', rEsc.ok === false && !existsSync(join(root, 'escaped-outside.txt')), JSON.stringify(rEsc))

const rBak = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Add File: notes.ts.bak', '+backup', '*** End Patch'].join('\n'),
}, ctx())
check('新建 .bak 备份文件被红线拦截（允许 Delete 清理已有 .bak）', rBak.ok === false && !existsSync(join(wsDir, 'notes.ts.bak')) && /\.bak/.test(rBak.for_model), JSON.stringify(rBak))
writeFileSync(join(wsDir, 'leftover.bak'), 'tmp')
const rDelBak = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Delete File: leftover.bak', '*** End Patch'].join('\n'),
}, ctx())
check('补丁允许删除已存在的 .bak 文件以清理现场', rDelBak.ok === true && !existsSync(join(wsDir, 'leftover.bak')), JSON.stringify(rDelBak))

const rAddExist = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Add File: a.js', '+overwrite', '*** End Patch'].join('\n'),
}, ctx())
check('Add File 目标已存在时拒绝并提示改用 Update，不覆盖原文件', rAddExist.ok === false && readFileSync(join(wsDir, 'a.js'), 'utf8').includes('alpha = 7'), JSON.stringify(rAddExist))

const rDelDir = await runTool('apply_patch', {
  patch: ['*** Begin Patch', '*** Delete File: sub', '*** End Patch'].join('\n'),
}, ctx())
check('Delete File 目标为目录时拒绝删除', rDelDir.ok === false && existsSync(join(wsDir, 'sub')), JSON.stringify(rDelDir))

// —— 6. 工具目录、渐进披露与 plan 模式门禁 ——
const specOne = fullToolSpec('apply_patch')
const defSel = selectToolSpec({ ws_id: 'ws1' })
const codexSel = selectToolSpec({ ws_id: 'ws1', tool_profile: 'codex' })
const planSel = selectToolSpec({ ws_id: 'ws1', tool_profile: 'codex', _plan_active: true })
check('apply_patch schema 已注册；默认进渐进披露目录不进常驻，tool_profile=codex 时进常驻', !!specOne && specOne.function.parameters.required.includes('patch')
  && !defSel.some((t) => t.function.name === 'apply_patch')
  && codexSel.some((t) => t.function.name === 'apply_patch'), '')

const tsSearch = await runTool('ws_tool_search', { query: 'apply_patch' }, ctx())
check('ws_tool_search 能检索并返回 apply_patch 完整参数说明', tsSearch.ok !== false && JSON.stringify(tsSearch).includes('apply_patch'), JSON.stringify(tsSearch).slice(0, 300))
check('plan 模式下即使开启 codex profile 也不下发 apply_patch 完整 schema', !planSel.some((t) => t.function.name === 'apply_patch'))

configurePermissions(() => ({}), ['apply_patch', 'ws_write_file'])
check('权限层 plan 档通过 allows() 硬拦截 apply_patch', allows({ perm_mode: 'plan' }, 'apply_patch').ok === false)
check('isWriteTool("apply_patch") 为 true（接入主循环写后验证追踪）', isWriteTool('apply_patch') === true)
check('办公只读角色拦截 apply_patch', officeToolGate({ office_perm_mode: 'readonly' }, 'apply_patch', { patch: goodPatch }).ok === false)
const scopePatch = ['*** Begin Patch', '*** Update File: other/outside.js', '+x', '*** End Patch'].join('\n')
check('办公 write_scopes 拦截补丁越界写其它目录，同时放行范围内文件',
  officeToolGate({ write_scopes: ['allowed/'] }, 'apply_patch', { patch: scopePatch }).ok === false
  && officeToolGate({ write_scopes: ['a.js'] }, 'apply_patch', { patch: goodPatch }).ok === true)
check('补丁格式有语法瑕疵时仍能通过正则兜底提取路径防越权绕过',
  officeToolGate({ write_scopes: ['allowed/'] }, 'apply_patch', { patch: '*** Begin Patch\n*** Update File: forbidden/x.js\nBROKEN LINE\n' }).ok === false)

// —— 7. 确认卡流程（handleApplyPatchTool） ——
const csDeny = cfgStoreAt('cfg-deny')
writeCfg(csDeny, { perm_mode: 'auto', approval_policy: { write: 'deny' } })
let denyEmitted = 0
const rDeny = await handleApplyPatchTool('apply_patch', { patch: goodPatch }, 'c_deny', { store, cfgStore: csDeny, body: { ws_id: 'ws1', conv_id: 'c_deny' }, readState: {} }, () => { denyEmitted++ })
check('approval_policy.write=deny 直接拒绝且不弹确认卡', rDeny.ok === false && denyEmitted === 0, JSON.stringify(rDeny))

const csAsk = cfgStoreAt('cfg-ask')
writeCfg(csAsk, { perm_mode: 'default' })
const mkCtx = (convId) => ({ store, cfgStore: csAsk, body: { ws_id: 'ws1', conv_id: convId }, readState: {} })

// 坏补丁预演失败 → 不弹确认卡
let badConfirmCount = 0
const rBadBeforeConfirm = await handleApplyPatchTool('apply_patch', { patch: mixedPatch }, 'c_bad', mkCtx('c_bad'), (ev) => { if (ev.confirm) badConfirmCount++ })
check('上下文打不上的补丁在预演阶段直接打回模型，不弹卡打扰用户（emit 0 次 confirm）', rBadBeforeConfirm.ok === false && badConfirmCount === 0)

// 确认卡专用干净文件（每个用例独立内容，不受前面用例影响）
const resetConfirmFiles = () => {
  writeFileSync(join(wsDir, 'confirmA.ts'), 'const a = 1;\nexport default a;\n')
  writeFileSync(join(wsDir, 'confirmB.ts'), 'const b = 1;\n')
}
const confirmPatch = [
  '*** Begin Patch',
  '*** Update File: confirmA.ts',
  '@@',
  '-const a = 1;',
  '+const a = 10;',
  '*** Update File: confirmB.ts',
  '@@',
  '-const b = 1;',
  '+const b = 20;',
  '*** End Patch',
].join('\n')

// 好补丁弹卡 → 用户拒绝 → 磁盘不变
resetConfirmFiles()
let rejectCard = null
const pReject = handleApplyPatchTool('apply_patch', { patch: confirmPatch }, 'c_rej', mkCtx('c_rej'), (ev) => { if (ev.confirm) rejectCard = ev.confirm })
await new Promise((r) => setTimeout(r, 30))
check('需要确认时弹出单张汇总确认卡（多文件带 batch=true 与文件清单）', !!rejectCard && rejectCard.tool === 'apply_patch' && rejectCard.batch === true && Array.isArray(rejectCard.paths) && rejectCard.paths.length === 2, JSON.stringify(rejectCard))
if (!rejectCard) { console.log('FATAL: expected confirm card was not shown'); process.exit(1) }
confirmRouteHandler({ id: rejectCard.id, ok: false })
const rRejected = await pReject
check('用户拒绝确认后整份补丁不执行、磁盘保持原样', rRejected.ok === false && readFileSync(join(wsDir, 'confirmA.ts'), 'utf8') === 'const a = 1;\nexport default a;\n' && readFileSync(join(wsDir, 'confirmB.ts'), 'utf8') === 'const b = 1;\n', JSON.stringify(rRejected))

// 好补丁弹卡 → 用户批准并勾选「本次都允许」→ 落盘成功；下一次同会话不再弹卡
resetConfirmFiles()
let okCard = null
const pOk = handleApplyPatchTool('apply_patch', { patch: confirmPatch }, 'c_sess', mkCtx('c_sess'), (ev) => { if (ev.confirm) okCard = ev.confirm })
await new Promise((r) => setTimeout(r, 30))
if (!okCard) { console.log('FATAL: expected confirm card 2 was not shown'); process.exit(1) }
confirmRouteHandler({ id: okCard.id, ok: true, session: true })
const rApproved = await pOk
check('用户批准补丁后成功落盘（confirmA.ts 改为 10、confirmB.ts 改为 20）',
  rApproved.ok === true && readFileSync(join(wsDir, 'confirmA.ts'), 'utf8').includes('const a = 10;') && readFileSync(join(wsDir, 'confirmB.ts'), 'utf8').includes('const b = 20;'), JSON.stringify(rApproved))

const patchSess2 = ['*** Begin Patch', '*** Update File: confirmA.ts', '@@', '-const a = 10;', '+const a = 11;', '*** End Patch'].join('\n')
let sessExtraCard = 0
const rSess2 = await handleApplyPatchTool('apply_patch', { patch: patchSess2 }, 'c_sess', mkCtx('c_sess'), (ev) => { if (ev.confirm) sessExtraCard++ })
check('「本次都允许」后同会话后续 apply_patch 免确认直接执行', sessExtraCard === 0 && rSess2.ok !== false && readFileSync(join(wsDir, 'confirmA.ts'), 'utf8').includes('const a = 11;'), JSON.stringify({ sessExtraCard, r: rSess2.summary }))

const csAuto = cfgStoreAt('cfg-auto')
writeCfg(csAuto, { perm_mode: 'auto' })
let autoCards = 0
const rAuto = await handleApplyPatchTool('apply_patch', { patch: ['*** Begin Patch', '*** Add File: auto-ok.txt', '+yes', '*** End Patch'].join('\n') }, 'c_auto', { store, cfgStore: csAuto, body: { ws_id: 'ws1', conv_id: 'c_auto' }, readState: {} }, (ev) => { if (ev.confirm) autoCards++ })
check('perm_mode=auto 下补丁免确认直接落盘', autoCards === 0 && rAuto.ok === true && readFileSync(join(wsDir, 'auto-ok.txt'), 'utf8') === 'yes', JSON.stringify(rAuto))

// —— 8. 办公多 worker 文件锁互斥（apply_patch 与 ws_edit_file 共享 FILE_LOCKS） ——
writeFileSync(join(wsDir, 'lockedA.ts'), 'export const v = 1;\n')
writeFileSync(join(wsDir, 'lockedB.ts'), 'export const v = 1;\n')
const lockPatch = [
  '*** Begin Patch',
  '*** Update File: lockedA.ts',
  '@@',
  '-export const v = 1;',
  '+export const v = 99;',
  '*** Update File: lockedB.ts',
  '@@',
  '-export const v = 1;',
  '+export const v = 99;',
  '*** End Patch',
].join('\n')
const officeCtxB = { store, body: { ws_id: 'ws1', conv_id: 'c_lock_b', office_task_id: 'taskB', office_owner_name: 'B' }, readState: {} }
let innerLockRan = false
const rWhileHeld = await runOfficeWriteWithLock(join(wsDir, 'lockedB.ts'), 'lockedB.ts', { body: { office_task_id: 'taskA', office_owner_name: 'A' } }, async () => {
  innerLockRan = true
  return runTool('apply_patch', { patch: lockPatch }, officeCtxB)
})
check('另一任务持锁 lockedB.ts 时，多文件 apply_patch 整批不动并返回 file_locked（连未锁的 lockedA.ts 也没写）',
  innerLockRan && rWhileHeld.file_locked === true && rWhileHeld.ok === false
  && readFileSync(join(wsDir, 'lockedA.ts'), 'utf8') === 'export const v = 1;\n'
  && readFileSync(join(wsDir, 'lockedB.ts'), 'utf8') === 'export const v = 1;\n', JSON.stringify(rWhileHeld))

const rOfficeFree = await runTool('apply_patch', { patch: lockPatch }, officeCtxB)
check('锁释放后办公补丁正常落盘两个文件，且 FILE_LOCKS 全部释放无泄漏',
  rOfficeFree.ok === true && readFileSync(join(wsDir, 'lockedA.ts'), 'utf8').includes('99') && activeOfficeFileLocks().length === 0, JSON.stringify({ ok: rOfficeFree.ok, locks: activeOfficeFileLocks() }))

store.close?.()
console.log(`\nresult: ${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
