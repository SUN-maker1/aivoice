import { describe, it, expect, beforeEach } from 'vitest'
import {
  STAR_PET_KEY, STAR_PET_VARIANT_KEY, STAR_PET_TONE_KEY,
  starPetVisible, starPetVariant, starPetTone,
  setStarPetVisible, setStarPetVariant, setStarPetTone,
} from './starPet'

describe('星灵桌宠开关与外观', () => {
  beforeEach(() => {
    localStorage.clear()
    setStarPetVisible(true)
    setStarPetVariant('star4')
    setStarPetTone('gemini')
  })

  it('关闭后写入 aivoice.starPet=0，重新打开可一键恢复', () => {
    setStarPetVisible(false)
    expect(starPetVisible.value).toBe(false)
    expect(localStorage.getItem(STAR_PET_KEY)).toBe('0')

    setStarPetVisible(true)
    expect(starPetVisible.value).toBe(true)
    expect(localStorage.getItem(STAR_PET_KEY)).toBe('1')
  })

  it('形态与配色持久化，与显示开关相互独立', () => {
    setStarPetVariant('burst8')
    setStarPetTone('claude')
    expect(starPetVariant.value).toBe('burst8')
    expect(starPetTone.value).toBe('claude')
    expect(localStorage.getItem(STAR_PET_VARIANT_KEY)).toBe('burst8')
    expect(localStorage.getItem(STAR_PET_TONE_KEY)).toBe('claude')

    setStarPetVisible(false)
    expect(starPetVariant.value).toBe('burst8')
    expect(starPetTone.value).toBe('claude')
  })
})
