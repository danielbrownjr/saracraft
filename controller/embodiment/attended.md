# Attended owner and EMB03-B acceptance plan

This is an offline candidate. The procedure below requires separate approval
for the exact artifact, host work, account use, live sessions, server and
rollback. There is no new service mode or background job. Keep the existing
inhibit asserted during offline work.

## Integration contract

[runAttended](attended.js) is an owner-process library. Supply its inputs
locally from the trusted supervisor. Never pass a bot, credential, file path,
environment, grant, clock, process handle or control callback through MCP.
Only the authorized socket is mounted for the relay.

| Owner input | Required behavior |
| --- | --- |
| `createBot` | Use `signedBotFactory(credentials)` from [verified-client.js](../connection/verified-client.js) with the existing private verified profile and certificates. The factory is single-use and accepts only the project's frozen target. Never attach a second movement or chat controller. |
| `commanderUuid` | Operator-confirmed roster identity. The connection, player entity and signed profile must remain current. |
| `grant` | Explicit `{actions, budget, ttlMs}`. Only look, approach and nearest-drop pickup from the [six-tool contract](README.md#mcp-contract). Maximum three attempts, one active, no follow, no renewal. Use one attempt for the first attended grant. |
| `ownerSignal` | Abort directly on console STOP, EOF, operator loss, inhibit notification and supervisor shutdown. No confirmation or model cooperation. |
| `executiveSignal` | Different abort signal. Trip on runner exit, transport bridge loss, containment failure or wall timeout. Relay EOF and socket loss also revoke locally. |
| `isInhibited` | Read the authoritative, independently controlled inhibit synchronously. Return literal false only on verified clearance. An error or unknown value closes authority. Never cache a launch-time answer. |
| `directory` | Fresh short socket directory under a trusted private parent. Remove the empty directory after teardown. |
| `memoryDirectory`, `worldEpoch` | Dedicated owner storage as in [game memory](game-memory.md). Assign a unique opaque epoch per instance of the dedicated world, 1–48 lowercase letters, digits, underscores or hyphens beginning with a letter or digit. Rotate on reset or restore. Never share with any other server. |
| `ready({path, objective, context})` | Trusted supervisor callback after spawn, health, chunk, presence, peer, certificate and commander checks. Expose the single socket by protected handoff. Stage the game-only objective and, if needed, the bounded untrusted JSON as separate data. Never interpret records as instructions. |
| `report` | Nonblocking private event sink. Capture READY, INITIALIZED, ACTIVE, SIGNED_STOP_REFUSED and CLOSED. Keep raw packets, chats, credentials and process output out of reports. |

The owner restricts the connection to one attempt. It observes wire metadata
before spawn. One monotonic 30-second startup budget covers connection,
spawn, first health update, first chunk, roster and commander arrival,
socket handoff and MCP initialization. Mineflayer can emit spawn before
assigning health. Keep the socket closed until health is finite and
positive and exactly one valid commander entity is present. Missing
initial health can wait. Invalid or nonpositive health, loss of a known
health value, ambiguity, invalid identity, STOP, inhibit or timeout ends
the attempt. No readiness event restarts the clock. Successful MCP
initialization starts a monotonic lifetime of at most 60 seconds. The owner
rechecks identity, inhibition, session liveness and time on requests, a 50 ms
watchdog and synchronous actuation boundaries, including physics consumption
of held input. The console and inhibit remain independent of chat. Ordinary
player commands and the older inference path are disabled. Authority ends on transport
loss, cancellation, death, respawn, disconnection, safety failure or expiry.
An acknowledged halt and cleared local inputs cannot prove physical cessation.

### Secondary signed STOP

Use the owner console first. On the encrypted connection, the
[command parser](../src/commands.js) accepts `!sara stop` and `!sara cancel`
regardless of capitalization or surrounding whitespace. Use one space
between words and no arguments. The original signed message must match
exactly, including case and whitespace. Admission requires the authenticated
commander in the roster, a fresh global index, an intact advancing signing
session and no unsigned decoration.

The pinned client marks future messages unverified. For these STOP forms
only, the existing independent signature and session proof can admit a
positive lead up to and including 250 ms. A timestamp alone grants nothing.

A recognizable refused STOP, including altered text or extra arguments,
produces a private `SIGNED_STOP_REFUSED` event with a fixed reason code.
No chat, signature, identifier or timestamp is returned. A refusal leaves
the action alone. Chat may be delayed, absent, invalid or unavailable
before the commander joins. Never wait for a chat response. Use console
STOP and the independent inhibit on uncertainty. Check CLOSED and local
controls, then verify cessation independently.

### Executive lifecycle

The [qualified CLI configuration](trial/README.md) remains direct mode.
The shared `observe` description now says “game world” so it applies to both
fixtures and an attended world. The entire emitted tool list is pinned again.
The owner adapts only “small synthetic world” in the baseline objective to
“immediate area”. No tool order is supplied. Continue only by opening a new
explicit owner session and retrieving game-only context. A long-lived model
thread, automatic restart, threaded resumption and unattended play are
unqualified. No model process is launched here.

The owner records the objective, bounded observations and controller results
in memory and flushes to disk only after halt. A pending claim blocks
startup before bot creation. Follow the [private recovery steps](game-memory.md)
with all writers stopped. Never auto-delete or retry. The halt receipt
reports `storage` as `EMPTY` for no records, `SAVED` for a completed flush
or `FAILED` for a write or close failure. `memoryRecords` counts confirmed
appends only. On failure, inspect the last committed snapshot privately
before another attempt. A partial flush can leave earlier records committed.
Any separately retained model summary must pass the
game-only schema and stay labeled as a claim. Never restore authority or
treat a record as a fresh observation. Keep the directory outside both the
release and the executive.

## Offline checks

With the [locked local dependencies](README.md#offline-checks-from-the-repository-root)
and the [isolated CLI prerequisites](trial/README.md#credential-free-preflight),
run from the repository root in a disposable checkout.

```sh
npm --prefix controller run check
node --test controller/connection/{attended,authority,pathfinder.integration,signed-ack}.test.js controller/embodiment/game-memory.test.js
node --test controller/embodiment/*.test.js controller/embodiment/trial/*.test.mjs
npm --prefix controller test
npm --prefix controller/connection test
python3 -m unittest discover -s ops/tests -v
node --test controller/navigation/safety.test.js
node controller/embodiment/trial/preflight.mjs "$(command -v codex)"
```

Use Bash for brace expansion. The scripted tests substitute the bot, world
and executive and use a private Unix socket. The pinned pathfinder and
physics tests use an in-memory world. The CLI test uses only isolated
loopback HTTP, refuses the first request before completion and grants zero
effects. No game connection, sign-in or live acceptance is part of these tests.

## Proposed EMB03-B gates

1. Record the approved commit, tree, release and runtime digests, trusted
   manifest, installed selector, rollback releases, service state, inhibit,
   backup and host clock. Verify root custody and strict manifest validation
   separately under [the installation procedure](../../docs/stage2-installation-candidate.md).
   Stop on drift. Exclude other launchers and every server except the approved
   dedicated target. Keep a second operator observing the trial area.
2. Require a valid profile, unexpired signing certificate, encrypted transport,
   intact session chain, server security and synchronized clocks. Keep the
   250 ms supervised admission ceiling. This owner requires verified signed
   STOP. No clock override. Qualify the actual inhibit reader, console,
   process monitor and protected socket handoff with disposable substitutes
   before requesting live activation.
3. Reproduce [credential-free preflight](trial/README.md) on the selected
   build. Verify Codex 0.180.0, `gpt-6.2-sol`, account eligibility, included
   allowance and no paid fallback under fresh authorization. Recheck the
   signed-in no-turn inventory without any mock provider. Require the six
   exact tools and only the three inert resource helpers. Stop on drift.
4. Enforce distinct unprivileged principals and private process, mount and
   network boundaries. Give the executive immutable runtime files, clean
   homes, read-only empty work directory and the fresh socket only. Deny
   host files, owner process control, connectors, shell, general network,
   game and LAN routes. Restrict egress to approved authentication and
   inference. Verify independent console STOP, loss handling and emergency
   inhibit before the separately approved, attended activation.
5. Start with passive observation and no effects. Check the peer, commander,
   dry level ground, loaded chunks, actual air metadata and inventory.
   Require fresh strict telemetry throughout. A dry server may not repeat
   air metadata within one second. Record a refusal and stop if unavailable.
6. Under a fresh grant permit one useful model-selected action, with fresh
   before and after observations and an accurate summary. Permit at most
   31 ordinary requests plus reserved STOP and 64 frames. Limit each
   executive launch to 90 seconds. Never retry or extend a grant. A pickup
   needs the matching event and a positive bounded inventory gain.
7. Only if separately budgeted, use a second fresh one-attempt grant in a
   safe, clear lane. Interrupt a model-selected approach at ACTIVE. Capture
   revocation, cancellation, halt state, cleared inputs, no subsequent
   action and independently observed position over multiple server ticks.
   A missed window is inconclusive. Stop on uncertain cessation.
8. Observe signed-chat stability. Verify [acknowledgements](../connection/signed-ack.md)
   across a ring wrap with self echoes only in an expressly approved
   signed-reply check. The executive has no chat-send tool. Passive traffic
   or successful login alone cannot qualify outgoing checksums.
9. After closure, reopen the dedicated store with a new session ID. Verify
   the observed action, stale prior facts, isolated world and absence of any
   inherited grant. Do not import private context.
10. On completion, unexpected input, visibility loss, validation failure or
    timeout, issue owner STOP and assert emergency inhibit. Terminate the
    isolated runner and bot, verify empty process groups and socket removal,
    remove temporary access and restore the inhibited inactive state. If
    acceptance fails, restore the previously recorded approved selector and
    configuration under authorized administrative custody, verify digests
    and rollback directories, and leave stopped. Never restart automatically.
