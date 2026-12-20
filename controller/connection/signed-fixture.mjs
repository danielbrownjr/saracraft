// Offline protocol fixture. Only synthetic, process-local signing material.
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const installChat = require('minecraft-protocol/src/client/chat')
const { concat } = require('minecraft-protocol/src/transforms/binaryStream')
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const keyBytes = keys.publicKey.export({ format:'der', type:'spki' })

export function signedFixture(bot, commander) {
  const client = bot._client
  client.version = '1.21.11'
  client.uuid = randomUUID()
  client.profileKeys = { private:keys.privateKey }
  client._session = { index:0, uuid:randomUUID() }
  installChat(client, {})
  const session = (uuid, id = randomUUID()) => client.emit('player_info', { data:[
    { uuid, chatSession:{ uuid:id, publicKey:{keyBytes} } }
  ] })
  session(client.uuid, client._session.uuid)
  session(commander)
  let global = 0
  let index = 0
  const previews = []
  const chat = bot.chat
  bot.chat = text => {
    chat(text)
    if (text.includes('!sara yes')) client._signedChat(text)
  }
  client.write = (name, data) => {
    if (name !== 'chat_message') return
    const previousMessages = []
    const seen = client._lastSeenMessages
    for (let i=0; i<20; i++) {
      const item = seen[(seen.offset+i)%20]
      if (item) previousMessages.push({id:0, signature:item.signature})
    }
    const echo = { ...data, plainMessage:data.message, previousMessages, senderUuid:client.uuid,
      globalIndex:global+1, index:client._session.index-1 }
    previews.push(echo.signature)
    queueMicrotask(() => client.emit('player_chat', echo))
  }
  function packet(plainMessage, position = 0, extra = {}) {
    const senderUuid = extra.sender ?? commander
    if (!client._players[senderUuid]) session(senderUuid)
    const globalIndex = Object.hasOwn(extra,'globalIndex') ? extra.globalIndex : position*2
    if (Number.isSafeInteger(globalIndex)) global = Math.max(global,globalIndex)
    const timestamp = BigInt(Date.now() + (extra.lead ?? -100))
    const refs = extra.refs ?? previews.slice(-1)
    const signedIndex = extra.index ?? index++
    const payload = concat('i32',1,'UUID',senderUuid,'UUID',client._players[senderUuid].sessionUuid,
      'i32',signedIndex,'i64',0n,'i64',timestamp/1000n,'i32',Buffer.byteLength(plainMessage),
      'pstring',plainMessage,'i32',refs.length,'buffer',Buffer.concat(refs))
    const signature = sign('RSA-SHA256',payload,keys.privateKey)
    if (extra.tamper) signature[0] ^= 1
    const raw = { senderUuid, globalIndex, index:signedIndex, plainMessage, timestamp, salt:0n, signature,
      unsignedChatContent:extra.verified === false ? {type:'string',value:plainMessage} : undefined,
      previousMessages:refs.map(signature => extra.packed ? {id:1} : {id:0,signature}) }
    client.emit('player_chat',raw)
    return raw
  }
  return { packet, previews, renew:()=>session(commander) }
}
