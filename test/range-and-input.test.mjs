// Offline test for kontist-mcp: date ranges older than the newest page, and the input checks
// the README promises. It runs the built server (dist/) over stdio against a stand-in GraphQL
// endpoint on 127.0.0.1. Nothing reaches Kontist: the server runs from a scratch copy under
// .test-run/ with a fake token cache, so a real .env or .tokens-cache.json is never read or written.
// Run: npm run build, then node --test test/range-and-input.test.mjs
// (KONTIST_MCP_DIR points it at another checkout that holds a dist/ folder.)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const target = path.resolve(process.env.KONTIST_MCP_DIR ?? path.join(here, '..'))
const runRoot = path.join(target, '.test-run')
const DAY = 86400000
const PAGE_MAX = 200 // the stand-in never sends more rows per page than this, like a server page limit

// One transaction a day, newest first, each +100.00 EUR. The kontist SDK types bookingDate
// as DateTime, so the stand-in sends a full timestamp.
function plant(n) {
  const newest = Date.parse('2026-11-29T00:00:00Z')
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(newest - i * DAY).toISOString()
    return { id: 'tx' + i, amount: 10000, name: 'Planted ' + (i % 7), iban: null, type: 'SEPA_CT',
      valutaDate: d, bookingDate: d, purpose: null, category: 'planted', userSelectedBookingDate: null }
  })
}

async function standIn(txs) {
  const counts = { auth: 0, graphql: 0 }
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      if (!req.url.startsWith('/graphql')) { counts.auth++; res.writeHead(500).end('{}'); return }
      counts.graphql++
      const { variables = {} } = JSON.parse(body || '{}')
      const first = Math.min(variables.first ?? 50, PAGE_MAX)
      const start = variables.after ? Number(variables.after) + 1 : 0
      const page = txs.slice(start, start + first)
      const data = { viewer: { mainAccount: { transactions: {
        edges: page.map((node, k) => ({ cursor: String(start + k), node })),
        pageInfo: { hasNextPage: start + page.length < txs.length,
          endCursor: page.length ? String(start + page.length - 1) : null } } } } }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, counts, port: srv.address().port }
}

async function startServer(name, txs) {
  const stand = await standIn(txs)
  const dir = path.join(runRoot, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.cpSync(path.join(target, 'dist'), path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
  fs.writeFileSync(path.join(dir, '.tokens-cache.json'),
    JSON.stringify({ access_token: 'FAKE-NOT-KONTIST', expires_at: Date.parse('2099-01-01') }))
  const base = `http://127.0.0.1:${stand.port}`
  const child = spawn(process.execPath, [path.join(dir, 'dist', 'index.js')], {
    cwd: dir,
    env: { ...process.env, KONTIST_API_URL: base + '/graphql', KONTIST_AUTH_URL: base + '/oauth',
      KONTIST_CLIENT_ID: 'x', KONTIST_CLIENT_SECRET: 'x', KONTIST_REFRESH_TOKEN: 'x' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  const waiters = new Map()
  child.stdout.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const m = JSON.parse(line)
      if (waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id) }
    }
  })
  child.stderr.on('data', () => {})
  let id = 0
  const rpc = (method, params) => new Promise((r) => {
    const n = ++id; waiters.set(n, r)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
  })
  const hello = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const call = async (name, args) => {
    const before = stand.counts.graphql
    const m = await rpc('tools/call', { name, arguments: args })
    const text = m.error ? m.error.message : (m.result?.content?.[0]?.text ?? '')
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { isError: !!(m.error || m.result?.isError), text, json, queries: stand.counts.graphql - before }
  }
  const exited = new Promise((r) => child.once('exit', r))
  // Windows will not remove a folder a running process still sits in, so wait for the exit.
  return { call, serverInfo: hello.result.serverInfo, counts: stand.counts, async close() { child.kill(); await exited; stand.srv.close() } }
}

let small, big
before(async () => {
  small = await startServer('small', plant(250)) // 2026-03-25 to 2026-11-29
  big = await startServer('big', plant(5200)) // about 14 years, more than one call may scan
})
after(async () => {
  await small?.close()
  await big?.close()
  fs.rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

const totals = (r) => r.json?.totals ?? {}

test('the server reports the version in package.json', () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'))
  assert.equal(small.serverInfo.version, version)
})

test('control: a list from a date inside the newest page', async () => {
  const r = await small.call('kontist_list_transactions', { from: '2026-11-20' })
  assert.equal(r.isError, false, r.text)
  assert.equal(r.json.count, 10, 'rows from 2026-11-20')
})

test('control: a summary of the last 30 days with no end date', async () => {
  const r = await small.call('kontist_summarize', { from: '2026-10-31' })
  assert.equal(r.isError, false, r.text)
  assert.equal(totals(r).inflow_eur, 3000, 'inflow from 2026-10-31')
})

test('a summary of April 2026 counts every April row', async () => {
  const r = await small.call('kontist_summarize', { from: '2026-04-01', to: '2026-04-30' })
  assert.equal(r.isError, false, r.text)
  assert.equal(totals(r).inflow_eur, 3000, 'April 2026 inflow')
  assert.equal(totals(r).transaction_count, 30, 'April 2026 rows')
})

test('a summary of the whole year counts every row', async () => {
  const r = await small.call('kontist_summarize', { from: '2026-01-01', to: '2026-12-31' })
  assert.equal(r.isError, false, r.text)
  assert.equal(totals(r).inflow_eur, 25000, '2026 inflow')
})

test('a list of a range older than the newest page returns the rows in it', async () => {
  const r = await small.call('kontist_list_transactions', { from: '2026-04-01', to: '2026-04-30', limit: 50 })
  assert.equal(r.isError, false, r.text)
  assert.equal(r.json.count, 30, 'April 2026 rows listed')
})

// Rests on the SDK typing bookingDate as DateTime: a full timestamp sorts after the bare day.
test('a range ending on a booked day includes that day', async () => {
  const r = await small.call('kontist_summarize', { from: '2026-11-20', to: '2026-11-29' })
  assert.equal(r.isError, false, r.text)
  assert.equal(totals(r).inflow_eur, 1000, 'inflow 2026-11-20 to 2026-11-29')
})

test('a summary stopped short of its range says it is incomplete', async () => {
  const r = await big.call('kontist_summarize', { from: '2000-01-01', to: '2026-12-31' })
  if (r.isError) return
  const flagged = r.json?.complete === false && typeof r.json?.warning === 'string'
  assert.ok(flagged || totals(r).inflow_eur === 520000,
    `a short total came back with no sign it is short: inflow ${totals(r).inflow_eur} of 520000`)
})

for (const [label, args] of [
  ['a German date', { from: '20.11.2026' }],
  ['a word for a date', { from: 'last week' }],
  ['a day that does not exist', { from: '2026-02-30' }],
  ['a limit given as text', { limit: 'ten' }],
]) {
  test(`${label} is refused before any query goes out`, async () => {
    const r = await small.call('kontist_list_transactions', args)
    assert.equal(r.isError, true, `${label} was accepted: ${r.text.slice(0, 80)}`)
    assert.equal(r.queries, 0, `${label} sent ${r.queries} queries before failing`)
  })
}

test('a summary whose from is after its to is refused', async () => {
  const r = await small.call('kontist_summarize', { from: '2026-05-01', to: '2026-04-01' })
  assert.equal(r.isError, true, `from after to was accepted: ${r.text.slice(0, 80)}`)
})

test('no call reached the token endpoint', () => {
  assert.equal(small.counts.auth + big.counts.auth, 0, 'token endpoint calls')
})
