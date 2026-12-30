import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  OFFICE_PIVOT_BOUNDS,
  clampPivotOnFloor,
  computeSafeFocusPosition,
  computeTopView,
  interpolateOffsetOnSphere,
} from './officeCamera'

describe('办公室 3D 镜头控制', () => {
  it('平移把 target 抬到半空时夹回地面范围，且相机同步平移视线不变', () => {
    const target = new THREE.Vector3(0, 18, -20)
    const cam = new THREE.Vector3(10, 24, 0)
    const offsetBefore = cam.clone().sub(target)
    expect(clampPivotOnFloor(target, cam)).toBe(true)
    expect(target.y).toBe(OFFICE_PIVOT_BOUNDS.maxY)
    expect(target.z).toBe(OFFICE_PIVOT_BOUNDS.minZ)
    const low = new THREE.Vector3(0, -5, 0)
    const lowCam = new THREE.Vector3(5, 2, 10)
    clampPivotOnFloor(low, lowCam)
    expect(low.y).toBe(OFFICE_PIVOT_BOUNDS.minY)
    expect(cam.clone().sub(target).x).toBeCloseTo(offsetBefore.x, 6)
    expect(cam.clone().sub(target).y).toBeCloseTo(offsetBefore.y, 6)
  })

  it('球面补间保持相机到 target 距离平滑、不穿过中心', () => {
    const a = new THREE.Vector3(10, 0, 0)
    const b = new THREE.Vector3(-10, 0, 0) // 相差 180°，直线 lerp 中点距离为 0
    const mid = interpolateOffsetOnSphere(a, b, 0.5)
    expect(mid.length()).toBeCloseTo(10, 3)
    expect(Math.abs(mid.z)).toBeGreaterThan(9)
    const midThetaShort = interpolateOffsetOnSphere(new THREE.Vector3(Math.cos(3), 0, Math.sin(3)), new THREE.Vector3(Math.cos(-3), 0, Math.sin(-3)), 0.5)
    // 3 rad 与 -3 rad 最短弧经过 ±π（两侧），不经过 0 方向
    expect(midThetaShort.x).toBeLessThan(0)
  })

  it('聚焦靠墙角色时机位仍留在室内边界内且不贴近目标', () => {
    const { position, target } = computeSafeFocusPosition(new THREE.Vector3(-12.8, 0, -8.8), new THREE.Vector3(0, 11, 14))
    expect(Math.abs(position.x)).toBeLessThanOrEqual(11.8)
    expect(position.z).toBeGreaterThanOrEqual(-8.8)
    expect(position.distanceTo(target)).toBeGreaterThan(3.5)
  })

  it('俯视总览保持在合法极角范围内', () => {
    const { position, target } = computeTopView()
    const sph = new THREE.Spherical().setFromVector3(position.clone().sub(target))
    expect(sph.phi).toBeGreaterThan(Math.PI * 0.1)
    expect(sph.phi).toBeLessThan(Math.PI * 0.25)
  })
})
