# Kontist MCP, setup guide

Start to finish this takes about fifteen minutes, most of it waiting on the Kontist developer-app
form and the MFA push.

---

## 1. Install dependencies

```bash
npm install
```

## 2. Get Kontist API credentials

After your Kontist account is open (post-Gewerbeanmeldung):

1. Log into [Kontist](https://kontist.com) web app
2. Go to **Settings → Developers** (or visit [kontist.dev](https://kontist.dev) directly)
3. **Register a new OAuth application:**
   - Name: `kontist-mcp` (any name works, it is only shown on the consent screen)
   - Redirect URI: `http://localhost:8765/callback` (for one-time setup)
   - Scopes: `accounts`, `transactions`, `offline` (needed for the refresh token; no `transfers`: no tool moves money)
4. Copy the **Client ID** and **Client Secret**

## 3. One-time OAuth flow to get refresh token

Kontist issues a long-lived refresh token through a one-time interactive consent. Only that token
goes in `.env`. Access tokens are exchanged and cached automatically after that.

Create `.env` and put in `KONTIST_CLIENT_ID` and `KONTIST_CLIENT_SECRET`:

```bash
cp .env.example .env
```

Then run the helper script:

```bash
npm run setup
```

It listens on port 8765 of this computer only, opens the browser at the authorize URL, takes the
callback that belongs to this sign-in, exchanges its code, waits for the MFA push to be confirmed on
the Kontist mobile app, then prints the confirmed refresh token. The mobile app has to be installed
and logged in, because the refresh token is only issued after that push is approved.

If the browser does not open, visit the URL the script prints. If port 8765 is taken, set
`OAUTH_CALLBACK_PORT` in `.env` and register the same port in the redirect URI of step 2.

## 4. Add the refresh token to `.env`

Paste the line the script printed over the empty one:

```bash
KONTIST_REFRESH_TOKEN=...
```

## 5. Smoke test

```bash
npm run test:auth
```

Expected output: token info + your viewer details (name, email, IBAN).

```bash
npm run test:balance
```

Expected output: current balance and the last 5 transactions.

## 6. Build for production

```bash
npm run build
```

This produces `dist/index.js`, the server entry point.

## 7. Register the server

Add it to your MCP client's config:

```json
{
  "mcpServers": {
    "kontist": {
      "command": "node",
      "args": ["/absolute/path/to/kontist-mcp/dist/index.js"]
    }
  }
}
```

The server reads the credentials from `.env` in its own folder, so none go in here. A value set here
wins over `.env`.

Restart the client. The `kontist_*` tools should appear in its tool list.

## 8. Verify

Call `kontist_whoami`. If it returns your account identity and IBAN, the chain is working end to
end.

---

## Available Tools

| Tool | Purpose |
|------|---------|
| `kontist_whoami` | Verify auth, return identity |
| `kontist_get_balance` | Current balance + IBAN |
| `kontist_list_transactions` | Recent transactions with filters |
| `kontist_get_transaction` | Single transaction by ID |
| `kontist_annotate_transaction` | Write the personal note on a transaction |
| `kontist_summarize` | Period summary (inflows, outflows, top counterparties, categories) |

---

## Troubleshooting

**`token refresh failed (401)`.** The refresh token expired or was revoked. Redo step 3.

**`No mainAccount`.** The `viewer.mainAccount` field differs between the Solo and Premium plans. Run a raw introspection query and adjust `queries.ts`.

**Schema mismatches.** Kontist's GraphQL schema moves. Run an introspection query and update the field names in `queries.ts` to match:

```bash
curl -X POST https://api.kontist.com/api/graphql \
  -H "Authorization: Bearer YOUR_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query":"{__schema{types{name}}}"}'
```

---

## Ideas not built yet

- **Match Stripe payouts to customers.** Incoming Kontist transactions carry the Stripe payout
  reference, so the counterparty could be resolved automatically instead of annotated by hand.
- **Outflow alerting.** A daily digest when anything above a threshold leaves the account.
- **Monthly reserve report.** Projected EÜR row totals, formatted for ELSTER prep.
- **Privatentnahme suggestions.** Derived from the account balance and remaining runway.
