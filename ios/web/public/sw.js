/* AI 语音助手通知 Service Worker
   只负责「收到推送 → 显示系统通知」和「点通知 → 打开应用」，
   不拦截任何网络请求，不影响页面本身。 */
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  let data = { title: 'AI 助手', body: '' }
  try {
    if (event.data) data = event.data.json()
  } catch {
    data.body = event.data ? event.data.text() : ''
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'AI 助手', {
      body: data.body || '',
      tag: data.tag || 'aivoice',
      icon: '/icon-180.png',
      badge: '/icon-180.png',
      data: { url: data.url || '/' },
    })
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || '/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.indexOf(self.location.origin) === 0) return c.focus()
      }
      return self.clients.openWindow(url)
    })
  )
})
