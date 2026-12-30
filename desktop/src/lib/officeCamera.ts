import * as THREE from 'three'

export interface PivotBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
}

/** 旋转支点允许活动的室内地板范围：防止右键平移把 target 带到半空或室外导致「绕空气甩镜头」。 */
export const OFFICE_PIVOT_BOUNDS: PivotBounds = {
  minX: -11.5,
  maxX: 12.5,
  minY: 0.2,
  maxY: 2.6,
  minZ: -8.5,
  maxZ: 9.5,
}

/** 夹紧 target 在地板范围内，同时给相机加同样的位移保持视线不变，避免夹紧瞬间画面跳变。 */
export function clampPivotOnFloor(
  target: THREE.Vector3,
  cameraPos: THREE.Vector3,
  bounds: PivotBounds = OFFICE_PIVOT_BOUNDS,
): boolean {
  const cx = Math.min(bounds.maxX, Math.max(bounds.minX, target.x))
  const cy = Math.min(bounds.maxY, Math.max(bounds.minY, target.y))
  const cz = Math.min(bounds.maxZ, Math.max(bounds.minZ, target.z))
  const dx = cx - target.x
  const dy = cy - target.y
  const dz = cz - target.z
  if (dx === 0 && dy === 0 && dz === 0) return false
  target.set(cx, cy, cz)
  cameraPos.x += dx
  cameraPos.y += dy
  cameraPos.z += dz
  return true
}

/** 对相机相对 target 的偏移向量做球面（半径/仰角/方位角）最短路径插值，避免直线 lerp 中途贴近或穿过目标。 */
export function interpolateOffsetOnSphere(
  fromOffset: THREE.Vector3,
  toOffset: THREE.Vector3,
  t: number,
): THREE.Vector3 {
  const a = new THREE.Spherical().setFromVector3(fromOffset)
  const b = new THREE.Spherical().setFromVector3(toOffset)
  const dTheta = Math.atan2(Math.sin(b.theta - a.theta), Math.cos(b.theta - a.theta))
  const sph = new THREE.Spherical(
    a.radius + (b.radius - a.radius) * t,
    a.phi + (b.phi - a.phi) * t,
    a.theta + dTheta * t,
  )
  sph.makeSafe()
  return new THREE.Vector3().setFromSpherical(sph)
}

/** 聚焦角色的安全机位：沿当前相机所在水平方位靠近，不穿墙、不跳到固定背侧视角。 */
export function computeSafeFocusPosition(
  charPos: THREE.Vector3,
  cameraPos: THREE.Vector3,
): { position: THREE.Vector3; target: THREE.Vector3 } {
  const target = new THREE.Vector3(charPos.x, 1.15, charPos.z - 0.2)
  const dirX = cameraPos.x - target.x
  const dirZ = cameraPos.z - target.z
  let len = Math.hypot(dirX, dirZ)
  let ux = dirX
  let uz = dirZ
  if (len < 0.5) { ux = 0.55; uz = 0.83; len = Math.hypot(ux, uz) }
  ux /= len
  uz /= len
  const pos = new THREE.Vector3(target.x + ux * 6.8, target.y + 3.4, target.z + uz * 6.8)
  pos.x = Math.min(11.8, Math.max(-11.8, pos.x))
  pos.z = Math.min(9.2, Math.max(-8.8, pos.z))
  pos.y = Math.min(13, Math.max(2.4, pos.y))
  return { position: pos, target }
}

/** 高角度俯视工位总览（避开正顶 90° 极角卡死，保持约 23° 倾角看清桌面与朝向）。 */
export function computeTopView(): { position: THREE.Vector3; target: THREE.Vector3 } {
  return {
    position: new THREE.Vector3(0.5, 20.5, 7.8),
    target: new THREE.Vector3(0, 0.6, -0.6),
  }
}
