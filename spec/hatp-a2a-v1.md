# HATP over A2A, v1

**Status:** Working draft, since 0.4.0. Extension of [A2A 1.0](https://a2a-protocol.org/latest/specification/).
**Extension URI:** `https://github.com/probita-ai/hatp/blob/main/spec/hatp-a2a-v1.md`

This binding carries `hatp/*` requests between organisations, where neither side can open an MCP session to the other's servers. A coordinator can enlist a participant or a Human Gateway of another organisation, and an agent can submit a plan to another organisation's coordinator. The methods, their parameters and their results are those of [HATP v0.1](hatp-v0.1.md) (written § below); this document says only how they travel. The key words are used as in §1.3.

## 1. Agent Card

An endpoint declares the extension in its A2A Agent Card, served at `/.well-known/agent-card.json` or wherever its organisation's discovery document says (§4.5, `a2a`):

```json
{
  "name": "Acme Human Gateway",
  "description": "Asks Acme's people for approvals.",
  "version": "1.0.0",
  "supportedInterfaces": [
    { "url": "https://gateway.acme.com/a2a", "protocolBinding": "JSONRPC", "protocolVersion": "1.0" }
  ],
  "capabilities": {
    "streaming": false,
    "pushNotifications": false,
    "extensions": [{
      "uri": "https://github.com/probita-ai/hatp/blob/main/spec/hatp-a2a-v1.md",
      "required": true,
      "params": {
        "id": "mcp://gateway.acme.com/hatp",
        "version": "0.1",
        "roles": ["human-gateway", "directory"],
        "keys": [{ "kid": "mcp://gateway.acme.com/hatp#key-1", "kty": "OKP", "crv": "Ed25519", "x": "…" }]
      }
    }]
  },
  "defaultInputModes": ["application/json"],
  "defaultOutputModes": ["application/json"],
  "skills": [{ "id": "hatp-human-gateway", "name": "HATP human-gateway", "description": "…", "tags": ["hatp"] }]
}
```

- `id` is what plans call this endpoint: a participant URI or an `agent://` id. The URI scheme names a participant, not a transport, so an endpoint reached over A2A may have an `mcp://` id.
- `roles` are `participant`, `human-gateway`, `directory`, `coordinator` and `calls`.
- Every `kid` in `keys` MUST start with `id` and `#`.
- A client MUST refuse a card whose `id` isn't the one it was told to expect.
- The keys in a card are the endpoint's own claim. A client dealing with another organisation SHOULD use the keys that organisation's discovery document gives for the endpoint (§4.5, `keys`) in place of them.

Both URLs MUST be `https`. A client MUST NOT follow redirects.

## 2. Requests

Each `hatp/*` request is one A2A `SendMessage` with one data part:

```http
POST /a2a
A2A-Version: 1.0
A2A-Extensions: https://github.com/probita-ai/hatp/blob/main/spec/hatp-a2a-v1.md
```

```json
{ "jsonrpc": "2.0", "id": "1", "method": "SendMessage", "params": { "message": {
    "messageId": "0b8a…", "role": "ROLE_USER",
    "extensions": ["https://github.com/probita-ai/hatp/blob/main/spec/hatp-a2a-v1.md"],
    "parts": [{ "mediaType": "application/json", "data": { "hatp": {
        "method": "hatp/txn/prepare",
        "params": { "txnId": "…", "branchId": "approval:finance", "planDigest": "sha256:…", "plan": { … }, "leaseSeconds": 900 },
        "proof": { "type": "hatp.request", … }
    } } }]
} } }
```

- `proof` is the caller proof of §4.6, over exactly `method` and `params`, with the endpoint's `id` as audience. The server MUST check it before it acts on the request. Each attempt needs a new one.
- The A2A message id plays no part in idempotency. Retries are safe because HATP's methods are idempotent on `txnId` and `branchId` (§7).
- A server SHOULD limit the size of a request (the reference SDK: 1 MiB, then HTTP 413).

## 3. Answers

Every method except `hatp/txn/begin` is answered with an A2A Message holding one data part, either

```json
{ "hatp": { "result": { "vote": "pending", "pollAfterSeconds": 30 } } }
```

or

```json
{ "hatp": { "error": { "code": "AUTHORITY_INSUFFICIENT", "message": "…" } } }
```

with a code from §10.1.

**Only such an answer says anything about the effect.** An HTTP error, an A2A or JSON-RPC error, a timeout, or a message without an `hatp` member is *no answer*. After a `commit` of a `final` step the transaction is then in doubt (§5.3), and a client MUST NOT read it as a failure. A server whose handler fails in a way it can't account for MUST answer with JSON-RPC error `-32603`, not an HATP error.

**Humans take longer than HTTP requests.** A Human Gateway over A2A MUST vote `pending` (§7.1) rather than hold a request open, and coordinators poll `hatp/txn/status`.

## 4. Submitting a plan: A2A tasks

`hatp/txn/begin` (§7.8) is answered with an A2A Task, so an A2A client that knows nothing else of HATP can follow it:

| Transaction state | Task state |
|---|---|
| `COMMITTED` | `TASK_STATE_COMPLETED` |
| `ABORTED`, `NEEDS_ATTENTION`, or the coordinator could not run it | `TASK_STATE_FAILED` |
| any other | `TASK_STATE_WORKING` |

- `metadata`, under the extension URI, holds `txnId`, `planDigest`, `state` and, if there is one, `error`. `NEEDS_ATTENTION` is not a clean failure: read `state`.
- Once the transaction has ended, the artifact `record` holds the signed Transaction Record (§8.5) as one data part. The initiator SHOULD verify it with keys it trusts.
- The task can be followed with `hatp/txn/status` (`{ "txnId" }`) or with A2A's `GetTask`. `GetTask` has no room for a proof in its parameters, so the proof travels in the header `hatp-caller-proof`: base64url of the caller proof's JSON, with method `GetTask` and `params` as sent.
- A task of another agent, a task that doesn't exist and a request without a valid proof all get `-32001`, so nobody learns which transactions exist.
- `CancelTask` answers `-32002`. A transaction ends by its deadline or by a vote, not from outside.

## 5. A2A errors

| Code | When |
|---|---|
| `-32700`, `-32600`, `-32601` | Not JSON; not JSON-RPC 2.0; no such method |
| `-32602` | The message isn't one data part with `hatp.method` and `hatp.params` |
| `-32603` | The server failed without knowing the outcome |
| `-32001` | No such task, or not the caller's |
| `-32002` | A task can't be cancelled |
| `-32004` | Streaming, listing and subscribing aren't supported |
| `-32008` | The request doesn't activate this extension |
| `-32009` | The request isn't A2A 1.0 |

## 6. Limits of v1

- JSON-RPC over HTTPS only; no gRPC or HTTP+JSON interface, no streaming, no push notifications.
- A late decision (§6.5, [hatp-asks.md](hatp-asks.md) §8.1) isn't pushed to the coordinator. It is still recorded at the gateway.
- `hatp/ask/*`, `hatp/journal/*` and `hatp/lock/*` have no A2A binding yet.

A change that breaks this document gets a new extension URI.
