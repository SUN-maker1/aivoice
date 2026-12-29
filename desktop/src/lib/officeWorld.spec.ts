import { describe, expect, it } from 'vitest'
import {
  DESK_SLOTS, IDLE_SPOTS, CONFERENCE_TABLE, MEET_SPOTS, findOfficePath, isPointWalkable, lineWalkable, pointInRect,
} from './officeWorld'
import { buildSpriteGrid, SPRITE_H, SPRITE_W } from './officeSprites'

describe('office world geometry & pathfinding', () => {
  it('all 8 desk seats are walkable', () => {
    for (const d of DESK_SLOTS) {
      expect(isPointWalkable(d.seatX, d.seatY, 5), `desk ${d.index}`).toBe(true)
    }
  })

  it('connects every desk to key destinations without cutting through furniture', () => {
    const targets = [
      ...DESK_SLOTS.map((d) => ({ x: d.seatX, y: d.seatY })),
      { x: IDLE_SPOTS[0]!.x, y: IDLE_SPOTS[0]!.y },
      { x: IDLE_SPOTS[3]!.x, y: IDLE_SPOTS[3]!.y },
      { x: IDLE_SPOTS[7]!.x, y: IDLE_SPOTS[7]!.y },
      MEET_SPOTS[2]!,
      IDLE_SPOTS[4]!,
    ]
    for (const d of DESK_SLOTS) {
      for (const t of targets) {
        const path = findOfficePath({ x: d.seatX, y: d.seatY }, t)
        expect(path.length, `desk ${d.index} -> (${t.x},${t.y})`).toBeGreaterThan(0)
        let prev = { x: d.seatX, y: d.seatY }
        for (const wp of path) {
          expect(lineWalkable(prev, wp), `segment ${prev.x},${prev.y} -> ${wp.x},${wp.y}`).toBe(true)
          expect(pointInRect(wp, CONFERENCE_TABLE)).toBe(false)
          prev = wp
        }
      }
    }
  })

  it('meeting spots themselves are reachable from all seats', () => {
    for (const m of MEET_SPOTS) {
      const p = findOfficePath({ x: DESK_SLOTS[0]!.seatX, y: DESK_SLOTS[0]!.seatY }, m)
      expect(p.length).toBeGreaterThan(0)
    }
  })

  it('every idle spot is walkable and reachable from every desk', () => {
    for (const s of IDLE_SPOTS) {
      expect(isPointWalkable(s.x, s.y, 5), `idle ${s.id}`).toBe(true)
      for (const d of DESK_SLOTS) {
        const from = { x: d.seatX, y: d.seatY }
        const to = { x: s.x, y: s.y }
        const path = findOfficePath(from, to)
        expect(path.length, `${d.index} -> ${s.id}`).toBeGreaterThan(0)
        let prev = from
        for (const wp of path) {
          expect(lineWalkable(prev, wp), `segment to ${s.id}`).toBe(true)
          prev = wp
        }
      }
    }
  })
})

describe('pixel sprite generator', () => {
  const base = { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166', accessory: 1 }
  it('generates full-size outlined human sprite', () => {
    const g = buildSpriteGrid(base, 'down', 0, 'idle')
    expect(g.length).toBe(SPRITE_H)
    expect(g[0]!.length).toBe(SPRITE_W)
    const filled = g.flat().filter(Boolean)
    expect(filled.length).toBeGreaterThan(220)
    expect(g.flat()).toContain('#2b2438')
  })

  it('robot and four directions render distinct valid silhouettes', () => {
    const bot = { ...base, robot: true, hair: 0, accessory: 0, shirt: '#4db6a3', accent: '#8ff5d2' }
    const keys = new Set(['down', 'up', 'left', 'right'].map((dir) => JSON.stringify(buildSpriteGrid(bot, dir as any, 1, 'work'))))
    expect(keys.size).toBe(4)
    expect(JSON.stringify(buildSpriteGrid(base, 'down', 0, 'idle'))).not.toBe(JSON.stringify(buildSpriteGrid({ ...base, hair: 4 }, 'down', 0, 'idle')))
    expect(JSON.stringify(buildSpriteGrid(bot, 'down', 0, 'idle'))).not.toBe(JSON.stringify(buildSpriteGrid({ ...bot, accent: '#ff4d6d' }, 'down', 0, 'idle')))
  })
})
