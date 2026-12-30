import type { Hono } from 'hono'
import { stream } from 'hono/streaming'
import type { ConfigStore } from '../config.js'
import { loadConfig } from '../config.js'
import type { SessionStore } from '../store.js'
import { listAllTools } from '../tools.js'
import { OfficeRuntime } from '../lib/office/runtime.js'
import { OFFICE_CAPABILITIES } from '../lib/office/policy.js'
import { activeOfficeFileLocks } from '../lib/office/fileLocks.js'

type Cfg = Record<string, any>

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
}

export function registerOfficeRoutes(app: Hono, stores: { cfg: ConfigStore; sessions: SessionStore }): OfficeRuntime {
  const runtime = new OfficeRuntime(stores)
  const json = async (c: any): Promise<Cfg> => { try { return await c.req.json() } catch { return {} } }
  const fail = (e: any) => ({ ok: false as const, error: String(e?.message || e || '操作失败') })

  app.get('/api/office/state', (c) => c.json({ ...runtime.getState(), fileLocks: activeOfficeFileLocks() }, 200, { 'Cache-Control': 'no-store' }))
  app.get('/api/office/file-locks', (c) => c.json({ ok: true, locks: activeOfficeFileLocks() }, 200, { 'Cache-Control': 'no-store' }))

  app.get('/api/office/meta', (c) => {
    const cfg = loadConfig(stores.cfg)
    let workspaces: Cfg[] = []
    try {
      workspaces = stores.sessions.open().prepare('SELECT id, name, path, perm FROM workspaces ORDER BY ts DESC').all() as Cfg[]
    } catch { /* ignore */ }
    const models = new Map<string, { model: string; providerId: string; providerName: string; label: string }>()
    for (const p of cfg.providers || []) {
      for (const m of p.models || []) {
        if (!m || models.has(String(m))) continue
        models.set(String(m), { model: String(m), providerId: String(p.id || ''), providerName: String(p.name || p.id || ''), label: `${m}` })
      }
    }
    return c.json({
      ok: true,
      capabilities: OFFICE_CAPABILITIES,
      templates: runtime.listToolsMeta().templates,
      tools: listAllTools(),
      providers: (cfg.providers || []).map((p: Cfg) => ({ id: p.id, name: p.name || p.id, models: p.models || [] })),
      models: [...models.values()],
      defaultModel: cfg.model || '',
      workspaces,
    }, 200, { 'Cache-Control': 'no-store' })
  })

  app.get('/api/office/events', (c) => {
    return stream(c, async (s) => {
      for (const [k, v] of Object.entries(SSE_HEADERS)) c.header(k, v)
      let closed = false
      let wake: (() => void) | null = null
      const queue: string[] = []
      const push = (obj: Cfg) => {
        queue.push(`data: ${JSON.stringify(obj)}\n\n`)
        if (wake) { const fn = wake; wake = null; fn() }
      }
      const unsub = runtime.subscribe(push)
      try {
        await s.write(`data: ${JSON.stringify({ type: 'snapshot', state: runtime.getState() })}\n\n`)
        while (!closed) {
          while (queue.length) await s.write(queue.shift()!)
          if (closed) break
          await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout>
            const done = () => { clearTimeout(timer); resolve() }
            timer = setTimeout(done, 15_000)
            timer.unref?.()
            wake = done
          })
          if (!queue.length && !closed) await s.write(': ping\n\n')
        }
      } catch { /* 客户端断开 */ } finally {
        closed = true
        unsub()
      }
    })
  })

  app.get('/api/office/tasks/:id', (c) => {
    const t = runtime.getTask(c.req.param('id'))
    if (!t) return c.json({ ok: false, error: '任务不存在' }, 404)
    return c.json({ ok: true, task: t })
  })

  app.get('/api/office/characters/:id/messages', (c) => {
    return c.json({ ok: true, messages: runtime.getCharacterMessages(c.req.param('id')) })
  })

  app.post('/api/office/characters', async (c) => {
    try { return c.json({ ok: true, character: runtime.createCharacter(await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/characters/template', async (c) => {
    try { return c.json({ ok: true, character: runtime.createFromTemplate(String((await json(c)).key || '')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.put('/api/office/characters/:id', async (c) => {
    try { return c.json({ ok: true, character: runtime.updateCharacter(c.req.param('id'), await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.delete('/api/office/characters/:id', (c) => {
    try { runtime.deleteCharacter(c.req.param('id')); return c.json({ ok: true }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/characters/:id/memories', async (c) => {
    try { return c.json({ ok: true, character: runtime.addMemoryNote(c.req.param('id'), (await json(c)).text) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.delete('/api/office/characters/:id/memories/:noteId', (c) => {
    try { runtime.removeMemoryNote(c.req.param('id'), c.req.param('noteId')); return c.json({ ok: true }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/characters/:id/clear-history', (c) => {
    try { runtime.clearHistory(c.req.param('id')); return c.json({ ok: true }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/settings', async (c) => {
    try { return c.json({ ok: true, settings: runtime.updateSettings(await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/context-preview', async (c) => {
    const b = await json(c)
    try {
      return c.json(runtime.buildContextPreview(String(b.characterId || ''), String(b.prompt || ''), String(b.extraBrief || ''), String(b.wsId || '')))
    } catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/dispatch/preview', async (c) => {
    try { return c.json(runtime.previewDispatch(await json(c))) }
    catch (e: any) { return c.json({ ...fail(e), error: String(e?.message || e) }, 200) }
  })

  app.post('/api/office/dispatch', async (c) => {
    try { return c.json(await runtime.dispatch(await json(c))) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.get('/api/office/groups/:id', (c) => {
    const g = runtime.getGroupDetail(c.req.param('id'))
    if (!g) return c.json({ ok: false, error: '协同单不存在' }, 404)
    return c.json({ ok: true, group: g })
  })

  app.post('/api/office/groups/:id/plan', async (c) => {
    try { return c.json({ ok: true, group: runtime.updateGroupPlan(c.req.param('id'), await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/groups/:id/start', (c) => {
    try { return c.json({ ok: true, group: runtime.startGroup(c.req.param('id')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/groups/:id/replan', async (c) => {
    const b = await json(c)
    try { return c.json({ ok: true, group: runtime.replanGroup(c.req.param('id'), String(b.hint || '')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/groups/:id/cancel', (c) => {
    try { return c.json({ ok: true, group: runtime.cancelGroup(c.req.param('id')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/tasks/clear', async (c) => {
    try {
      const b = await json(c)
      return c.json(runtime.clearTasks(String(b.mode || 'finished')))
    } catch (e: any) { return c.json(fail(e), 400) }
  })

  app.delete('/api/office/tasks/:id', (c) => {
    try { runtime.deleteTask(c.req.param('id')); return c.json({ ok: true }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/tasks/:id/cancel', (c) => {
    return c.json({ ok: runtime.cancelTask(c.req.param('id')) })
  })

  app.post('/api/office/tasks/:id/retry', (c) => {
    try { return c.json({ ok: true, task: runtime.retryTask(c.req.param('id')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/tasks/:id/inject', async (c) => {
    const b = await json(c)
    return c.json(runtime.injectTask(c.req.param('id'), String(b.text || '')))
  })

  app.post('/api/office/stop-all', (c) => c.json(runtime.stopAll()))

  app.post('/api/office/ack-card', async (c) => {
    const b = await json(c)
    runtime.ackCard(String(b.taskId || ''), String(b.cardId || ''))
    return c.json({ ok: true })
  })

  app.get('/api/office/tasks/:id/result', (c) => {
    const r = runtime.getTaskResult(c.req.param('id'))
    if (!r) return c.json({ ok: false, error: '任务不存在' }, 404)
    return c.json(r)
  })

  app.get('/api/office/tasks/:id/result-content', (c) => {
    const r = runtime.getTaskResultContent(c.req.param('id'), String(c.req.query('key') || ''))
    if (!r) return c.json({ ok: false, error: '成果不存在' }, 404)
    return c.json(r, r.ok === false ? 400 : 200)
  })

  app.get('/api/office/deliverables/:taskId', (c) => {
    const r = runtime.getDeliverableContent(c.req.param('taskId'), Math.max(0, Math.trunc(Number(c.req.query('index')) || 0)))
    if (!r) return c.json({ ok: false, error: '产物不存在' }, 404)
    return c.json(r, r.ok === false ? 400 : 200)
  })

  app.post('/api/office/tasks/:id/handoff', async (c) => {
    const b = await json(c)
    try { return c.json({ ok: true, task: runtime.handoffTask(c.req.param('id'), String(b.toCharacterId || ''), String(b.note || '')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/groups/:id/retry-failed', (c) => {
    try { return c.json({ ok: true, group: runtime.retryGroupFailed(c.req.param('id')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/worktrees/merge', async (c) => {
    const r = await runtime.mergeTaskWorktree(String((await json(c)).taskId || ''))
    return c.json(r, r.ok ? 200 : 400)
  })

  app.post('/api/office/worktrees/cleanup', async (c) => {
    const b = await json(c)
    const r = await runtime.cleanupTaskWorktree(String(b.taskId || ''), b.force === true)
    return c.json(r, r.ok ? 200 : 400)
  })

  app.get('/api/office/worktrees/diff', async (c) => {
    const r = await runtime.getTaskWorktreeDiff(String(c.req.query('taskId') || ''))
    return c.json(r, r.ok === false ? 400 : 200)
  })

  app.post('/api/office/meetings', async (c) => {
    try { return c.json({ ok: true, meeting: runtime.createMeeting(await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.get('/api/office/meetings/:id', (c) => {
    const m = runtime.getMeeting(c.req.param('id'))
    if (!m) return c.json({ ok: false, error: '会议不存在' }, 404)
    return c.json({ ok: true, meeting: m })
  })

  app.post('/api/office/meetings/:id/cancel', (c) => {
    try { return c.json({ ok: true, meeting: runtime.cancelMeeting(c.req.param('id')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/meetings/:id/to-tasks', async (c) => {
    const b = await json(c)
    try { return c.json(runtime.meetingToTasks(c.req.param('id'), b.mode === 'replan' ? 'replan' : 'draft')) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/routines', async (c) => {
    try { return c.json({ ok: true, routine: runtime.createRoutine(await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.put('/api/office/routines/:id', async (c) => {
    try { return c.json({ ok: true, routine: runtime.updateRoutine(c.req.param('id'), await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.delete('/api/office/routines/:id', (c) => {
    try { runtime.deleteRoutine(c.req.param('id')); return c.json({ ok: true }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/routines/:id/run', async (c) => {
    try { return c.json({ ok: true, routine: await runtime.runRoutineNow(c.req.param('id')) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/tasks/:id/review', async (c) => {
    try { return c.json({ ok: true, task: runtime.reviewTask(c.req.param('id'), await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/groups/:id/review', async (c) => {
    try { return c.json({ ok: true, group: runtime.reviewGroup(c.req.param('id'), await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/characters/import', async (c) => {
    const b = await json(c)
    try {
      const characters = runtime.importRecipes(b.payload !== undefined ? b.payload : b)
      return c.json({ ok: true, characters })
    } catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/briefing', async (c) => {
    try { return c.json(await runtime.generateBriefing(await json(c))) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.get('/api/office/blackboard', (c) => c.json({ ok: true, items: runtime.listBlackboard() }))

  app.post('/api/office/blackboard', async (c) => {
    try { return c.json({ ok: true, entry: runtime.postBlackboard(await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.put('/api/office/blackboard/:id', async (c) => {
    try { return c.json({ ok: true, entry: runtime.toggleBlackboardPin(c.req.param('id'), (await json(c)).pinned) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.delete('/api/office/blackboard/:id', (c) => {
    try { runtime.deleteBlackboard(c.req.param('id')); return c.json({ ok: true }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/groups/:id/review-config', async (c) => {
    try { return c.json({ ok: true, group: runtime.updateGroupReviewConfig(c.req.param('id'), await json(c)) }) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  app.post('/api/office/team-presets/apply', async (c) => {
    try { return c.json(runtime.applyTeamPreset(String((await json(c)).key || ''))) }
    catch (e: any) { return c.json(fail(e), 400) }
  })

  return runtime
}
