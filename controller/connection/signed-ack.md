# Last-seen acknowledgements for signed chat

The locked path is Mineflayer 4.39.0 → minecraft-protocol 1.68.0 →
minecraft-data 3.119.0, Java 1.21.11 (protocol 774). The adapter sends
ordinary `chat_message` replies. No slash commands are needed for this path.

In `minecraft-protocol/src/client/chat.js`, `getAcknowledgements` reads the
20-slot ring from its oldest slot. The signer uses that order.
`datatypes/checksums.js` iterates the backing array, which can give a
different order after wrap. For 256-byte synthetic signatures with only
the last byte set to 1 through 21, the unmodified packet carries **119**.
The selected list is 2 through 21 and its checksum is **75**.

[The wire adapter](chat-admission.js) changes iteration on that client's
ring only. It also suppresses consecutive duplicate signatures and keeps
the ring counters when an inline or packed `hide_message` removes a
pending entry. A hidden slot stays empty until overwritten. The pinned
signer, bitset writer, standalone count acknowledgement, signature
verification and 250 ms supervised clock bound remain in place.

## Reproduction and limits

Run `node --test signed-ack.test.js` here with Node 22.23.5 and the
locked dependencies. The offline fixture serializes and reads the
serverbound packet, checks its offset, bits and checksum against a linear
window, and verifies its RSA signature over the selected signatures.
The ordinary sequence through 20 distinct entries matches the unmodified
pin. A chat transcript alone cannot establish what was in the wire window
at a historical disconnect. That incident remains unconfirmed.

The protocol reference is the [Mojang 1.21.11 manifest](https://piston-meta.mojang.com/v1/packages/bda29aadf2d68522df61f4d69bd74fe17c32b354/1.21.11.json)
(client SHA-1 `ba2df812c2d12e0219c489c4cd9a5e1f0760f5bd`,
client mappings `031a68bebf55d824f66d6573d8c752f0e1bf232a`). Static
inspection of `LastSeenMessagesTracker.generateAndApplyUpdate` and
`LastSeenMessagesValidator.applyUpdate` confirms oldest-first selection.
`LastSeenMessages.computeChecksum` folds `MessageSignature.checksum`
values in that order, taking the low byte and replacing zero with one.
The [Paper 1.21.11 listener patch](https://github.com/PaperMC/Paper/blob/55000b168182ade302b22cdcd118e8d11547fb89/paper-server/patches/sources/net/minecraft/server/network/ServerGamePacketListenerImpl.java.patch#L1599-L1602)
shows the validation failure and disconnect path.

For a separately authorized attended check, verify signed replies before
and after the 20-entry boundary, including self echoes. Compare only
message counts, offsets, acknowledgement bits, checksum and validation
outcome. Keep chat text, identities, keys and signatures out of evidence.
Halt on any mismatch or disconnect. A clean offline fixture cannot prove
live stability.
