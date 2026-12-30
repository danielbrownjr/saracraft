# SC-EMB01 offline gameplay loop

This is a synthetic exercise of the [controller](../src/controller.js) and
[movement adapter](../connection/movement.js). A scripted Sara client sees
only a game objective, short behavioral guidance and the results of this
turn. No model runs. The [MVP roadmap](../../docs/mvp-roadmap.md) and its
acceptance criteria are unchanged.

## Run from the repository root

Use Node 22.23.5 and npm 10.9.9. Prepare the existing locked connection
dependencies in a disposable checkout. This step may contact the package
registry and replaces that checkout's connection node_modules.

```sh
(cd controller/connection && npm ci --ignore-scripts --no-bin-links --no-audit --no-fund)
node controller/embodiment/demo.js
node --test controller/embodiment/*.test.js
(cd controller && npm test)
```

After setup, the demo and tests run offline. The demo prints the game-only
context, five tool results and the owner's final halt result. Expect an
empty inventory, verified orientation, a fresh view of one dropped oak log,
verified pickup, then an inventory containing one oak log. A failed trace
or failed halt sets a nonzero exit status. The full controller suite
includes the focused tests. There is no game login, listening socket,
credential setup, background service or saved agent memory.

## Authority and data flow

1. The owner calls `openSimulation({actions, ttlMs})` with an ordered grant
   for zero to three effects and a lifetime of 1–60,000 ms. Follow can only
   be last. An empty list permits observation and STOP. The simulation
   constructs its own [fixture](../connection/synthetic-world.js).
2. Only the private `exchange` function goes to the scripted client.
   Possession of that channel conveys the limited grant. The agent cannot
   set its identity, target, deadline, order or budget through RPC. The
   owner retains the world, event log, abort signal and independent
   `stop()`, `inhibit()` and `revoke()` controls.
3. The fixture registers a one-time binding by object identity. Its nil
   UUID is just a synthetic target selector. The dedicated controller
   rejects player envelopes. Ordinary connections cannot enable this path
   through controller options. Signed chat, authenticated confirmation,
   host inhibit and emergency controls keep their existing behavior.
4. The server checks fresh observations and strict navigation before
   consuming the next authorized effect. Calls cannot queue behind an
   action. The controller verifies the outcome under its existing timeouts
   and cancellation rules. The server takes a fresh observation after
   completion. Failed verification, unavailable state, expiry, interruption,
   death, respawn or disconnect ends authority. Restart requires a new grant.
5. STOP can interrupt a pending call without an observation or remaining
   action budget. Owner STOP also works before initialization or after
   request exhaustion. Acknowledgement describes adapter settlement and
   halt acknowledgement only. Physical cessation remains unverified.

## Private MCP subset

[Lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
and [tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
use JSON-RPC 2.0 over a custom in-memory transport. Send one UTF-8 frame
of at most 2,048 bytes per exchange. Negotiate version 2025-11-25 with
empty client capabilities, send `notifications/initialized`, then use
`tools/list` and `tools/call`. Ping is supported. IDs are single-use,
with 31 ordinary requests and a final slot reserved for STOP. Tool inputs
are empty objects. The response includes structured content and a text
copy. Invalid RPCs and failed gameplay actions are distinct.

| Tool | Effect or observed evidence |
| --- | --- |
| `observe` | Health, registry inventory counts, up to 16 local entities, partial-view flag, commander distance and orientation |
| `status` | Health and remaining authorized effects |
| `look_at_commander` | Within 32 blocks, identity and facing rechecked after turning |
| `come_to_commander` | Within 32 blocks, verified arrival within 2.5 blocks of the snapshot destination |
| `collect_nearest_drop` | Commander, item and travel bounded to 8 blocks. Requires the matching pickup event and a positive inventory gain no larger than the drop |
| `follow_commander` | Continuous until interrupted or timed out. No finite completion claim |
| `stop` | Revoke the session and request the controller halt |

No free-form chat, coordinates, raw packets, player names, NBT, shell,
filesystem, admin, crafting or general-purpose tools are exposed.
The client is trusted scripted code in the same process. This interface
does not sandbox arbitrary JavaScript. The fixture substitutes a deterministic
route, telemetry and world events. Real path search, signed-chat compatibility,
model behavior and live gameplay require separate evidence. No live entry
point, model integration or launch option is supplied.
