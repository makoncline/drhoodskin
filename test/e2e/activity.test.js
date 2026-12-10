import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { start, eventually, activityRows } from './harness.js'
import { activityDay } from '../../src/lib/activity.ts'
import { readActivityRows, summarizeActivity } from '../../src/server/activityReport.ts'
import { localActivityRows } from '../../scripts/activity-export.js'

test('activity-persistence-visitor-identity-and-export', async (t) => {
  mkdirSync('.local', { recursive: true })
  const persist = mkdtempSync('.local/activity-test-')
  const runtimes = []
  t.after(async () => {
    await Promise.all(runtimes.map((runtime) => runtime.close()))
    rmSync(persist, { recursive: true, force: true })
  })
  const { runtime: first } = await start(t, { persist })
  runtimes.push(first)
  const human = {
    'user-agent': 'Mozilla/5.0 Chrome/130.0',
    'x-forwarded-for': '198.51.100.7',
    'cf-ipcountry': 'US',
    referer: 'https://www.google.com/search?q=private',
  }
  for (const path of ['/', '/book']) {
    const response = await first.dispatch(path, { headers: human })
    assert.equal(response.status, 200)
    await response.text()
  }
  await Promise.all(
    ['hero_book_page_click', 'book_page_view', 'book_schedule_click'].map((e) =>
      first.dispatch('/api/events', {
        method: 'POST',
        headers: human,
        body: JSON.stringify({ e }),
      }),
    ),
  )
  await first.dispatch('/llms.txt', {
    headers: { 'user-agent': 'ChatGPT-User/1.0', accept: 'text/markdown' },
  })
  const initial = await eventually(
    () => activityRows(first),
    (rows) => assert.equal(rows.length, 6),
  )
  const people = initial.filter((row) => row.a === 'human')
  assert.equal(new Set(people.map((row) => row.v)).size, 1)
  assert.match(people[0].v, /^[a-f0-9]{12}$/)
  assert.equal(people[0].r, 'google.com')
  assert.equal(/198\.51\.100|private|Chrome/.test(JSON.stringify(initial)), false)
  const saltName = `visitor-salt-${activityDay(new Date())}`
  assert.deepEqual(
    readdirSync(persist).filter((file) => file.startsWith('visitor-salt-')),
    [saltName],
  )
  const saltFile = statSync(join(persist, saltName))
  assert.equal(saltFile.mode & 0o777, 0o600)
  await first.close()

  const { runtime: second } = await start(t, { persist })
  runtimes.push(second)
  assert.notEqual(second.pid, first.pid)
  await second.dispatch('/api/events', {
    method: 'POST',
    headers: human,
    body: '{"e":"visit_call_click"}',
  })
  await eventually(
    () => activityRows(second).find((row) => row.e === 'visit_call_click'),
    (row) =>
      assert.equal(row?.v === people[0].v, true, 'Visitor identity survives a process restart'),
  )
  const persistedSalt = statSync(join(persist, saltName))
  assert.equal(persistedSalt.ino, saltFile.ino)
  assert.equal(persistedSalt.mtimeMs, saltFile.mtimeMs)
  await second.close()

  const rows = localActivityRows(persist)
  const summary = summarizeActivity(readActivityRows(rows, 7))
  assert.equal(summary.pageViews, 1)
  assert.equal(summary.bookPageViews, 2)
  assert.equal(summary.visitorDays, 1)
  assert.equal(summary.booking.schedule, 1)
  assert.equal(summary.booking.call, 1)
  assert.equal(summary.bookingVisitorDays, 1)
  assert.equal(summary.bookingRate, 1)
  assert.deepEqual(summary.aiAgents, [['ChatGPT-User', 1]])
  assert.equal(summary.markdownRequests, 1)
  const exported = join(persist, 'export.json')
  const env = { ...process.env, LOG_DIR: first.logDir }
  execFileSync(process.execPath, ['scripts/activity-export.js', exported], { env, stdio: 'pipe' })
  for (const args of [[], [`--file=${exported}`]]) {
    const output = execFileSync(
      process.execPath,
      ['scripts/activity-report.ts', ...args, '--days=7', '--json'],
      {
        env,
        encoding: 'utf8',
      },
    )
    assert.deepEqual(JSON.parse(output), summary)
  }
  assert.throws(
    () =>
      execFileSync(process.execPath, ['scripts/activity-export.js', exported], {
        env,
        stdio: 'pipe',
      }),
    'An export must not overwrite an existing file',
  )
  writeFileSync(join(persist, 'activity-2000-01-01.jsonl'), 'invalid old line')
  const current = readdirSync(persist).find(
    (name) => /^activity-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && !name.includes('2000-'),
  )
  assert.ok(current)
  appendFileSync(join(persist, current), '{"truncated":')
  const report = spawnSync(process.execPath, ['scripts/activity-report.ts', '--days=7', '--json'], {
    env,
    encoding: 'utf8',
  })
  assert.equal(report.status, 0, report.stderr)
  assert.deepEqual(JSON.parse(report.stdout), summary)
  assert.match(report.stderr, /skipped 1 invalid line/)
  assert.throws(() =>
    execFileSync(
      process.execPath,
      ['scripts/activity-export.js', join(persist, 'strict-export.json')],
      { env, stdio: 'pipe' },
    ),
  )
})

test('activity-storage-failure-keeps-patient-and-agent-requests-working', async (t) => {
  mkdirSync('.local', { recursive: true })
  const root = mkdtempSync('.local/storage-failure-')
  const persist = join(root, 'logs')
  const { runtime: r, json } = await start(t, { persist })
  t.after(async () => {
    await r.close()
    rmSync(root, { recursive: true, force: true })
  })
  renameSync(persist, join(root, 'saved'))
  writeFileSync(persist, 'Not a directory')
  const page = await r.dispatch('/', { headers: { 'user-agent': 'Mozilla/5.0 Chrome/157.0' } })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Dr\. Hood/)
  await eventually(
    () => r.logs,
    (logs) => {
      assert.ok(logs.some((log) => log.message === 'Activity log write failed'))
      assert.ok(
        logs.some(
          (log) =>
            log.k === 'request' &&
            log.p === '/' &&
            log.a === 'human' &&
            /^[a-f0-9]{12}$/.test(log.v),
        ),
      )
    },
  )
  assert.equal((await json('/api/appointments')).status, 'open')
  assert.ok(r.fixture.requests.length > 0)
  assert.equal((await r.dispatch('/book')).status, 200)
  const originalVisitor = r.logs.find(
    (log) => log.k === 'request' && log.p === '/' && log.a === 'human',
  ).v
  renameSync(persist, join(root, 'not-a-directory-fixture'))
  renameSync(join(root, 'saved'), persist)
  writeFileSync(join(persist, `visitor-salt-${activityDay(new Date())}`), '', {
    flag: 'wx',
    mode: 0o600,
  })
  const recovered = await r.dispatch('/', { headers: { 'user-agent': 'Mozilla/5.0 Chrome/157.0' } })
  assert.equal(recovered.status, 200)
  await eventually(
    () => activityRows(r).find((row) => row.p === '/' && row.a === 'human'),
    (row) => {
      assert.equal(
        row?.v,
        originalVisitor,
        'A malformed salt must not lose activity or change the process-local visitor',
      )
    },
  )
})

test('browser events persist and appear in the CLI report', async (t) => {
  const { runtime } = await start(t)
  const headers = {
    'user-agent': 'Mozilla/5.0 AnalyticsTest',
    'x-forwarded-for': '198.51.100.71',
    referer: 'https://www.drhoodskin.com/book?private=123',
  }
  const view = {
    type: 'page_view',
    path: '/book',
    visitorId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    viewport: 'mobile',
    returning: true,
    displayMode: 'pwa',
    referrerHost: 'www.drhoodskin.com',
  }
  const action = { kind: 'book_schedule_click', target: 'calendar:morning' }
  const end = { ...view, type: 'session_end', activeSeconds: 73, actions: Array(32).fill(action) }
  const post = async (payload, extras = {}) =>
    runtime.dispatch('/api/events', {
      method: 'POST',
      headers: { ...headers, ...extras },
      body: JSON.stringify(payload),
    })
  assert.ok(Buffer.byteLength(JSON.stringify(end)) > 1024)
  assert.equal((await post(view)).status, 204)
  assert.equal((await post(end, { 'content-type': 'application/json' })).status, 204)
  for (const invalid of [
    { ...view, visitorId: 'invalid' },
    { ...view, sessionId: null },
    { ...view, path: '/private' },
    { ...view, returning: 1 },
    { ...view, viewport: 'tablet' },
    { ...view, displayMode: 'invalid' },
    { ...view, referrerHost: 'example.org/private' },
    { ...view, type: 'session_end' },
    { ...view, activeSeconds: 86401 },
    { ...end, actions: Array(51).fill(action) },
    { ...view, actions: [{ kind: 'invalid' }] },
    { ...view, actions: [{ ...action, target: 'secret address' }] },
  ])
    assert.equal((await post(invalid)).status, 204)
  assert.equal((await post(view, { 'user-agent': 'Googlebot' })).status, 204)
  assert.equal((await post(view, { 'content-type': 'application/xml' })).status, 204)
  const oversized = JSON.stringify({ ...view, extra: 'x'.repeat(4096) })
  for (const body of [oversized, new Blob([oversized]).stream()]) {
    const response = await runtime.dispatch('/api/events', {
      method: 'POST',
      headers,
      body,
      duplex: 'half',
    })
    assert.equal(response.status, 413)
  }
  const rows = await eventually(
    () => activityRows(runtime),
    (rows) => assert.equal(rows.length, 2),
  )
  assert.doesNotMatch(JSON.stringify(rows), /198\.51\.100|AnalyticsTest|private=|drhoodskin\.com/)
  for (const row of rows) {
    assert.equal(row.k, 'browser')
    assert.equal(row.p, '/book')
    assert.equal(row.r, undefined)
    assert.equal(row.ret, true)
    assert.equal(row.vp, 'mobile')
    assert.equal(row.dm, 'pwa')
    assert.equal(row.vid, view.visitorId)
    assert.equal(row.sid, view.sessionId)
  }
  assert.equal(rows[0].bt, 'page_view')
  assert.equal(rows[1].bt, 'session_end')
  assert.equal(rows[1].sec, 73)
  assert.deepEqual(rows[1].acts, end.actions)
  const output = execFileSync(process.execPath, ['scripts/activity-report.ts', '--json'], {
    env: { ...process.env, LOG_DIR: runtime.logDir },
    encoding: 'utf8',
  })
  const { browser } = JSON.parse(output)
  assert.deepEqual(browser.totals, {
    pageViews: 1,
    homePageViews: 0,
    bookPageViews: 1,
    uniqueVisitors: 1,
    returningVisitors: 1,
    returnRate: 1,
    sessions: 1,
    medianActiveSeconds: 73,
    avgActiveSeconds: 73,
    bookingActions: { schedule: 32, callback: 0, call: 0 },
    bookingVisitors: 1,
    bookingConversionRate: 1,
  })
  assert.deepEqual(browser.topReferrers, [])
  assert.deepEqual(browser.topActionTargets, [{ ...action, count: 32 }])
})
