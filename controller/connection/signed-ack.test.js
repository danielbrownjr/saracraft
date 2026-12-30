import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { observeChatWire } from './chat-admission.js'

const require = createRequire(import.meta.url)
const { createSerializer, createDeserializer, states } = require('minecraft-protocol')
const installChat = require('minecraft-protocol/src/client/chat')
const { concat } = require('minecraft-protocol/src/transforms/binaryStream')
const version = '1.21.11'
const toServer = createSerializer({ version, state: states.PLAY })
const readServerbound = createDeserializer({ version, state: states.PLAY, isServer: true })
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const sender = '00000000-0000-4000-8000-000000000001'
const session = '00000000-0000-4000-8000-000000000002'

// Independent 1.21.11 reference. Java Arrays.hashCode uses signed bytes.
// LastSeenMessages.computeChecksum folds the selected signatures in order.
function checksum(signatures) {
  let result = 1
  for (const signature of signatures) {
    let hash = 1
    for (let i = 0; i < signature.length; i++) hash = (Math.imul(31, hash) + signature.readInt8(i)) | 0
    result = (Math.imul(31, result) + hash) | 0
  }
  return (result & 255) || 1
}

// Opaque synthetic inbound signatures test receipt only. They have no
// authenticated command authority. The outbound signature is real and
// verified against the *expected* chronological last-seen list below.
function signature(n) {
  const bytes = Buffer.alloc(256)
  bytes[255] = n
  return bytes
}

function fixture(t, corrected = true) {
  const client = new EventEmitter()
  const packets = []
  client.version = version
  client.uuid = sender
  client.profileKeys = { private: privateKey }
  client._session = { index: 0, uuid: session }
  client.write = (name, params) => {
    const bytes = toServer.createPacketBuffer({ name, params })
    packets.push(readServerbound.parsePacketBuffer(bytes).data)
  }
  const wire = corrected && observeChatWire(client)
  if (wire) t.after(() => wire.dispose())
  installChat(client, {})
  let index = 0
  function receive(signature) {
    client.emit('player_chat', {
      globalIndex: index, senderUuid: sender, index: index++, signature,
      timestamp: BigInt(Date.now()), salt: 1n, plainMessage: 'fixture', previousMessages: []
    })
  }
  function reply() {
    client._signedChat('received')
    const packet = packets.pop()
    assert.equal(packet.name, 'chat_message')
    return packet.params
  }
  return { client, packets, receive, reply, wire }
}

// Linear window with oldest entry at bit zero, including any pending
// deletions as holes. This deliberately does not inspect the client's ring.
function checkReply(f, window, offset) {
  const index = f.client._session.index
  const p = f.reply()
  const entries = window.filter(Boolean)
  const bits = window.reduce((mask, item, i) => item ? mask | (1 << (20 - window.length + i)) : mask, 0)
  assert.equal(p.offset, offset)
  assert.equal(p.acknowledged.readUIntLE(0, 3), bits)
  assert.equal(p.checksum, checksum(entries))
  const body = concat('i32', 1, 'UUID', sender, 'UUID', session, 'i32', index,
    'i64', p.salt.valueOf(), 'i64', p.timestamp.valueOf() / 1000n,
    'i32', Buffer.byteLength(p.message), 'pstring', p.message,
    'i32', entries.length, 'buffer', Buffer.concat(entries))
  assert.equal(verify('RSA-SHA256', body, publicKey, p.signature), true)
  return p
}

test('1.21.11 pinned checksum diverges on the first wrap, corrected wire signs the same list it checksums', t => {
  const pin = fixture(t, false)
  const fixed = fixture(t)
  const seen = []
  for (let i = 1; i <= 20; i++) {
    const item = signature(i)
    seen.push(item)
    for (const f of [pin, fixed]) {
      f.receive(item)
      checkReply(f, seen, 1)
    }
  }
  seen.shift()
  seen.push(signature(21))
  for (const f of [pin, fixed]) f.receive(seen.at(-1))
  const broken = pin.reply()
  const corrected = checkReply(fixed, seen, 1)
  assert.equal(broken.checksum, 119)
  assert.equal(corrected.checksum, 75)
  assert.deepEqual(broken.acknowledged, corrected.acknowledged)
  assert.equal(broken.offset, corrected.offset)
  checkReply(fixed, seen, 0)
})

test('unsigned input, high bytes and zero checksum fallback preserve offsets and signatures', t => {
  const f = fixture(t)
  f.receive(undefined)
  checkReply(f, [], 0)
  f.receive(signature(224))
  assert.equal(checkReply(f, [signature(224)], 1).checksum, 1)
  f.receive(signature(255))
  checkReply(f, [signature(224), signature(255)], 1)
})

test('signed peer messages and signed self echoes share one chronological window', t => {
  const f = fixture(t)
  const peer = fixture(t, false)
  peer.client.uuid = '00000000-0000-4000-8000-000000000003'
  peer.client._session.uuid = '00000000-0000-4000-8000-000000000004'
  const keyBytes = publicKey.export({ type: 'spki', format: 'der' })
  f.client.emit('player_info', { data: [f, peer].map(({ client }) => ({
    uuid: client.uuid, chatSession: { uuid: client._session.uuid, publicKey: { keyBytes } }
  })) })
  const seen = []
  let verified = 0
  f.client.on('playerChat', packet => { if (packet.verified) verified++ })
  function echo({ client }, message, previous) {
    f.client.emit('player_chat', {
      globalIndex: seen.length, senderUuid: client.uuid, index: client._session.index - 1,
      signature: message.signature, plainMessage: message.message,
      timestamp: message.timestamp, salt: message.salt,
      previousMessages: previous.map(signature => ({ id: 0, signature }))
    })
    seen.push(message.signature)
  }
  for (let i = 0; i < 11; i++) {
    echo(peer, peer.reply(), [])
    if (i < 9) echo(f, checkReply(f, seen, i ? 2 : 1), seen)
  }
  assert.equal(verified, 20)
  checkReply(f, seen, 3)
})

test('consecutive duplicate signatures do not advance the last-seen window twice', t => {
  const f = fixture(t)
  f.receive(signature(1))
  f.receive(signature(1))
  checkReply(f, [signature(1)], 1)
  f.receive(signature(1))
  f.receive(signature(2))
  checkReply(f, [signature(1), signature(2)], 1)
})

test('packed and inline hide_message clear pending bits without resetting counts or forgetting acknowledged entries', t => {
  const f = fixture(t)
  f.receive(signature(1))
  checkReply(f, [signature(1)], 1)
  for (let i = 2; i <= 5; i++) f.receive(signature(i))
  f.client.emit('hide_message', { id: 0, signature: signature(1) })
  f.client.emit('hide_message', { id: 0, signature: signature(2) })
  f.client.emit('hide_message', { id: 2 })
  checkReply(f, [signature(1), null, signature(3), null, signature(5)], 4)
  f.wire.dispose()
  assert.equal(f.client.listenerCount('hide_message'), 1)
})

test('standalone acknowledgement clears only the pending count after 65 arrivals', t => {
  const f = fixture(t)
  const items = Array.from({ length: 67 }, (_, i) => signature(i + 1))
  for (const item of items) f.receive(item)
  assert.deepEqual(f.packets, [{ name: 'message_acknowledgement', params: { count: 65 } }])
  checkReply(f, items.slice(-20), 2)
})

test('a different decoded message cannot borrow a command slot from its wire packet', t => {
  const f = fixture(t)
  f.client.emit('player_chat', { globalIndex: 0, senderUuid: sender, index: 0,
    timestamp: BigInt(Date.now()), salt: 1n, signature: signature(1),
    plainMessage: '!sara look', previousMessages: [] })
  assert.deepEqual(f.wire.take({ sender, globalIndex: 0, plainMessage: '!sara stop' }),
    { packedSignaturesResolved: false })
})
