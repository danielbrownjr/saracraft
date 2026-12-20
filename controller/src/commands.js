// Deterministic player commands. Natural language and model output are not authority.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const COMMANDS = Object.freeze(new Set(['stop', 'follow', 'comeHere', 'gather', 'return', 'status', 'look', 'collect']));
const ALLOWED_LOGS = new Set(['oak_log', 'spruce_log', 'birch_log']);

const aliases = new Map([
  ['stop', 'stop'], ['cancel', 'stop'],
  ['follow', 'follow'], ['follow me', 'follow'],
  ['come', 'comeHere'], ['come here', 'comeHere'], ['come-here', 'comeHere'],
  ['look', 'look'], ['look at me', 'look'],
  ['collect', 'collect'], ['pick up that item', 'collect'],
  ['status', 'status'], ['return', 'return']
]);

export function parseCommand(raw) {
  if (typeof raw !== 'string' || raw.length > 160) return null;
  const input = raw.trim().toLowerCase();
  if (!input.startsWith('!sara ')) return null;
  const kind = aliases.get(input.slice(6));
  if (kind) return { kind };
  const match = /^!sara gather (oak_log|spruce_log|birch_log) ([1-9][0-9]?)$/.exec(input);
  if (match && ALLOWED_LOGS.has(match[1]) && Number(match[2]) <= 32) {
    return { kind: 'gather', block: match[1], count: Number(match[2]) };
  }
  return null;
}

export function validateEnvelope(input, commanderUuid) {
  if (!input || input.source !== 'authenticated_player_chat') return false;
  if (!UUID_RE.test(commanderUuid) || !UUID_RE.test(input.senderUuid)) return false;
  return input.senderUuid.toLowerCase() === commanderUuid.toLowerCase() && input.identityVerified === true;
}

// Only the supervised chat adapter can route a request to inference.
// No prefix matching for actions. Reserve malformed controls instead of
// allowing a model to reinterpret a failed approval or cancellation.
export function gameplayInput(raw) {
  const direct = parseCommand(raw);
  if (direct) return direct.kind === 'return' || direct.kind === 'gather' ? null : direct;
  if (typeof raw !== 'string' || raw.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(raw)) return null;
  const input = raw.trim();
  if (/^!sara (yes|no)$/i.test(input)) return { kind: input.slice(6).toLowerCase() };
  const match = /^!sara (.+)$/i.exec(input);
  if (!match) return null;
  const body = match[1].trim();
  const legacy = /^ask (.+)$/i.exec(body);
  const request = legacy ? legacy[1].trim() : body;
  if (!request || request.length > (legacy ? 150 : 154) || /!sara\b/i.test(request) ||
      /^(?:yes|no|confirm|cancel|ask|gather|return)(?:$|[^a-z])/i.test(request) ||
      (!legacy && /^stop(?:$|[^a-z])/i.test(request))) return null;
  return { kind: 'ask', request };
}
