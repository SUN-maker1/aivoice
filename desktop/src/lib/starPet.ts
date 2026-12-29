/** 输入框右上角的星灵桌宠全局开关与外观（设置页 ↔ PixelBuddy 双向联动）。
 *  单独持久化到 localStorage，避免改动 config.json 用户数据文件。 */
import { ref } from 'vue'

export type StarVariant = 'star4' | 'burst8'
export type StarTone = 'gemini' | 'claude'

export const STAR_PET_KEY = 'aivoice.starPet'
export const STAR_PET_VARIANT_KEY = 'aivoice.starPetVariant'
export const STAR_PET_TONE_KEY = 'aivoice.starPetTone'

function read(key: string, fallback: string): string {
  try { return localStorage.getItem(key) || fallback } catch { return fallback }
}
function write(key: string, val: string): void {
  try { localStorage.setItem(key, val) } catch { /* 隐私模式等场景忽略 */ }
}

export const starPetVisible = ref(read(STAR_PET_KEY, '1') !== '0')
export const starPetVariant = ref<StarVariant>(read(STAR_PET_VARIANT_KEY, 'star4') === 'burst8' ? 'burst8' : 'star4')
export const starPetTone = ref<StarTone>(read(STAR_PET_TONE_KEY, 'gemini') === 'claude' ? 'claude' : 'gemini')

export function setStarPetVisible(v: boolean): void {
  starPetVisible.value = v
  write(STAR_PET_KEY, v ? '1' : '0')
}
export function setStarPetVariant(v: StarVariant): void {
  starPetVariant.value = v
  write(STAR_PET_VARIANT_KEY, v)
}
export function setStarPetTone(v: StarTone): void {
  starPetTone.value = v
  write(STAR_PET_TONE_KEY, v)
}
