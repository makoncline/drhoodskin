import { activityDay } from '../lib/activity.ts'
import type { ActivityEntry } from '../lib/activity.ts'

export const bookingEvents = {
  schedule: /_(?:schedule|scheduler)_click$/,
  callback: /_callback_click$/,
  call: /_call_click$/,
} as const

export function readActivityRows(
  rows: Record<string, unknown>[],
  days: number,
  now = new Date(),
): ActivityEntry[] {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString()
  return rows
    .filter((row) => typeof row.t === 'string' && row.t >= since)
    .map((row) => {
      const { id: _id, ...entry } = row
      if (entry.md !== null && entry.md !== undefined) entry.md = Boolean(entry.md)
      return Object.fromEntries(
        Object.entries(entry).filter(([, value]) => value !== null),
      ) as ActivityEntry
    })
}

function countBy<T>(items: T[], key: (item: T) => string | undefined) {
  const counts = new Map<string, number>()
  for (const item of items) {
    const value = key(item)
    if (value) counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])
}

function median(values: Iterable<number>) {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function browserDay() {
  return {
    views: 0,
    visitors: new Set<string>(),
    returning: new Set<string>(),
    booking: new Set<string>(),
    durations: new Map<string, number>(),
  }
}

function increment(counts: Map<string, number>, key: string, value = 1) {
  counts.set(key, (counts.get(key) ?? 0) + value)
}

function ranked(counts: Map<string, number>) {
  return [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
}

function summarizeBrowser(entries: ActivityEntry[]) {
  const days = new Map<string, ReturnType<typeof browserDay>>()
  const sessions = new Set<string>()
  const durations = new Map<string, number>()
  const booking = new Set<string>()
  const kinds = new Map<string, number>()
  const targets = new Map<string, number>()
  const hosts = new Map<string, number>()
  const viewports = { mobile: 0, desktop: 0 }
  const displayModes = { browser: 0, pwa: 0, unknown: 0 }
  const bookingActions = { schedule: 0, callback: 0, call: 0 }
  let homePageViews = 0
  let bookPageViews = 0
  for (const row of entries) {
    if (row.k !== 'browser' || row.a !== 'human' || !row.sid || !row.vid) continue
    const date = activityDay(new Date(row.t))
    const day = days.get(date) ?? browserDay()
    days.set(date, day)
    sessions.add(row.sid)
    day.visitors.add(row.vid)
    if (row.ret) day.returning.add(row.vid)
    if (row.bt === 'page_view') {
      day.views++
      if (row.p === '/') homePageViews++
      if (row.p === '/book') bookPageViews++
      if (row.vp) viewports[row.vp]++
      displayModes[row.dm ?? 'unknown']++
      if (row.r) increment(hosts, row.r)
    } else if (row.bt === 'session_end' && row.sec !== undefined) {
      increment(durations, row.sid, row.sec)
      increment(day.durations, row.sid, row.sec)
    }
    for (const { kind, target } of row.acts ?? []) {
      increment(kinds, kind)
      if (target) increment(targets, kind + '|' + target)
      for (const key of Object.keys(bookingEvents) as (keyof typeof bookingEvents)[]) {
        if (!bookingEvents[key].test(kind)) continue
        bookingActions[key]++
        booking.add(row.vid)
        day.booking.add(row.vid)
      }
    }
  }
  const visitors = new Set<string>()
  const returning = new Set<string>()
  const byDay = [...days.keys()].sort().map((date) => {
    const day = days.get(date)!
    for (const id of day.visitors) {
      if (visitors.has(id)) day.returning.add(id)
      visitors.add(id)
    }
    for (const id of day.returning) returning.add(id)
    return {
      date,
      pageViews: day.views,
      uniqueVisitors: day.visitors.size,
      returningVisitors: day.returning.size,
      medianActiveSeconds: median(day.durations.values()),
      bookingVisitors: day.booking.size,
    }
  })
  const seconds = [...durations.values()]
  return {
    totals: {
      pageViews: homePageViews + bookPageViews,
      homePageViews,
      bookPageViews,
      uniqueVisitors: visitors.size,
      returningVisitors: returning.size,
      returnRate: visitors.size ? returning.size / visitors.size : 0,
      sessions: sessions.size,
      medianActiveSeconds: median(seconds),
      avgActiveSeconds: seconds.length
        ? seconds.reduce((sum, n) => sum + n, 0) / seconds.length
        : null,
      bookingActions,
      bookingVisitors: booking.size,
      bookingConversionRate: visitors.size ? booking.size / visitors.size : 0,
    },
    viewports,
    displayModes,
    topReferrers: ranked(hosts)
      .slice(0, 10)
      .map(([host, count]) => ({ host, count })),
    topActions: ranked(kinds).map(([kind, count]) => ({ kind, count })),
    topActionTargets: ranked(targets)
      .slice(0, 15)
      .map(([key, count]) => {
        const [kind, target] = key.split('|')
        return { kind, target, count }
      }),
    byDay,
  }
}

export function summarizeActivity(entries: ActivityEntry[]) {
  const humans = entries.filter((entry) => entry.a === 'human')
  const pageViews = humans.filter((entry) => entry.k === 'request' && entry.p === '/')
  const bookPageViews = humans.filter(
    (entry) =>
      (entry.k === 'request' && entry.p === '/book') ||
      (entry.k === 'event' && entry.e === 'book_page_view'),
  )
  const visitorsByDay = new Map<string, Set<string>>()
  for (const view of [...pageViews, ...bookPageViews]) {
    if (!view.v) continue
    const day = activityDay(new Date(view.t))
    visitorsByDay.set(day, (visitorsByDay.get(day) ?? new Set()).add(view.v))
  }
  const visitorDays = [...visitorsByDay.values()].reduce((sum, set) => sum + set.size, 0)
  const events = humans.filter((entry) => entry.k === 'event')
  const booking = Object.fromEntries(
    Object.entries(bookingEvents).map(([name, pattern]) => [
      name,
      events.filter((entry) => entry.e && pattern.test(entry.e)).length,
    ]),
  ) as Record<keyof typeof bookingEvents, number>
  const bookingVisitors = new Set(
    events
      .filter(
        (entry) =>
          entry.e && Object.values(bookingEvents).some((pattern) => pattern.test(entry.e ?? '')),
      )
      .map((entry) => `${activityDay(new Date(entry.t))}|${entry.v}`),
  )
  const agents = entries.filter((entry) => entry.a === 'ai-agent')

  return {
    browser: summarizeBrowser(entries),
    pageViews: pageViews.length,
    bookPageViews: bookPageViews.length,
    visitorDays,
    visitorsByDay: [...visitorsByDay].map(([day, set]) => [day, set.size] as const).sort(),
    booking,
    bookingVisitorDays: bookingVisitors.size,
    bookingRate: visitorDays === 0 ? 0 : bookingVisitors.size / visitorDays,
    clicksByEvent: countBy(events, (entry) => entry.e),
    referrers: countBy(pageViews, (entry) => entry.r).slice(0, 10),
    countries: countBy(pageViews, (entry) => entry.c).slice(0, 10),
    aiAgents: countBy(agents, (entry) => entry.an),
    aiAgentPaths: countBy(agents, (entry) => entry.p).slice(0, 10),
    searchBots: countBy(
      entries.filter((entry) => entry.a === 'search-bot'),
      (entry) => entry.an,
    ),
    mcpTools: countBy(
      entries.filter((entry) => entry.k === 'mcp'),
      (entry) => (entry.via === 'webmcp' ? `${entry.tool} (WebMCP)` : entry.tool),
    ),
    markdownRequests: entries.filter((entry) => entry.md).length,
  }
}

export function formatActivityReport(summary: ReturnType<typeof summarizeActivity>, days: number) {
  const list = (rows: (readonly [string, number])[]) =>
    rows.length === 0 ? '  (none)' : rows.map(([name, count]) => `  - ${name}: ${count}`).join('\n')
  const browser = summary.browser
  const { totals } = browser
  const percent = (n: number) => (100 * n).toFixed(1) + '%'
  const browserLines = totals.sessions
    ? [
        `Page views: ${totals.homePageViews} home, ${totals.bookPageViews} booking page`,
        `Visitors: ${totals.uniqueVisitors}, including ${totals.returningVisitors} returning (${percent(totals.returnRate)})`,
        `Sessions: ${totals.sessions}. Active seconds: median ${totals.medianActiveSeconds ?? 'n/a'}, average ${totals.avgActiveSeconds?.toFixed(1) ?? 'n/a'}`,
        `Booking actions: ${totals.bookingActions.schedule} scheduler visits, ${totals.bookingActions.callback} callback requests, ${totals.bookingActions.call} calls`,
        `Visitors who took a booking action: ${totals.bookingVisitors} (${percent(totals.bookingConversionRate)})`,
        `Viewports: ${browser.viewports.mobile} mobile, ${browser.viewports.desktop} desktop`,
        `Display modes: ${browser.displayModes.browser} browser, ${browser.displayModes.pwa} PWA, ${browser.displayModes.unknown} unknown`,
        'Top referrers:',
        list(browser.topReferrers.map(({ host, count }) => [host, count])),
        'Actions:',
        list(browser.topActions.map(({ kind, count }) => [kind, count])),
        'Top action targets:',
        list(
          browser.topActionTargets.map(({ kind, target, count }) => [kind + ' / ' + target, count]),
        ),
        'Denver date | page views | visitors | returning | median active seconds | booking visitors',
        ...browser.byDay.map((day) =>
          [
            day.date,
            day.pageViews,
            day.uniqueVisitors,
            day.returningVisitors,
            day.medianActiveSeconds ?? 'n/a',
            day.bookingVisitors,
          ].join(' | '),
        ),
      ]
    : ['(no browser sessions yet)']
  return [
    `# drhoodskin.com activity, last ${days} days`,
    '',
    '## Browser analytics (verified human sessions)',
    ...browserLines,
    '',
    '## Server requests and legacy events',
    `Page views (people): ${summary.pageViews} home, ${summary.bookPageViews} booking page`,
    `Visitors (unique per Denver day, summed): ${summary.visitorDays}`,
    `Booking actions: ${summary.booking.schedule} official scheduler visits, ${summary.booking.callback} callback requests, ${summary.booking.call} calls`,
    `Visitors who took a booking action: ${summary.bookingVisitorDays} (${(summary.bookingRate * 100).toFixed(1)}%)`,
    '',
    'Visitors by day:',
    list(summary.visitorsByDay),
    '',
    'Clicks by event:',
    list(summary.clicksByEvent),
    '',
    'Referrers:',
    list(summary.referrers),
    '',
    'Countries:',
    list(summary.countries),
    '',
    'AI agents:',
    list(summary.aiAgents),
    '',
    'Paths read by AI agents:',
    list(summary.aiAgentPaths),
    '',
    'Search bots:',
    list(summary.searchBots),
    '',
    'MCP tool calls:',
    list(summary.mcpTools),
    '',
    `Markdown requests: ${summary.markdownRequests}`,
  ].join('\n')
}
