const visitorKey = 'drhoodskin:visitor:v1'
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

type Path = '/' | '/book'
type Action = { kind: string; target?: string }
type Visit = {
  visitorId: string
  sessionId: string
  path: Path
  returning: boolean
  viewport: 'mobile' | 'desktop'
  displayMode: 'browser' | 'pwa'
  referrerHost?: string
}
type AnalyticsEvent = Visit &
  ({ type: 'page_view' } | { type: 'session_end'; activeSeconds: number; actions: Action[] })
type Send = (event: AnalyticsEvent) => void | Promise<void>
type TrackerOptions = {
  storage: () => Pick<Storage, 'getItem' | 'setItem'>
  firstSeenDate: string
  randomUUID: () => string
  now: () => number
  viewportWidth: number
  displayMode?: Visit['displayMode']
  referrer: string
  hostname: string
  send: Send
}

function savedVisitorId(raw: string | null) {
  if (!raw) return
  try {
    const saved = JSON.parse(raw)
    if (
      typeof saved?.visitorId === 'string' &&
      uuid.test(saved.visitorId) &&
      typeof saved.firstSeenDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(saved.firstSeenDate)
    ) {
      return saved.visitorId as string
    }
  } catch {
    return undefined
  }
}

function identifyVisitor(options: TrackerOptions) {
  let visitorId: string | undefined
  try {
    const storage = options.storage()
    const saved = savedVisitorId(storage.getItem(visitorKey))
    if (saved) return { visitorId: saved, returning: true }
    visitorId = options.randomUUID()
    storage.setItem(visitorKey, JSON.stringify({ visitorId, firstSeenDate: options.firstSeenDate }))
  } catch {
    visitorId ??= options.randomUUID()
  }
  return { visitorId, returning: false }
}

export function normalizeReferrerHost(referrer: string, hostname: string) {
  const normalize = (host: string) => host.toLowerCase().replace(/^www\./, '')
  try {
    const url = new URL(referrer)
    if (!['https:', 'http:'].includes(url.protocol)) return undefined
    const host = normalize(url.hostname)
    if (host && host !== normalize(hostname)) return host.slice(0, 100)
  } catch {
    return undefined
  }
}

export function sanitizeTarget(raw?: string) {
  return (
    raw
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48)
      .replace(/-$/, '') || undefined
  )
}

export function createAnalyticsTracker(options: TrackerOptions) {
  const referrerHost = normalizeReferrerHost(options.referrer, options.hostname)
  const visit: Visit = {
    ...identifyVisitor(options),
    sessionId: options.randomUUID(),
    path: '/',
    viewport: options.viewportWidth < 768 ? 'mobile' : 'desktop',
    displayMode: options.displayMode ?? 'browser',
    ...(referrerHost && { referrerHost }),
  }
  let viewed = false
  let visibleSince: number | null = null
  let actions: Action[] = []

  function send(event: AnalyticsEvent) {
    try {
      void options.send(event)?.catch(() => undefined)
    } catch {
      return
    }
  }

  function flush() {
    const elapsed = visibleSince === null ? 0 : options.now() - visibleSince
    const activeSeconds = Math.min(86_400, Math.max(0, Math.floor(elapsed / 1000)))
    visibleSince = null
    const pending = actions
    actions = []
    if (activeSeconds || pending.length) {
      send({ ...visit, type: 'session_end', activeSeconds, actions: pending })
    }
  }

  function startVisible() {
    visibleSince ??= options.now()
  }

  return {
    pageView(path: Path = visit.path) {
      if (viewed && path === visit.path) return
      if (viewed) {
        const visible = visibleSince !== null
        flush()
        if (visible) startVisible()
      }
      viewed = true
      visit.path = path
      send({ ...visit, type: 'page_view' })
    },
    startVisible,
    flush,
    record(kind: string, target?: string) {
      if (actions.length >= 50) return
      const safeTarget = sanitizeTarget(target)
      actions.push(safeTarget ? { kind, target: safeTarget } : { kind })
    },
  }
}

function postEvent(event: AnalyticsEvent) {
  const body = JSON.stringify(event)
  try {
    if (window.navigator.sendBeacon?.('/api/events', body)) return
  } catch {
    // Some browsers throw when they cannot queue a beacon.
  }
  return window
    .fetch('/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body,
      keepalive: true,
    })
    .then(() => undefined)
}

export function createBrowserAnalyticsTracker(options: { send?: Send } = {}) {
  if (
    typeof window === 'undefined' ||
    (!options.send && window.navigator.webdriver) ||
    !window.crypto?.randomUUID
  )
    return null
  const { document, navigator } = window
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone
  const tracker = createAnalyticsTracker({
    storage: () => window.localStorage,
    firstSeenDate: new Date().toISOString().slice(0, 10),
    randomUUID: () => window.crypto.randomUUID(),
    now: () => window.performance.now(),
    viewportWidth: window.innerWidth,
    displayMode: standalone ? 'pwa' : 'browser',
    referrer: document.referrer,
    hostname: window.location.hostname,
    send: options.send ?? postEvent,
  })
  return {
    ...tracker,
    start(initialPath: Path) {
      function onVisibilityChange() {
        if (document.visibilityState === 'visible') tracker.startVisible()
        else tracker.flush()
      }
      document.addEventListener('visibilitychange', onVisibilityChange)
      window.addEventListener('pageshow', onVisibilityChange)
      window.addEventListener('pagehide', tracker.flush)
      onVisibilityChange()
      tracker.pageView(initialPath)
      return () => {
        document.removeEventListener('visibilitychange', onVisibilityChange)
        window.removeEventListener('pageshow', onVisibilityChange)
        window.removeEventListener('pagehide', tracker.flush)
        tracker.flush()
      }
    },
  }
}

let activeTracker: ReturnType<typeof createAnalyticsTracker> | null = null

export function setActiveTracker(tracker: typeof activeTracker) {
  activeTracker = tracker
}

export function getActiveTracker() {
  return activeTracker
}
