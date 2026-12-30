# SC-EMB02 · Free Will

An owner grants a small set of gameplay effects. A client chooses which to
attempt, in any order, based on current observations. The [controller](../src/controller.js)
and [movement adapter](../connection/movement.js) check safety and verify
effects against a [synthetic world](../connection/synthetic-world.js).
The [MVP roadmap](../../docs/mvp-roadmap.md) and its acceptance criteria
remain unchanged.

The [attended owner and EMB03-B plan](attended.md) describe the separately
gated live-adapter integration and [private game memory](game-memory.md).
The examples below remain synthetic.

## Offline checks from the repository root

Use Linux, Node 22.23.5 and npm 10.9.9. The first command replaces the
connection dependencies in a disposable checkout and may contact the
package registry. With a populated npm cache, add `--offline`.

```sh
(cd controller/connection && npm ci --ignore-scripts --no-bin-links --no-audit --no-fund)
node controller/embodiment/demo.js
node --test controller/embodiment/*.test.js controller/embodiment/trial/*.test.mjs
(cd controller && npm test)
```

The demo retains the scripted look and pickup regression. It prints five
tool results and the owner's final halt receipt. Expect an empty inventory,
verified orientation, a fresh view of one dropped log, verified pickup and
a final inventory containing one oak log. The transport tests start real
local relay subprocesses and use protocol-compatible mock clients. Their
three traces cover collection, adaptation to an absent item, and owner
interruption. No model or game login is used. The controller suite includes
the focused cases.

## One owner, one channel

```text
owner terminal  ─── STOP ──▶ owner process with world, grant and controller
                                  │
                          private Unix socket
                                  │
client  ◀── MCP stdio ──▶ standalone relay
```

For a manual mock-client check, keep the first terminal open. Use a fresh
directory name under a trusted private parent. The complete socket path
must fit in 103 UTF-8 bytes.

```sh
node controller/embodiment/owner.js present "${XDG_RUNTIME_DIR:?private runtime directory required}/game-a"
```

After READY, a mock client in a second terminal can launch the following
transport and send newline-delimited JSON on its stdin.

```sh
node controller/embodiment/relay.mjs "${XDG_RUNTIME_DIR:?private runtime directory required}/game-a/mcp.sock"
```

The owner creates the directory with mode 0700 and the socket with mode
0600. It refuses existing directories and closes the listener on first
accept. Socket access conveys the session capability. The relay only copies
bytes and never retries. The empty directory remains after closure.
Operating both programs under one user is suitable only for trusted mock
clients. See the [separate trial procedure](trial/README.md) for executive
isolation, the credential-free first-request check and the game-only objective.

The owner console writes bounded progress events to stderr. Type STOP
and Enter or use Ctrl-C. Any console input, stdin EOF or SIGTERM asks the
owner to stop. Owner STOP works before initialization, during a call and
after request exhaustion. CLOSED includes controller outcomes and the
synthetic controls check. A halt acknowledgement does not establish
physical cessation.

## Authority

- The owner constructs `openSimulation({actions, budget, ttlMs, scenario})`.
  The channel cannot grant, extend, reset or transfer authority by RPC.
  Startup allows 30 seconds to negotiate. A valid initialize starts one
  lifetime of at most 60 seconds. Delaying the initialized notification
  or repeating initialization cannot extend either deadline.
- The ordinary scenarios grant look, approach and nearest-drop collection
  with a total budget of three attempts. The `present` fixture has a drop,
  `absent` has none, and `interrupt` holds each effect for three seconds.
  The `inventory` preflight has zero effect authority. Continuous follow
  remains confined to a separate explicit in-memory regression grant.
- Each authorized effect checks fresh observations and strict navigation,
  then consumes one attempt synchronously before dispatch. An active
  call rejects competing actions without a queue. A missing drop returns
  a failed, recoverable `NO_DROPPED_ITEM` result and consumes an attempt.
  Other execution failures, missing state, unsafe navigation, cancellation,
  expiry, death, respawn and disconnect end authority.
- The fixture uses a one-time binding by object identity and rejects
  player envelopes. No RPC field can designate a player or game target.
  Signed chat, confirmation, host inhibit and emergency controls are
  unchanged. The final expiry guard is specific to the synthetic fixture.
  A live adapter would need its own guard before any live use.

## MCP contract

Use [stdio framing](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[initialization](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
and [tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
with JSON-RPC 2.0. The server negotiates 2025-06-18 or 2025-11-25 and
offers the latter on a version mismatch. Client capabilities, client
information extensions and protocol metadata confer no authority. Send
`notifications/initialized` before discovery or calls. Ping is supported.

Each request occupies one line of at most 8,192 bytes. Invalid UTF-8,
an overlong line or more than 64 frames including notifications closes
the connection. IDs are single-use integers from 0 to 2147483647 or
tokens of up to 32 letters, digits, dots, hyphens or underscores. There
are 31 ordinary requests and a reserved STOP request. Tool arguments
are empty objects. Protocol errors and failed tool results are distinct.

| Tool | Observed result or effect |
| --- | --- |
| `observe` | Health, registry inventory counts, up to 16 local entities, partial-view flag, commander distance and orientation |
| `status` | Health, allowed actions and remaining attempts |
| `look_at_commander` | Within 32 blocks, identity and facing rechecked after turning |
| `come_to_commander` | Within 32 blocks, verified arrival within 2.5 blocks of the snapshot destination |
| `collect_nearest_drop` | Commander, item and travel bounded to 8 blocks. Requires the matching pickup event and a positive inventory gain no larger than the drop |
| `stop` | Revoke the session and request a halt |

A matching `notifications/cancelled` revokes authority immediately and
suppresses the cancelled response even if the reason or metadata is malformed.
Duplicate members remain invalid. Relay termination, client EOF and
socket loss fail closed. Controller halt and settlement run concurrently
with limits of one and five seconds respectively. The owner bounds
socket drain to 250 ms. No free-form chat, coordinates, raw packets,
names, NBT, shell or filesystem tools cross the gameplay interface.
Synthetic routes and telemetry establish no live compatibility.
