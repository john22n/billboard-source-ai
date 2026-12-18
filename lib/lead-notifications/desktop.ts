export function supportsDesktopAlerts() {
  return 'Notification' in window && Boolean(navigator.locks)
}

function claimDesktopAlert(userId: string, id: string) {
  if (Notification.permission !== 'granted') return false
  const key = `lead-alerts:${userId}:shown`
  const shown: string[] = JSON.parse(localStorage.getItem(key) || '[]')
  if (shown.includes(id)) return false
  localStorage.setItem(key, JSON.stringify([...shown.slice(-499), id]))
  return true
}

export function createDesktopAlerts(
  userId: string,
  isCleared: (id: string) => boolean,
) {
  let generation = 0
  const banners = new Set<Notification>()

  async function show(item: {
    id: string
    companyName: string
    leadUrl: string
    desktopEligible?: boolean
  }) {
    if (item.desktopEligible === false) return
    const queuedGeneration = generation
    try {
      if (!supportsDesktopAlerts()) return
      await navigator.locks.request(`lead-alerts:${userId}`, () => {
        if (queuedGeneration !== generation || isCleared(item.id)) return
        if (!claimDesktopAlert(userId, item.id)) return
        const banner = new Notification(item.companyName, {
          body: 'New web lead assigned to you',
          icon: '/favicon.ico',
          tag: `lead:${userId}:${item.id}`,
        })
        banners.add(banner)
        banner.onclose = () => banners.delete(banner)
        banner.onclick = () => {
          window.open(item.leadUrl, '_blank', 'noopener,noreferrer')
          banner.close()
        }
      })
    } catch {}
  }

  function reset() {
    generation++
    for (const banner of banners) banner.close()
    banners.clear()
  }

  return { show, reset }
}
