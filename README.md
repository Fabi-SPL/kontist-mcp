# kontist-mcp

An OAuth2 client and a typed GraphQL layer over [Kontist](https://kontist.com) business banking,
exposed over the Model Context Protocol so balances, transactions and tax reserves can be read and
annotated from a tool client instead of the web app.

## Why it exists

Kontist is a German business account aimed at freelancers, and it keeps two things most banks do
not expose usefully: automatic VAT and income-tax reserve sub-accounts, and a per-transaction
annotation field used for bookkeeping. Both matter at Steuererklärung time and both are tedious to
work with by hand.

The interesting part is the auth chain rather than the queries. Kontist gates its long-lived
refresh token behind an interactive consent plus an MFA push confirmed on the phone, so the token
has to be captured once through a local callback server and then treated as the only credential
worth persisting. Everything after that is token exchange, caching and expiry handling.

## Tools

| Tool | Does |
|---|---|
| `kontist_whoami` | Whether an access token is held and when it expires, the auth smoke test |
| `kontist_get_balance` | Current balance |
| `kontist_list_transactions` | Transactions, filtered by date range and amount, paged until the range is covered |
| `kontist_get_transaction` | One transaction in full |
| `kontist_get_tax_reserves` | VAT and income-tax reserve sub-account balances |
| `kontist_annotate_transaction` | Write the bookkeeping note back onto a transaction |
| `kontist_summarize` | Inflows, outflows, top counterparties and category totals over a range, marked incomplete when the range is too long to read in one call |

Every tool input is validated with a `zod` schema before a query goes out, so a malformed date range
(anything but a real `YYYY-MM-DD` day, or a `from` after its `to`) fails locally rather than as a
GraphQL error.

## How it works

```
tool client
  |  MCP over stdio
kontist-mcp (Node + TypeScript)
  |  GraphQL over fetch, OAuth2 bearer, token refreshed and cached
api.kontist.com/api/graphql
```

Auth is OAuth2 with a one-time interactive consent that yields a long-lived refresh token. Only
that refresh token goes in `.env`. Access tokens are fetched on demand, cached in
`.tokens-cache.json` and refreshed when they expire, so the interactive flow runs exactly once.

## Run it

```bash
npm install
cp .env.example .env        # client id, client secret
npm run setup               # one-time OAuth consent, writes the refresh token
npm run test:auth           # confirms the token works
npm run build
npm test                    # offline: builds, then runs the server against a stand-in endpoint
```

Then register it with your MCP client, pointing at `dist/index.js`. Full walkthrough including the
Kontist developer-app registration is in [SETUP.md](./SETUP.md).

## Stack

Node 18+, TypeScript, `@modelcontextprotocol/sdk`, `graphql-request`, the official `kontist` SDK
for the OAuth dance, `zod` for tool input validation. No ORM and no framework.

The one-time consent step needs the Kontist mobile app installed and logged in, because the refresh
token is only issued after an MFA push is confirmed on the phone.

## Limitations

- **Read-mostly by design.** The only write is the annotation field. Transfers are deliberately not
  exposed, even though the API supports them and the `transfers` scope exists, because an agent
  that can move money is a bad idea.
- **Checked live only at the sign in.** The OAuth2 flow has run against the live account. The
  tools are tested offline against a stand-in endpoint, not yet against live data, so expect
  schema drift in the transaction fields.
- **One offline test.** `npm test` runs the built server against a stand-in GraphQL endpoint on
  127.0.0.1: date ranges older than the newest page, the input checks, and no call to Kontist or
  its token endpoint. Beyond that, two smoke scripts, `test:auth` and `test:balance`.
- **Single account, bounded reads.** No multi-account handling. A date filter pages through at
  most 5000 transactions per call; a longer range comes back with `complete: false` and a warning.

## Built by Keled

kontist-mcp is built and maintained by Keled, a studio for software and AI engineering in Germany. It is our own open source work, not a client's.

Write to hello@keled.de, or read what we build at [keled.de/services](https://keled.de/services).

## License

Apache 2.0. See `LICENSE` and `NOTICE`.
