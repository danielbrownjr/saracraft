import mineflayer from 'mineflayer'
import { identity, target, verifiedProfile } from './connection.js'

// Shared by the existing launcher and the attended owner. No auth flow,
// credential storage, endpoint selection or retries in this module.
export function profileAuth(credentials, signed) {
  return function auth(client, options) {
    const profile = verifiedProfile(credentials)
    const session = { accessToken: credentials.token, selectedProfile: profile, availableProfile: [profile] }
    options.haveCredentials = true
    options.accessToken = credentials.token
    if (signed) Object.assign(client, credentials.certificates)
    client.session = session
    client.username = profile.name
    queueMicrotask(() => {
      try {
        client.emit('session', session)
        options.connect(client)
      } catch (error) {
        client.emit('error', error)
      }
    })
  }
}

// Only the owner holds this closure. Use after the existing private profile
// and certificate checks. There is no attended mode on the service CLI.
export function signedBotFactory(credentials) {
  verifiedProfile(credentials)
  if (!credentials.certificates?.profileKeys) throw new Error('Missing chat certificate')
  let used = false
  return function createBot(config) {
    if (used || config !== target) throw new Error('Invalid attended connection')
    used = true
    return mineflayer.createBot({
      ...target, username: identity.name, physicsEnabled: true, disableChatSigning: false,
      hideErrors: true, auth: profileAuth(credentials, true)
    })
  }
}
