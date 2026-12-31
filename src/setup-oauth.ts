/**
 * One-shot OAuth helper for Kontist using their official SDK.
 *
 *   npm run setup
 *
 * Flow:
 *   1. Listen on localhost:8765, reachable from this computer only
 *   2. Open browser to Kontist OAuth authorize URL (via SDK)
 *   3. User logs in + approves
 *   4. Take the callback that carries our state, ignore any other request
 *   5. Exchange code for initial access token (SDK handles)
 *   6. Trigger MFA push notification → user confirms on phone
 *   7. Receive confirmed refresh token
 *   8. Print to paste into .env
 *
 * Prereq: Set KONTIST_CLIENT_ID + KONTIST_CLIENT_SECRET in .env first.
 *         Mobile Kontist app must be installed + logged in for MFA push.
 */
import './load-env.js'
import { exec } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { Client } from 'kontist'
import { listenForCallback } from './oauth-callback.js'

const SCOPES = ['transactions', 'accounts', 'offline']

const PORT = Number(process.env.OAUTH_CALLBACK_PORT ?? 8765)
const REDIRECT = `http://localhost:${PORT}/callback`

async function main() {
  const clientId = process.env.KONTIST_CLIENT_ID
  const clientSecret = process.env.KONTIST_CLIENT_SECRET

  if (!clientId || !clientSecret) {
    console.error('❌ Set KONTIST_CLIENT_ID and KONTIST_CLIENT_SECRET in .env first.')
    console.error('Get them at: https://kontist.dev/client-management/')
    console.error(`Authorized redirect URI must be: ${REDIRECT}`)
    process.exit(1)
  }

  const state = randomBytes(16).toString('hex')

  const client = new Client({
    clientId,
    clientSecret,
    redirectUri: REDIRECT,
    scopes: SCOPES,
    state,
  })

  const authUri = await client.auth.tokenManager.getAuthUri()
  const callback = await listenForCallback(PORT, state)

  console.log('\n🔗 Opening browser for Kontist auth...')
  console.log('If it does not open automatically, visit:\n')
  console.log(`  ${authUri}\n`)

  const opener = process.platform === 'win32' ? 'start ""' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  exec(`${opener} "${authUri}"`)

  console.log(`👂 Waiting for OAuth callback on ${REDIRECT}...\n`)
  const query = await callback.query

  console.log('✅ OAuth callback received.')
  console.log('🔄 Exchanging code for initial access token...\n')

  // Step 1: Initial token exchange via SDK
  await client.auth.tokenManager.fetchToken(`${REDIRECT}?${query}`)

  console.log('📲 Triggering MFA push notification — CHECK YOUR PHONE NOW.')
  console.log('   Tap the notification → open Kontist app → tap Confirm.')
  console.log('   Waiting up to 5 minutes for confirmation...\n')

  // Step 2: Push MFA — blocks until user approves on phone
  const { refreshToken } = await client.auth.push.getConfirmedToken()

  console.log('\n✅ MFA confirmed!\n')
  console.log('Add this line to your .env file:\n')
  console.log(`KONTIST_REFRESH_TOKEN=${refreshToken}\n`)
  console.log('(If Kontist ever refuses it, run npm run setup again.)')
}

main().catch((err) => {
  console.error('\n❌ Setup failed:', err.message)
  console.error('Nothing was saved. Run npm run setup to start again.')
  process.exit(1)
})
