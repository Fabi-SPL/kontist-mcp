/**
 * Typed query helpers for Kontist GraphQL.
 *
 * NOTE: Schema is approximate based on Kontist's public docs. Some fields will need
 * verification once we have real credentials and can introspect the live schema.
 * Run `npm run dev` once authenticated and inspect — adjust field names as needed.
 */

import { z } from 'zod'
import { rawQuery } from './client.js'

// ─────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────

export const TransactionSchema = z.object({
  id: z.string(),
  amount: z.number(), // in cents (Kontist convention) — divide by 100 for euros
  name: z.string().nullable(), // counterparty name
  iban: z.string().nullable(),
  type: z.string().nullable(), // SEPA_CT, SEPA_DD, CARD, FEE, etc.
  valutaDate: z.string().nullable(), // ISO date
  bookingDate: z.string().nullable(),
  purpose: z.string().nullable(),
  category: z.string().nullable(), // Kontist's auto-category
  userSelectedBookingDate: z.string().nullable(),
})
export type Transaction = z.infer<typeof TransactionSchema>

export const AccountSchema = z.object({
  id: z.string(),
  iban: z.string(),
  balance: z.number(), // cents
  availableBalance: z.number(),
  cardHolderRepresentation: z.string().nullable(),
})
export type Account = z.infer<typeof AccountSchema>

export const TaxReserveSchema = z.object({
  vatBalance: z.number().nullable(), // cents
  incomeTaxBalance: z.number().nullable(), // cents
  vatRate: z.number().nullable(), // e.g. 0.19
  incomeTaxRate: z.number().nullable(), // e.g. 0.25
})
export type TaxReserve = z.infer<typeof TaxReserveSchema>

// ─────────────────────────────────────────────────────────────────────
// Queries
// ─────────────────────────────────────────────────────────────────────

export async function getMe() {
  const query = /* GraphQL */ `
    query Me {
      viewer {
        publicId
        email
        firstName
        lastName
        mainAccount {
          publicId
          iban
          bic
          balance
          availableBalance
        }
      }
    }
  `
  return rawQuery<{
    viewer: {
      publicId: string
      email: string
      firstName: string
      lastName: string
      mainAccount: Account
    }
  }>(query)
}

export async function getBalance() {
  const me = await getMe()
  return {
    iban: me.viewer.mainAccount.iban,
    balance_cents: me.viewer.mainAccount.balance,
    balance_eur: me.viewer.mainAccount.balance / 100,
    available_eur: me.viewer.mainAccount.availableBalance / 100,
  }
}

export async function listTransactions(opts: {
  limit?: number
  cursor?: string
  filter?: { from?: string; to?: string; minAmount?: number; maxAmount?: number }
} = {}) {
  const query = /* GraphQL */ `
    query Transactions($first: Int, $after: String) {
      viewer {
        mainAccount {
          transactions(first: $first, after: $after) {
            edges {
              cursor
              node {
                id
                amount
                name
                iban
                type
                valutaDate
                bookingDate
                purpose
                category
                userSelectedBookingDate
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }
    }
  `
  const fetchPage = async (first: number, after?: string) =>
    (
      await rawQuery<{
        viewer: {
          mainAccount: {
            transactions: {
              edges: Array<{ cursor: string; node: Transaction }>
              pageInfo: { hasNextPage: boolean; endCursor: string | null }
            }
          }
        }
      }>(query, { first, after })
    ).viewer.mainAccount.transactions

  // Client-side filter (Kontist may not support all filter combinations server-side).
  // bookingDate is a DateTime, so only its first ten characters are compared with a day.
  const f = opts.filter ?? {}
  const day = (t: Transaction) => (t.bookingDate ?? '').slice(0, 10)
  const matches = (t: Transaction) =>
    (f.from === undefined || day(t) >= f.from) &&
    (f.to === undefined || day(t) <= f.to) &&
    (f.minAmount === undefined || t.amount >= Math.round(f.minAmount * 100)) &&
    (f.maxAmount === undefined || t.amount <= Math.round(f.maxAmount * 100))
  const filtered = Object.values(f).some((v) => v !== undefined)
  const want = opts.limit ?? 50

  // A filtered call pages until the range is covered, the limit is met or MAX_SCAN rows
  // were read; an unfiltered call reads one page, as before.
  const txs: Transaction[] = []
  let after = opts.cursor
  let lastCursor: string | null = null
  let scanned = 0
  let newestFirst = true
  let prevDay: string | null = null
  let stop: 'limit' | 'range' | 'end' | 'scan_limit' | 'page' = 'end'
  outer: while (true) {
    const page = await fetchPage(filtered ? PAGE_SIZE : Math.min(want, PAGE_SIZE), after)
    for (const e of page.edges) {
      scanned++
      lastCursor = e.cursor
      const d = day(e.node)
      if (prevDay !== null && d > prevDay) newestFirst = false
      prevDay = d
      // Rows come newest first so far and this one is older than the range: nothing after it fits.
      if (newestFirst && f.from !== undefined && d !== '' && d < f.from) {
        stop = 'range'
        break outer
      }
      if (matches(e.node)) {
        txs.push(e.node)
        if (txs.length >= want) {
          stop = 'limit'
          break outer
        }
      }
    }
    after = page.pageInfo.endCursor ?? undefined
    if (!page.pageInfo.hasNextPage || !after) { stop = 'end'; break }
    if (!filtered) { stop = 'page'; break }
    if (scanned >= MAX_SCAN) { stop = 'scan_limit'; break }
  }

  const hasNext = stop === 'limit' || stop === 'page' || stop === 'scan_limit'
  return {
    transactions: txs,
    has_next: hasNext,
    next_cursor: hasNext ? lastCursor : null,
    scanned,
    scan_limit_reached: stop === 'scan_limit',
  }
}

const PAGE_SIZE = 200
/** The most rows one filtered call reads before it stops and says the range is not covered. */
export const MAX_SCAN = 5000

export async function getTransaction(id: string) {
  const query = /* GraphQL */ `
    query Transaction($id: ID!) {
      viewer {
        mainAccount {
          transaction(id: $id) {
            id
            amount
            name
            iban
            type
            valutaDate
            bookingDate
            purpose
            category
            userSelectedBookingDate
          }
        }
      }
    }
  `
  return rawQuery<{
    viewer: { mainAccount: { transaction: Transaction } }
  }>(query, { id })
}

/**
 * Tax reserve sub-account balances.
 * Schema field names may differ — verify against live introspection.
 */
export async function getTaxReserves(): Promise<TaxReserve> {
  const query = /* GraphQL */ `
    query TaxReserves {
      viewer {
        taxReserve {
          vatBalance
          incomeTaxBalance
          vatRate
          incomeTaxRate
        }
      }
    }
  `
  try {
    const result = await rawQuery<{ viewer: { taxReserve: TaxReserve | null } }>(query)
    return (
      result.viewer.taxReserve ?? {
        vatBalance: null,
        incomeTaxBalance: null,
        vatRate: null,
        incomeTaxRate: null,
      }
    )
  } catch {
    // Field may not exist on free plan or for Kleinunternehmer accounts — return null shape
    return {
      vatBalance: null,
      incomeTaxBalance: null,
      vatRate: null,
      incomeTaxRate: null,
    }
  }
}

/**
 * Categorize / annotate a transaction.
 * Useful for bookkeeping: tag a Stripe payout with the invoices it settles.
 */
export async function annotateTransaction(id: string, note: string) {
  const mutation = /* GraphQL */ `
    mutation UpdateTransaction($id: ID!, $note: String) {
      updateTransaction(id: $id, note: $note) {
        id
        note
      }
    }
  `
  return rawQuery<{ updateTransaction: { id: string; note: string } }>(mutation, { id, note })
}
