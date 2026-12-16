// Checks every tool's GraphQL against the schema Kontist ships in its own SDK (node_modules/kontist),
// on a stand-in at 127.0.0.1 that validates each query the way a GraphQL server does. Nothing reaches
// Kontist: the token is fake. Built from Zoe's schema-run.mjs (Keled office, 16 December 2026).
// KONTIST_MCP_DIST=<a dist folder> runs the same checks against another build.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as g from 'graphql'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.resolve(process.env.KONTIST_MCP_DIST || path.join(root, 'dist'))
const sdkDir = path.join(root, 'node_modules/kontist')
const sdkVersion = JSON.parse(fs.readFileSync(path.join(sdkDir, 'package.json'), 'utf8')).version
const dts = fs.readFileSync(path.join(sdkDir, 'dist/lib/graphql/schema.d.ts'), 'utf8').replaceAll('\r', '')

// ---- the SDK's types, turned back into a GraphQL schema ----
const bare = dts.replace(/\/\*\*[\s\S]*?\*\//g, '')
const objects = new Map(), enums = new Map()
for (const m of bare.matchAll(/^export type (\w+) = \{\n([\s\S]*?)^\};/gm))
  objects.set(m[1], [...m[2].matchAll(/^ {4}(\w+)(\?)?: (.+);$/gm)].map((f) => ({ name: f[1], type: f[3] })))
for (const m of bare.matchAll(/^export declare enum (\w+) \{\n([\s\S]*?)^\}/gm))
  enums.set(m[1], [...m[2].matchAll(/= "([^"]+)"/g)].map((v) => v[1]))

const scalars = { String: g.GraphQLString, Int: g.GraphQLInt, Float: g.GraphQLFloat, Boolean: g.GraphQLBoolean, ID: g.GraphQLID }
const made = new Map()
const scalar = (n) => scalars[n] ?? (scalars[n] = new g.GraphQLScalarType({ name: n }))
function named(n, input) {
  const key = n + (input ? '|in' : '')
  if (made.has(key)) return made.get(key)
  let t
  if (enums.has(n)) {
    if (made.has(n + '|enum')) return made.get(n + '|enum')
    t = new g.GraphQLEnumType({ name: n, values: Object.fromEntries(enums.get(n).map((v) => [v.replace(/\W/g, '_'), {}])) })
    made.set(n + '|enum', t)
  } else if (objects.has(n)) {
    const fields = objects.get(n).filter((f) => f.name !== '__typename')
    t = input
      ? new g.GraphQLInputObjectType({ name: n, fields: () => Object.fromEntries(fields.map((f) => [f.name, { type: ref(f.type, true) }])) })
      : new g.GraphQLObjectType({ name: n, fields: () => Object.fromEntries(fields.map((f) => {
          const args = objects.get(n + f.name[0].toUpperCase() + f.name.slice(1) + 'Args') ?? []
          return [f.name, { type: ref(f.type, false), args: Object.fromEntries(args.map((a) => [a.name, { type: ref(a.type, true) }])) }]
        })) })
  } else t = scalar('Unknown_' + n.replace(/\W/g, '_').slice(0, 60))
  made.set(key, t)
  return t
}
function ref(src, input) {
  const maybe = src.match(/^(?:Input)?Maybe<([\s\S]+)>$/)
  if (maybe) return g.getNullableType(ref(maybe[1], input))
  const list = src.match(/^Array<([\s\S]+)>$/)
  if (list) return new g.GraphQLNonNull(new g.GraphQLList(ref(list[1], input)))
  const s = src.match(/^Scalars\['(\w+)'\]/)
  return new g.GraphQLNonNull(s ? scalar(s[1]) : named(src, input))
}
const schema = new g.GraphQLSchema({ query: named('Query', false), mutation: named('Mutation', false) })
const check = (q) => g.validate(schema, g.parse(q)).map((e) => e.message)

// ---- one planted account ----
const day = '2026-12-01T00:00:00.000Z'
const tx = { id: 'tx1', amount: 11900, name: 'Planted GmbH', iban: null, type: 'CREDIT_PRESENTMENT', valutaDate: day, bookingDate: day, purpose: 'Invoice', category: null, userSelectedBookingDate: null }
const planted = {
  viewer: { publicId: 'u', email: 'a@example.com', firstName: 'A', lastName: 'B',
    mainAccount: { publicId: 'a', iban: 'DE00', bic: 'X', balance: 500000, availableBalance: 500000, transaction: tx,
      transactions: { edges: [{ cursor: 'c1', node: tx }], pageInfo: { hasNextPage: false, endCursor: 'c1' } } } },
  updateTransaction: { id: 'tx1', personalNote: 'Invoice 2026-01' },
}
const samples = {
  kontist_list_transactions: { limit: 5 },
  kontist_summarize: { from: '2026-11-20', to: '2026-12-10' },
  kontist_get_transaction: { id: 'tx1' },
  kontist_annotate_transaction: { id: 'tx1', note: 'Invoice 2026-01' },
}

// A stand-in that validates each query (deny: false) or refuses every sign in with a 401 (deny: true),
// and a fresh server process talking to it.
async function session(deny) {
  const seen = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      if (!req.url.startsWith('/graphql')) { res.writeHead(500).end('{}'); return }
      const q = JSON.parse(body)
      if (deny) { seen.push({ query: q.query, errors: [] }); res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ errors: [{ message: 'Unauthorized' }] })); return }
      const errors = check(q.query)
      seen.push({ query: q.query, errors })
      res.writeHead(errors.length ? 400 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(errors.length ? { errors: errors.map((message) => ({ message })) } : { data: planted }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kontist-mcp-schema-'))
  fs.cpSync(dist, path.join(runDir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(runDir, 'package.json'), JSON.stringify({ type: 'module' }))
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(runDir, 'node_modules'), 'junction')
  fs.writeFileSync(path.join(runDir, '.tokens-cache.json'), JSON.stringify({ access_token: 'FAKE-NOT-KONTIST', expires_at: Date.parse('2099-01-01') }))
  const child = spawn(process.execPath, [path.join(runDir, 'dist/index.js')], { cwd: runDir, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, KONTIST_API_URL: base + '/graphql', KONTIST_AUTH_URL: base + '/oauth', KONTIST_CLIENT_ID: 'x', KONTIST_CLIENT_SECRET: 'x', KONTIST_REFRESH_TOKEN: 'x' } })
  let buf = '', id = 0
  const waiting = new Map()
  child.stdout.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1)
      if (l.trim()) { const m = JSON.parse(l); waiting.get(m.id)?.(m) }
    }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const n = ++id
    const timer = setTimeout(() => reject(new Error(`${method} got no answer in 15 s`)), 15000)
    waiting.set(n, (m) => { clearTimeout(timer); resolve(m) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
  })
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'schema-test', version: '0' } })
  const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name)
  const call = async (name) => {
    seen.length = 0
    const r = await rpc('tools/call', { name, arguments: samples[name] ?? {} })
    return { isError: !!r.result.isError, text: r.result.content?.[0]?.text ?? '', queries: seen.map((s) => ({ ...s })) }
  }
  const close = async () => {
    const gone = child.exitCode !== null ? Promise.resolve() : new Promise((r) => child.once('exit', r))
    child.stdin.end(); child.kill()
    srv.closeAllConnections(); srv.close()
    await gone
    try { fs.rmSync(runDir, { recursive: true, force: true }) } catch {} // a temp copy; Windows may still hold it
  }
  return { tools, call, close }
}

const open = []
after(async () => { for (const s of open) await s.close() })

test(`the schema built from kontist ${sdkVersion} refuses an invented field and accepts a real one`, () => {
  assert.ok(objects.size > 100, `only ${objects.size} types read from the SDK`)
  assert.deepEqual(check('{ viewer { email mainAccount { iban balance } } }'), [])
  assert.match(check('{ viewer { emailx } }').join(' '), /Cannot query field "emailx"/)
})

test('every tool asks Kontist something, and only what its published schema has', async () => {
  const s = await session(false); open.push(s)
  const faults = []
  for (const name of s.tools) {
    const r = await call(s, name)
    if (!r.queries.length) faults.push(`${name}: sends no query, so it cannot know the sign in works`)
    for (const q of r.queries) for (const e of q.errors) faults.push(`${name}: ${e}`)
    if (!r.queries.some((q) => q.errors.length) && r.queries.length && r.isError) faults.push(`${name}: valid queries, but answers an error: ${r.text.slice(0, 160)}`)
  }
  assert.deepEqual(faults, [], faults.join('\n'))
})

test('a refused sign in (401) reaches the user as an error from every tool', async () => {
  const s = await session(true); open.push(s)
  const faults = []
  for (const name of s.tools) {
    const r = await call(s, name)
    if (!r.isError) faults.push(`${name}: Kontist answered 401, the tool answered OK: ${r.text.replace(/\s+/g, ' ').slice(0, 160)}`)
  }
  assert.deepEqual(faults, [], faults.join('\n'))
})

function call(s, name) { return s.call(name) }
