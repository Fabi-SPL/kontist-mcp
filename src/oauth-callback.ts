/**
 * Waits on this computer for Kontist to send the browser back after the login.
 *
 * Only a request that carries the state of this sign-in can end the wait. Anything else that reaches
 * the port (an old tab, another program, a stray link) gets an answer, and the wait goes on.
 */
import http from 'node:http'

// The registered redirect says `localhost`, which a browser may open as either address.
// Neither can be reached from another computer.
const LOOPBACK = ['127.0.0.1', '::1']

/** Listens before it returns. `query` settles with the query string Kontist sent back. */
export async function listenForCallback(port: number, state: string): Promise<{ query: Promise<string> }> {
  let accept!: (query: string) => void
  let refuse!: (err: Error) => void
  const query = new Promise<string>((resolve, reject) => {
    accept = resolve
    refuse = reject
  })
  const servers: http.Server[] = []
  const stop = () => {
    for (const s of servers) {
      s.close()
      s.closeAllConnections() // a browser may hold a second connection open and never use it
    }
  }

  const onRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const answer = (status: number, text: string) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' })
      res.end(text)
    }
    /** The last answer: the browser gets it before the wait ends. */
    const finish = (status: number, text: string, settle: () => void) => {
      res.once('close', () => {
        stop()
        settle()
      })
      answer(status, text)
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://localhost:${port}`)
    } catch {
      return answer(400, 'Bad request')
    }
    if (url.pathname !== '/callback') return answer(404, 'Not found')

    if (url.searchParams.get('state') !== state) {
      console.log('Ignored a request that does not belong to this sign-in. Still waiting.')
      return answer(400, 'This request does not belong to the sign-in that is running. Open the link in the terminal to sign in.')
    }

    const error = url.searchParams.get('error')
    if (error) {
      return finish(400, 'Kontist did not grant access. The terminal says how to go on.', () =>
        refuse(new Error(`Kontist did not grant access (${errorName(error)}).`))
      )
    }
    if (!url.searchParams.get('code')) return answer(400, 'Missing code')

    finish(200, 'Login received. Go back to the terminal, then confirm the request in the Kontist app on your phone.', () =>
      accept(url.search.slice(1))
    )
  }

  for (const host of LOOPBACK) {
    const server = http.createServer(onRequest)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, resolve)
      })
      servers.push(server)
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException
      if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') continue // IPv4 or IPv6 is switched off here
      stop()
      // With one address taken, the browser could hand the code to the program that holds it.
      if (code === 'EADDRINUSE') {
        throw new Error(
          `Port ${port} is taken by another program. Close it, or set OAUTH_CALLBACK_PORT in .env and register the same port at Kontist (SETUP.md, step 2).`
        )
      }
      throw err
    }
  }
  if (!servers.length) throw new Error('This computer has no loopback address to listen on.')
  return { query }
}

/** Kontist sends {"type":"AccessDeniedError"} when the user says no. */
function errorName(raw: string): string {
  let name: unknown = raw
  try {
    name = JSON.parse(raw).type ?? raw
  } catch {
    // Not JSON: use the text as it came.
  }
  return String(name).replace(/[^\w .:-]/g, '').slice(0, 80)
}
