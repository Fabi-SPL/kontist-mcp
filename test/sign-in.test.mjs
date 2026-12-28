// Offline test for the sign-in helper (npm run setup). It runs the built helper as a process against a
// stand-in bank on 127.0.0.1, with a made-up client and made-up tokens. See sign-in-preload.mjs.
// Run: npm run build, then node --test test/sign-in.test.mjs
// (KONTIST_MCP_DIR points it at another checkout that holds a dist/ folder.)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const target = path.resolve(process.env.KONTIST_MCP_DIR ?? path.join(here, '..'))
const dir = path.join(target, '.test-run-sign-in') // its own folder: range-and-input.test.mjs clears .test-run/
const preload = new URL('./sign-in-preload.mjs', import.meta.url).href
const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address
const hasIPv6 = Object.values(os.networkInterfaces()).flat().some((i) => i.address === '::1')

before(() => {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.cpSync(path.join(target, 'dist'), path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
})
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

const listen = (server, port, host) =>
  new Promise((resolve, reject) => server.once('error', reject).listen(port, host, () => resolve(server.address().port)))

async function freePort() {
  const s = net.createServer()
  const port = await listen(s, 0, '127.0.0.1')
  await new Promise((r) => s.close(r))
  return port
}

async function standInBank(tokenStatus) {
  const codes = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      const send = (status, json) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json))
      const challenge = { id: 'made-up', status: 'VERIFIED', expiresAt: '2099-01-01T00:00:00Z' }
      if (req.url === '/api/oauth/token') {
        codes.push(new URLSearchParams(body).get('code'))
        if (tokenStatus !== 200) return send(tokenStatus, { error: 'invalid_grant' })
        return send(200, { access_token: 'MADE-UP-ACCESS', refresh_token: 'MADE-UP-UNCONFIRMED', token_type: 'Bearer' })
      }
      if (req.url === '/api/user/mfa/challenges') return send(200, challenge)
      if (req.url === '/api/user/mfa/challenges/made-up') return send(200, challenge)
      if (req.url === '/api/user/mfa/challenges/made-up/token') return send(200, { token: 'MADE-UP-ACCESS', refresh_token: 'MADE-UP-CONFIRMED' })
      send(404, {})
    })
  })
  const port = await listen(server, 0, '127.0.0.1')
  return { codes, url: `http://127.0.0.1:${port}`, close: () => server.close() }
}

/** Starts the helper and returns once it waits for the browser, or once it has ended. */
async function startHelper(t, { port, tokenStatus = 200 } = {}) {
  port ??= await freePort()
  const bank = await standInBank(tokenStatus)
  const child = spawn(process.execPath, ['--import', preload, path.join(dir, 'dist', 'setup-oauth.js')], {
    cwd: dir,
    env: { ...process.env, STAND_IN_BANK: bank.url, OAUTH_CALLBACK_PORT: String(port), KONTIST_CLIENT_ID: 'made-up', KONTIST_CLIENT_SECRET: 'MADE-UP-SECRET' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const helper = { port, bank, output: '' }
  const ended = new Promise((resolve) => child.once('close', resolve).once('error', resolve))
  const waiting = new Promise((resolve) => {
    const read = (chunk) => {
      helper.output += chunk
      if (helper.output.includes('Waiting for OAuth callback')) resolve()
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
  })
  const limit = setTimeout(() => child.kill(), 60_000) // a helper that hangs fails its test
  t.after(async () => {
    clearTimeout(limit)
    child.kill()
    await ended
    bank.close()
  })
  await Promise.race([waiting, ended])
  helper.state = /[?&]state=(\w+)/.exec(helper.output)?.[1]
  helper.ended = ended
  helper.get = (target, host = '127.0.0.1') =>
    new Promise((resolve, reject) => {
      const req = http.get({ host, port, path: target, agent: false }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', reject)
    })
  return helper
}

/** The real login still goes through, to the end. */
async function signsIn(helper) {
  const page = await helper.get(`/callback?code=good&state=${helper.state}`)
  assert.equal(page.status, 200, page.text)
  assert.equal(await helper.ended, 0, helper.output)
  assert.deepEqual(helper.bank.codes, ['good'], 'codes the bank was asked about')
  assert.match(helper.output, /^KONTIST_REFRESH_TOKEN=MADE-UP-CONFIRMED$/m)
}

test('control: a login goes through and prints the confirmed token', async (t) => {
  await signsIn(await startHelper(t))
})

test('control: another path gets a 404 and the wait goes on', async (t) => {
  const helper = await startHelper(t)
  assert.equal((await helper.get('/favicon.ico')).status, 404)
  await signsIn(helper)
})

const strays = {
  'a code with a wrong state': '/callback?code=stray&state=wrong',
  'a code with no state': '/callback?code=stray',
  'an error with a wrong state': '/callback?error=stray&state=wrong',
  'an error with no state': '/callback?error=stray',
  'an address that cannot be read': '//',
}
for (const [name, target] of Object.entries(strays)) {
  test(`${name} is turned away and the wait goes on`, async (t) => {
    const helper = await startHelper(t)
    const page = await helper.get(target)
    assert.equal(page.status, 400, page.text)
    await signsIn(helper)
  })
}

test('a refusal at Kontist ends the wait and says so', async (t) => {
  const helper = await startHelper(t)
  const error = encodeURIComponent(JSON.stringify({ type: 'AccessDeniedError' }))
  const page = await helper.get(`/callback?state=${helper.state}&error=${error}`)
  assert.equal(page.status, 400, page.text)
  assert.equal(await helper.ended, 1, helper.output)
  assert.match(helper.output, /Kontist did not grant access \(AccessDeniedError\)/)
  assert.deepEqual(helper.bank.codes, [])
})

test('a code the bank no longer takes ends in an error, not in a token', async (t) => {
  const helper = await startHelper(t, { tokenStatus: 400 })
  await helper.get(`/callback?code=old&state=${helper.state}`)
  assert.equal(await helper.ended, 1, helper.output)
  assert.match(helper.output, /Setup failed: .*expired/)
  assert.doesNotMatch(helper.output, /KONTIST_REFRESH_TOKEN=|MADE-UP-SECRET/)
})

test('both addresses of localhost answer', { skip: !hasIPv6 && 'no IPv6 here' }, async (t) => {
  const helper = await startHelper(t)
  assert.equal((await helper.get('/', '127.0.0.1')).status, 404)
  assert.equal((await helper.get('/', '::1')).status, 404)
})

test('the network address of this computer does not answer', { skip: !lan && 'no network here' }, async (t) => {
  const helper = await startHelper(t)
  await assert.rejects(helper.get('/', lan), { code: 'ECONNREFUSED' })
})

for (const host of ['127.0.0.1', '::1']) {
  test(`a port taken on ${host} is named, and no browser opens`, { skip: host === '::1' && !hasIPv6 && 'no IPv6 here' }, async (t) => {
    const other = net.createServer()
    const port = await listen(other, 0, host)
    t.after(() => other.close())
    const helper = await startHelper(t, { port })
    assert.equal(await helper.ended, 1, helper.output)
    assert.match(helper.output, new RegExp(`Port ${port} is taken`))
    assert.doesNotMatch(helper.output, /BROWSER/)
  })
}

test('an open connection that never asks for anything does not hold the helper', async (t) => {
  const helper = await startHelper(t)
  const idle = net.connect(helper.port, '127.0.0.1')
  t.after(() => idle.destroy())
  await new Promise((r) => idle.once('connect', r))
  await signsIn(helper)
})
