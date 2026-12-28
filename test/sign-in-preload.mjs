// Loaded into the sign-in helper by sign-in.test.mjs, before the helper itself.
// No browser opens, the SDK talks to the stand-in bank, and no connection leaves this computer.
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'
import net from 'node:net'

const require = createRequire(pathToFileURL(process.argv[1]))
require('node:child_process').exec = (command) => {
  console.log('BROWSER ' + command)
}
syncBuiltinESMExports()

require('kontist/dist/lib/constants.js').KONTIST_API_BASE_URL = process.env.STAND_IN_BANK
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const { host } = [args[0]].flat()[0] ?? {}
  if (host !== '127.0.0.1') throw new Error('the test refuses a connection to ' + host)
  return connect.apply(this, args)
}
