// Standalone stdio relay. This file needs only Node and the one private socket.
// It cannot create a world, listen for clients, retry, or issue a grant.
import { createConnection } from 'node:net'
import { isAbsolute } from 'node:path'

const path = process.argv[2]
if (process.argv.length !== 3 || !path || !isAbsolute(path) || Buffer.byteLength(path) > 103) {
  process.exitCode = 2
} else {
  const socket = createConnection({ path })
  function lost() {
    process.exitCode = 1
    socket.destroy()
  }
  socket.on('error', lost)
  process.stdin.on('error', lost)
  process.stdout.on('error', lost)
  process.stdin.once('end', () => socket.end())
  process.stdin.once('close', () => socket.destroy())
  socket.once('close', () => process.stdin.destroy())
  process.stdin.pipe(socket, { end: false })
  socket.pipe(process.stdout)
}
