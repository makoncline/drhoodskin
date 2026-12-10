import { trackEvent } from './analytics'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  createAnalyticsTracker,
  createBrowserAnalyticsTracker,
  normalizeReferrerHost,
  sanitizeTarget,
  setActiveTracker,
} from './browserAnalytics'

function fixture() {
  const saved = new Map<string, string>()
  const options = {
    storage: () => ({
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => {
        saved.set(key, value)
      },
    }),
    firstSeenDate: '2026-12-10',
    randomUUID,
    now: vi.fn(() => 0),
    viewportWidth: 767,
    referrer: 'https://WWW.Google.com/search?q=private',
    hostname: 'drhoodskin.com',
    send: vi.fn<Parameters<typeof createAnalyticsTracker>[0]['send']>(),
  }
  return { saved, options }
}

describe('browser analytics', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('persists the first visit and recognizes a returning visitor on the same day', () => {
    const { saved, options } = fixture()
    createAnalyticsTracker(options).pageView()
    const first = options.send.mock.calls[0][0]
    expect(JSON.parse(saved.get('drhoodskin:visitor:v1')!)).toEqual({
      visitorId: first.visitorId,
      firstSeenDate: options.firstSeenDate,
    })
    expect(first).toMatchObject({
      path: '/',
      type: 'page_view',
      returning: false,
      viewport: 'mobile',
      displayMode: 'browser',
      referrerHost: 'google.com',
    })
    createAnalyticsTracker({ ...options, viewportWidth: 768, displayMode: 'pwa' }).pageView()
    expect(options.send.mock.calls[1][0]).toMatchObject({
      visitorId: first.visitorId,
      sessionId: expect.not.stringMatching(first.sessionId),
      returning: true,
      viewport: 'desktop',
      displayMode: 'pwa',
    })
  })

  it.each(['not JSON', '{}', '{"visitorId":"invalid","firstSeenDate":"2026-12-10"}'])(
    'replaces invalid visitor data %s',
    (raw) => {
      const { options, saved } = fixture()
      saved.set('drhoodskin:visitor:v1', raw)
      createAnalyticsTracker(options).pageView()
      expect(options.send.mock.calls[0][0].returning).toBe(false)
      expect(saved.get('drhoodskin:visitor:v1')).not.toEqual(raw)
    },
  )

  it.each(['open', 'write'])('uses an ephemeral visitor when storage fails on %s', (failure) => {
    const { options } = fixture()
    const blocked = () => {
      throw new Error('Storage unavailable')
    }
    const storage = failure === 'open' ? blocked : () => ({ getItem: () => null, setItem: blocked })
    for (let visit = 0; visit < 2; visit++)
      createAnalyticsTracker({ ...options, storage }).pageView()
    const [first, second] = options.send.mock.calls.map(([event]) => event)
    expect(first.returning).toBe(false)
    expect(second.returning).toBe(false)
    expect(second.visitorId).not.toEqual(first.visitorId)
  })

  it('retains only the external HTTP or HTTPS hostname', () => {
    for (const input of [
      '',
      '/book',
      'https://drhoodskin.com',
      'https://www.drhoodskin.com/book',
      'ftp://example.com',
    ]) {
      expect(normalizeReferrerHost(input, 'WWW.DRHOODSKIN.COM')).toBeUndefined()
    }
    expect(normalizeReferrerHost('http://www.EXAMPLE.com:8000/path?query', 'drhoodskin.com')).toBe(
      'example.com',
    )
    const host = 'long.'.repeat(24) + 'example.com'
    expect(normalizeReferrerHost('https://' + host, '')).toBe(host.slice(0, 100))
  })

  it('counts each route change and attributes pending activity to the previous path', () => {
    const { options } = fixture()
    const tracker = createAnalyticsTracker(options)
    tracker.pageView()
    tracker.startVisible()
    tracker.pageView('/')
    tracker.record('header_book_page_click')
    options.now.mockReturnValue(1500)
    tracker.pageView('/book')
    tracker.pageView()
    options.now.mockReturnValue(3600)
    tracker.pageView('/')
    expect(options.send.mock.calls.map(([event]) => [event.type, event.path])).toEqual([
      ['page_view', '/'],
      ['session_end', '/'],
      ['page_view', '/book'],
      ['session_end', '/book'],
      ['page_view', '/'],
    ])
    expect(options.send.mock.calls[1][0]).toMatchObject({
      activeSeconds: 1,
      actions: [{ kind: 'header_book_page_click' }],
    })
    expect(options.send.mock.calls[3][0]).toMatchObject({ activeSeconds: 2, actions: [] })
  })

  it('starts the visible timer once, caps elapsed time, and skips empty flushes', () => {
    const { options } = fixture()
    const tracker = createAnalyticsTracker(options)
    tracker.flush()
    tracker.startVisible()
    options.now.mockReturnValue(900)
    tracker.startVisible()
    options.now.mockReturnValue(1500)
    tracker.flush()
    tracker.flush()
    tracker.startVisible()
    options.now.mockReturnValue(100_000_000)
    tracker.flush()
    expect(
      options.send.mock.calls.map(([event]) => event.type === 'session_end' && event.activeSeconds),
    ).toEqual([1, 86400])
  })

  it('normalizes targets and sends up to fifty actions per flush', () => {
    const { options } = fixture()
    const tracker = createAnalyticsTracker(options)
    expect(sanitizeTarget(' TIME ')).toBe('time')
    expect(sanitizeTarget('New patient')).toBe('new-patient')
    expect(sanitizeTarget('??')).toBeUndefined()
    expect(sanitizeTarget('x'.repeat(70))).toBe('x'.repeat(48))
    tracker.record('faq_expand', ' Where is the office? ')
    for (let i = 1; i <= 50; i++) tracker.record('directions_click', '??')
    tracker.flush()
    tracker.record('press_click', 'Google')
    tracker.flush()
    const event = options.send.mock.calls[0][0]
    expect(event.type).toBe('session_end')
    if (event.type !== 'session_end') throw new Error('Expected actions')
    expect(event.actions).toHaveLength(50)
    expect(event.actions[0]).toEqual({ kind: 'faq_expand', target: 'where-is-the-office' })
    expect(event.actions[49]).toEqual({ kind: 'directions_click' })
    expect(options.send.mock.calls[1][0]).toMatchObject({
      activeSeconds: 0,
      actions: [{ kind: 'press_click', target: 'google' }],
    })
  })

  it('sends actions and visible time across pagehide, pageshow, and cleanup', () => {
    const { options } = fixture()
    const document = Object.assign(new EventTarget(), { referrer: '', visibilityState: 'visible' })
    const browser = Object.assign(new EventTarget(), {
      navigator: { webdriver: true },
      document,
      crypto: { randomUUID },
      performance: { now: options.now },
      localStorage: options.storage(),
      location: { hostname: 'drhoodskin.com' },
      innerWidth: 768,
      matchMedia: () => ({ matches: true }),
      dataLayer: [],
      gtag: vi.fn(),
    })
    vi.stubGlobal('window', browser)
    const tracker = createBrowserAnalyticsTracker({ send: options.send })!
    const stop = tracker.start('/book')
    setActiveTracker(tracker)
    try {
      const props = { label: ' ', source: 'New patient', type: 'other' }
      const listener = vi.fn()
      browser.addEventListener('analytics-event', listener)
      trackEvent('forms_click', props)
      expect(browser.dataLayer).toEqual([{ event: 'forms_click', ...props }])
      expect(browser.gtag).toHaveBeenCalledWith('event', 'forms_click', props)
      expect(listener).toHaveBeenCalledTimes(1)
      options.now.mockReturnValue(2999)
      document.visibilityState = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      browser.dispatchEvent(new Event('pagehide'))
      document.visibilityState = 'visible'
      options.now.mockReturnValue(8000)
      browser.dispatchEvent(new Event('pageshow'))
      options.now.mockReturnValue(9100)
      stop()
      browser.dispatchEvent(new Event('pageshow'))
      options.now.mockReturnValue(12000)
      browser.dispatchEvent(new Event('pagehide'))
      expect(options.send.mock.calls.map(([event]) => event)).toMatchObject([
        { type: 'page_view', path: '/book', displayMode: 'pwa' },
        {
          type: 'session_end',
          path: '/book',
          activeSeconds: 2,
          actions: [{ kind: 'forms_click', target: 'new-patient' }],
        },
        { type: 'session_end', path: '/book', activeSeconds: 1, actions: [] },
      ])
    } finally {
      setActiveTracker(null)
    }
  })

  it('skips webdriver visits and browsers without randomUUID', () => {
    vi.stubGlobal('window', { navigator: { webdriver: true }, crypto: { randomUUID } })
    expect(createBrowserAnalyticsTracker()).toBeNull()
    vi.stubGlobal('window', { navigator: {} })
    expect(createBrowserAnalyticsTracker()).toBeNull()
  })
})
