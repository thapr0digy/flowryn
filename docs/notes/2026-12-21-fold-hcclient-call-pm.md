# One socket request for the hc and Herdr clients

- Status: done
- Open: `src/transport/unix.ts` (the daemon client) is a third, older copy with split connect and reply deadlines and its own codes; folding it is its own task

The weekly maintainability scout (maintainability-drift-fl-k3) found that the hc client (docs/notes/2026-12-14-hc-backend-s5.md) copied the Herdr client's one-shot socket request: deadline, line buffer, `finish`, the connect and close error mapping, and `jsonObject`.

`src/runtime/line-request.ts` now holds them once. `lineRequest(socketPath, frame, { method, label, timeoutMs, makeError, accept })` connects, writes `frame` as one JSON line, and hands each reply line to `accept`, which returns `{ result }`, `{ error }` or `null` to read the next line. The socket rules live there: one deadline (`timeout`), the 8 MiB cap (`protocol`), `unreachable` before connect and `protocol` after it. The protocol stays in each client's `accept`: hc's JSON-RPC envelope, id check and `rpcError`; Herdr's first-line reply and `herdrError`. `MAX_LINE` and `jsonObject` are exported for both `subscribe` streams, which stay separate (their handshake, heartbeat and seq rules differ more than they match).

Method refusals still run in each client before `lineRequest`, so no byte is sent for a refused method. Codes and messages are unchanged, with one fix: a Herdr reply line that is JSON but not an object now rejects `protocol` ("Herdr <method> reply is not a JSON object"). Before, `null` threw inside the data handler after the request was marked settled, so the call hung forever; a number or an array resolved `{}`. A reply that is not JSON at all carries the same message (it said "is not JSON"). A truthy `error` still rejects as before, even when it is not an object (code `error`, "Herdr <method> failed"); a non-string `error.code` now reads as `error` instead of passing through, as the subscription path already did.

Tests: `test/unit/line-request.test.ts` (the frame on the wire, reading on across split chunks, `accept`'s error, the deadline, the cap, a missing socket and a peer that closes after connect, `jsonObject`), and in `test/unit/runtime.test.ts` a Herdr `null` reply and a truthy `error` that is not an object.
