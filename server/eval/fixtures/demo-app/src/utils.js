export function slugify(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
}

export function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max)
}
