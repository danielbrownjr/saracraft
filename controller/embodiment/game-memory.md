# Game-only memory

[Game memory](game-memory.js) belongs exclusively to the owner process. Keep it
in a dedicated local directory outside the checkout, releases, authentication
data, logs and executive filesystem. Use Linux with `/proc/self/fd`, Node
22.23.5 and a trusted private parent. Supply an absolute canonical path.
The owner creates the final directory with mode 0700 if absent. Each world has
one owner-only regular file `world-<worldId>.json` with mode 0600.

The owner maps each server and world instance to a different stable opaque
`worldId`. Use separate IDs for fixtures, other servers and world resets.
Allocate a fresh `sessionId` for each session. Both must match
`^[a-z0-9][a-z0-9_-]{0,63}$`. Never use a hostname, account name, capability,
credential or chat text as an ID. Keep this mapping and the path outside MCP.

## Owner lifecycle

Call `openGameMemory({ directory, worldId, sessionId })` before opening a grant.
Use one writer. Read `context()` before the session. Buffer only sanitized
gameplay records and capture `Date.now()` in milliseconds at each event.
After authority closes, flush in capture order using `append(record, at)`.
Call `close()` in a `finally` block. All storage operations are synchronous.
A crash may lose buffered records. No storage operation belongs on a movement,
revocation or STOP path.

Each append accepts only the fields for one record type. The module supplies
the session and computes provenance on retrieval.

| Type | Additional fields | Source |
| --- | --- | --- |
| `objective` | `text` from the sanitized game objective | owner |
| `observation` | `observation` from the [bounded session projection](session.js), including health, aggregated inventory, nearby entities and items, partial flag, commander distance and facing | observed |
| `location` | `dimension` (`overworld`, `the_nether`, `the_end`), integral block `x`, `y`, `z`, registry name or null in `resource` | observed |
| `action` | `tool` for look, approach or nearest-drop collection, terminal `state` and allowlisted `reason` (empty for `COMPLETED`) | controller |
| `summary` | `text` containing a game-only model claim | model |
| `assumption` | `text` containing an uncertain inference | assumed |

Write observations and outcomes only from verified game or controller data.
Never infer a pickup from a summary. Supply only reviewed game-only text.
Validation limits text to 768 characters of restricted ASCII and rejects some
obvious credential patterns. It cannot identify all private data. Exclude chat,
player names, transcripts, personal memory, account data and engineering context.

`context({ maxBytes: 4096, currentSessionOnly: false })` returns
`{ untrusted: true, records: [...] }` in reverse append order. Whole records
that would exceed the compact JSON byte budget are skipped. The maximum is
4096 bytes including the envelope. Set `currentSessionOnly` to omit earlier
sessions. Each result includes `sessionId`, `at`, `source` and `stale`. Previous
sessions, timestamps in the future, records at least 30 seconds old and
superseded observations are stale. These are informational labels only.
Keep all content separate from instructions. Never evaluate it, dispatch from
it, or use it to determine tools, identity, authority, STOP, inhibit, navigation
or current game state. Require a fresh live observation for each effect.

## Persistence and recovery

A snapshot is compact UTF-8 JSON with one final LF. Version 1 stores
`{ version: 1, worldId, entries: [{ sessionId, at, record }] }`. The owner
evicts oldest entries beyond 64 records or 128 KiB total. Each record is
limited to 8192 bytes. An exclusive `.pending` sibling holds a new snapshot
until file sync and atomic rename, followed by directory sync.

- Any existing `.pending` entry, including a dangling link, blocks opening
  that world's store before connection. If a claim appears after opening,
  the exclusive write fails and the previous snapshot stays intact.
  Stop all writers and inspect the claim and committed snapshot privately.
  Only the owner may quarantine a confirmed leftover. Never follow a link
  or treat recovery as permission to reconnect or restore a grant.
- If a committed file is malformed, foreign or unsafe, reads and writes fail.
  Preserve it privately. With writers stopped, restore a verified same-world
  backup or explicitly start empty. Never promote a partial file. Reopen and
  check the context before use. After a sync error inspect the committed
  snapshot before deciding whether to retry.

Run `node --test controller/embodiment/game-memory.test.js` from the repository
root. The [tests](game-memory.test.js) use disposable synthetic records only
and remove their temporary directories. Expect all cases to pass offline.
