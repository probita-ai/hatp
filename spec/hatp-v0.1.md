# HATP: Human-Agent Transaction Protocol — v0.1 (Draft)

**Status:** Working draft. Not stable. Breaking changes expected.
**Date:** 2026-10-25
**Scope of this version:** Discovery, Transactions, Evidence. Asks, the Journal, the A2A binding and live sessions have their own documents: [hatp-asks.md](hatp-asks.md), [hatp-journal.md](hatp-journal.md), [hatp-a2a-v1.md](hatp-a2a-v1.md) and [hatp-calls.md](hatp-calls.md).
**Name:** HATP stands for Human-Agent Transaction Protocol.

---

## 1. Introduction

MCP connects agents to tools. A2A connects agents to agents. Neither defines how an agent:

1. **finds the right human** for a decision by role, skill, authority, and availability;
2. **performs a multi-step action atomically** across several independent tool servers; or
3. **makes a human's approval part of that atomic action**, with proof of exactly what was approved.

HATP defines these three things as small, composable layers:

| Layer | Question it answers | Section |
|---|---|---|
| Discovery | *Who* can do or approve this, right now? | §4 |
| Transactions | How do we do *all of it or none of it*, including human votes? | §5–§7 |
| Evidence | Who agreed to *exactly what*, and can anyone verify it later? | §8 |

The central idea: **a human approval is a vote in a two-phase commit.** A transaction such as *"book flight + hotel, charge the card, but only if a finance approver agrees within 15 minutes"* either fully happens or leaves no effect.

### 1.1 Design goals

- **Incremental adoption.** Ships first as an MCP extension (§9). An existing MCP tool server becomes an HATP participant by implementing three to five extra methods.
- **Honest guarantees.** Each participant declares what it can actually guarantee (§5.2). The coordinator orders work so the guarantee of the whole transaction is as strong as possible, and reports when it is not.
- **Verifiable without trusting the coordinator.** Every vote, approval, and outcome is signed over a canonical digest of the plan (§8).
- **Humans are first-class, not a UI afterthought.** Humans have cards, authority limits, workloads, SLAs, and delegates (§4).

### 1.2 Non-goals for v0.1

Payments (see AP2), agent identity issuance (see IETF agent identity drafts; §4.6 only checks identities an organisation vouches for), memory portability, and serializable isolation across participants.

### 1.3 Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT, MAY are to be interpreted as in RFC 2119 / RFC 8174. All messages are JSON-RPC 2.0. Timestamps are RFC 3339 UTC strings. Durations are integer seconds. JSON Schemas for all types are in [`schemas/hatp.schema.json`](schemas/hatp.schema.json).

---

## 2. Terminology

| Term | Definition |
|---|---|
| **Initiator** | The agent (acting for a principal) that asks a coordinator to run a transaction. |
| **Coordinator** | Drives the transaction state machine, keeps the durable log, and produces the Transaction Record. |
| **Participant** | Any party enlisted in a transaction. Either a **resource participant** (a tool server) or a **human participant** (reached through a Human Gateway). |
| **Branch** | One participant's part of a transaction, identified by `branchId`. |
| **Human Gateway** | A service that represents humans as participants: resolves addresses, delivers asks, authenticates the human, and returns signed approvals. |
| **Directory** | Serves Human Cards and Agent Cards and resolves addresses to candidates. Often co-located with a Human Gateway. |
| **Plan** | The complete, immutable description of a transaction: participants, operations, arguments, amounts, deadlines. |
| **Plan digest** | SHA-256 over the canonical JSON of the Plan (§8.1). Everything signed in HATP refers to it. |
| **Hold** | A temporary reservation that guarantees a later commit will succeed (seat hold, funds authorization). |
| **Lease** | The expiry time of a hold or lock. After expiry the participant MAY release it. |
| **Horizon** | The latest time a participant will honor a hold, renewals included. A lease can be renewed up to the horizon, never past it. |
| **Tier** | What a participant can guarantee: `hold`, `compensate`, or `final` (§5.2). |

---

## 3. Architecture overview

```
        ┌───────────┐  begin(plan)   ┌──────────────┐
        │ Initiator │──────────────▶│  Coordinator │──── durable log
        │  (agent)  │◀── record ─────│              │
        └───────────┘                └──────┬───────┘
                                            │ hatp/txn/* (JSON-RPC, e.g. over MCP)
             ┌───────────────┬──────────────┼───────────────┬─────────────────┐
             ▼               ▼              ▼               ▼                 ▼
       Airline MCP      Hotel MCP     Calendar MCP     Payments MCP     Human Gateway
       tier: hold       tier: hold    tier: compensate tier: final      (resolves
                                                                         human://…,
                                                                         asks, signs)
```

---

## 4. Discovery layer

### 4.1 Addresses

HATP defines two URI schemes. They identify parties; they are not network locations. A Directory resolves them; an agent finds an organisation's Directory from its discovery document (§4.5).

```
human://{org}/{local}                      a specific person          human://acme.com/alice
human://{org}/role/{role}                  anyone holding a role      human://acme.com/role/finance-approver
human://{org}/pool/{pool}                  a named group              human://acme.com/pool/security-leads
agent://{org}/{name}                       a specific agent           agent://acme.com/travel-bot
```

Query parameters refine role and pool addresses:

| Parameter | Meaning | Example |
|---|---|---|
| `skill` | Required skill (repeatable) | `?skill=sox-controls` |
| `quorum` | `M-of-N` distinct humans required | `?quorum=2-of-3` |
| `exclude` | Person who MUST NOT be selected (repeatable) | `?exclude=human://acme.com/alice` |

The initiator SHOULD include `exclude` for itself and for its own principal when separation of duties applies. A Human Gateway MUST enforce organisational separation-of-duty policy regardless of what the initiator sends.

### 4.2 Human Card

A Human Card describes what a person can decide and how to reach them, **without exposing contact details to agents**.

```json
{
  "id": "human://acme.com/bob",
  "displayName": "Bob Chen",
  "org": "acme.com",
  "roles": ["finance-approver"],
  "skills": ["travel-policy", "sox-controls"],
  "authority": [
    { "action": "approve.spend", "maxAmount": { "value": 10000, "currency": "USD" } }
  ],
  "channels": ["slack", "sms", "voice"],
  "availability": { "timezone": "America/New_York", "status": "available", "hours": "Mo-Fr 09:00-18:00" },
  "sla": { "ackSeconds": 300, "decideSeconds": 900 },
  "capacity": { "maxOpen": 10, "open": 2 },
  "delegates": ["human://acme.com/carol"],
  "keys": [
    { "kid": "human://acme.com/bob#passkey-2026", "use": "webauthn", "kty": "EC", "crv": "P-256", "alg": "ES256",
      "x": "…", "y": "…", "credentialId": "…", "rpId": "acme.com" }
  ],
  "issuer": "https://directory.acme.com",
  "signature": { "alg": "Ed25519", "kid": "acme-directory-1", "sig": "…" }
}
```

Requirements:

- `channels` lists channel **types** only. Addresses (phone numbers, Slack IDs) MUST stay inside the Human Gateway.
- `capacity.open` and `availability.status` MAY be coarse (rounded or bucketed) to protect privacy. A Directory MAY omit them from cards returned to agents outside the organisation.
- Cards MUST be signed by their `issuer` (§8.2). Consumers MUST reject cards whose signature does not verify against the issuer's published keys.
- `authority` entries are evaluated by the Human Gateway, not by the agent. They are published so agents can choose sensible targets, not as a security boundary.
- `keys` holds the human's public keys. A key with `"use": "webauthn"` is a passkey the human approves with (§8.4): its public key as a JWK (P-256/ES256 or Ed25519/EdDSA), its base64url `credentialId`, and the WebAuthn relying party `rpId` it is registered for. The issuer adds a passkey to the card when the human enrols it, so the card's signature vouches that the key belongs to that person.

### 4.3 Agent Card

HATP reuses the A2A Agent Card and adds one optional field:

```json
{ "hatp": { "version": "0.1", "roles": ["participant"], "tiers": ["hold"], "keys": [ … ] } }
```

### 4.4 `hatp/directory/resolve`

Request:

```json
{
  "jsonrpc": "2.0", "id": 1, "method": "hatp/directory/resolve",
  "params": {
    "address": "human://acme.com/role/finance-approver?quorum=1-of-1&exclude=human://acme.com/dana",
    "requirement": { "action": "approve.spend", "amount": { "value": 2140, "currency": "USD" } },
    "urgency": "normal",
    "deadline": "2026-10-25T18:15:00Z"
  }
}
```

Result: a ranked candidate list.

```json
{
  "candidates": [
    { "id": "human://acme.com/bob",   "score": 0.92, "reasons": ["available", "authority-ok", "load 2/10"] },
    { "id": "human://acme.com/alice", "score": 0.40, "reasons": ["authority-ok", "load 9/10"] }
  ],
  "quorum": { "required": 1, "of": 2 }
}
```

Ranking rules:

1. A candidate MUST NOT be returned unless their authority covers `requirement` and they are not excluded.
2. Among eligible candidates the Directory SHOULD rank by: availability within the deadline, remaining capacity, then expected decision time (from `sla`).
3. If fewer eligible candidates exist than `quorum.required`, the Directory MUST return error `QUORUM_UNREACHABLE` (§10).

`requirement` is written by the initiator, so at prepare the Human Gateway does not rely on it (§6.3). Resolution is advisory. The Human Gateway performs the final selection at prepare time (§6.3) and MAY choose differently if the situation changed.

### 4.5 Organisation discovery: `/.well-known/human-card.json`

An organisation that has humans reachable over HATP SHOULD serve a discovery document at

```
https://{org}/.well-known/human-card.json
```

where `{org}` is the organisation part of its `human://` addresses. It tells an agent where that organisation's Directory and Human Gateway are, and which keys sign its Human Cards. It plays the role A2A's `/.well-known/agent-card.json` plays for one agent, at the level of an organisation: it describes no individual person.

```json
{
  "hatp": "0.1",
  "org": "acme.com",
  "issuers": [
    { "id": "https://directory.acme.com",
      "keys": [{ "kid": "https://directory.acme.com#2026-1", "kty": "OKP", "crv": "Ed25519", "x": "…" }] }
  ],
  "directory": { "participant": "mcp://gateway.acme.com/hatp", "mcp": "https://gateway.acme.com/mcp" },
  "gateway":   { "participant": "mcp://gateway.acme.com/hatp", "mcp": "https://gateway.acme.com/mcp",
                 "a2a": "https://gateway.acme.com/.well-known/agent-card.json",
                 "keys": [{ "kid": "mcp://gateway.acme.com/hatp#key-1", "kty": "OKP", "crv": "Ed25519", "x": "…" }] },
  "agents": [
    { "id": "agent://acme.com/coordinator", "roles": ["coordinator"],
      "keys": [{ "kid": "agent://acme.com/coordinator#key-1", "kty": "OKP", "crv": "Ed25519", "x": "…" }] }
  ]
}
```

| Field | Meaning |
|---|---|
| `org` | The organisation. MUST equal the host the document was fetched from. |
| `issuers` | Who may sign this organisation's Human Cards (§4.2), with their Ed25519 public keys. At least one. |
| `directory` | Optional. Serves `hatp/directory/resolve` (§4.4): `participant` is its URI, `mcp` where to open an MCP session (§9). |
| `gateway` | Optional. The Human Gateway a coordinator sends this organisation's approval groups to (§6.3). |
| `a2a`, `keys` (of either) | Optional. Its A2A Agent Card ([hatp-a2a-v1.md](hatp-a2a-v1.md)), and its signing keys. Where `keys` is given, consumers MUST verify the endpoint's signatures against it, not against keys the endpoint advertises itself. |
| `agents` | Optional. The agents that act for this organisation towards others, with their keys (§4.6). `roles` holds `coordinator` (may drive transactions) and `initiator` (may submit plans to another organisation's coordinator). |

Requirements:

- The document MUST be served over HTTPS from `{org}` itself; consumers MUST NOT follow redirects to another host and MUST reject a document whose `org` differs from the host. Trust in the document is trust in whoever controls the domain, as with any `/.well-known` resource.
- Consumers MUST verify Human Cards for `{org}` only against keys listed in `issuers`, or keys pinned out of band.
- The document MUST NOT contain people, contact details, or workload. Those stay in the Directory and the Gateway (§4.2).
- Publishers SHOULD set `Cache-Control`; consumers SHOULD honour it and re-fetch when a card's `kid` is unknown, so keys can rotate.
- Every agent in `agents` MUST be in `{org}`'s own `agent://` namespace, and every `kid` in its owner's. Consumers MUST reject a document that vouches for anyone else's.

### 4.6 Trust across organisations

A Human Gateway that takes requests from any coordinator lets strangers ring its people. Within one organisation the transport usually settles who is calling. Between organisations two questions remain: is this really who it says, and may they do this here? HATP answers the first with **signed agent identities** and the second with the receiver's own list.

**The caller proof.** Each request carries one, signed by the calling agent:

```json
{ "type": "hatp.request", "method": "hatp/txn/prepare", "audience": "mcp://gateway.acme.com/hatp",
  "paramsDigest": "sha256:…", "caller": "agent://travel.example/coordinator",
  "issuedAt": "2026-10-25T18:00:00Z", "expiresAt": "2026-10-25T18:02:00Z", "nonce": "…",
  "signature": { "alg": "Ed25519", "kid": "agent://travel.example/coordinator#key-1", "sig": "…" } }
```

`paramsDigest` is SHA-256 over the JCS of the request's parameters as sent, without the proof. Over MCP the proof travels in `_meta["hatp/caller"]` (§9), over A2A beside the parameters ([hatp-a2a-v1.md](hatp-a2a-v1.md) §2).

**Who it is.** A receiver that serves other organisations MUST, before acting on a request:

1. refuse a caller whose organisation it hasn't listed as a partner. It MUST NOT fetch anything from an unlisted domain;
2. check that the proof names this method, these parameters and itself as `audience`, that it is current (RECOMMENDED: valid for at most 5 minutes, 60 s of clock difference allowed), and that its nonce wasn't used before;
3. take the caller's keys from the discovery document of the caller's own domain (§4.5), or a pinned copy, and verify the signature under §8.2. If the document can't be fetched, the request is refused;
4. check that the document gives the agent the role the request needs: `initiator` to submit a plan (`hatp/txn/begin`, `hatp/call/upgrade`) or follow one, `coordinator` for every other `hatp/txn/*`.

A cached document is also how late a revoked key is noticed, so receivers SHOULD NOT cache one for more than a few minutes (the reference SDK: 5).

**What it may do.** The receiver's list MAY limit each partner to certain agents, to certain actions its humans can be asked to approve (`requirement.action`), and to a largest total per currency, tolerance included, for one plan. A currency without a limit is then refused. Past a limit the answer is `AUTHORITY_INSUFFICIENT`. These limits come on top of the humans' own authority (§6.3) and never widen it. They apply to the amounts a plan declares; that a plan declares its real cost is for participants to check (§7.1).

**Whose transaction it is.** The first request that carries a transaction's Plan binds the transaction to the caller's organisation. After that:

- a request about it from any other organisation is refused, even with the right `txnId` and digest;
- any coordinator of the same organisation may take over (§6.1);
- a `decisionRecord` (§7.3) MUST verify as signed by a coordinator of that organisation;
- a `commit` for a transaction the receiver doesn't know is refused, never adopted. The binding SHOULD be as durable as the participant's own state.

**What the human sees.** A Human Gateway MUST show the approver the verified coordinator when its organisation isn't their own, and mark `initiator` and `onBehalfOf` as unverified when they belong to another organisation than the coordinator: they are then only its word. The gateway's prepare receipt names the coordinator (§8.3).

**In the other direction**, a coordinator knows a foreign gateway or participant by the `keys` in its organisation's discovery document (§4.5).

A refused request gets `CALLER_UNTRUSTED`. It says nothing about earlier attempts (§5.3). Mutual TLS or a future IETF agent identity can be used underneath, but neither replaces the proof: they authenticate a connection, and the proof a single request.

---

## 5. Transactions: model

### 5.1 The Plan

The initiator submits a Plan. Once the coordinator accepts it, the Plan is immutable; its digest identifies what everyone votes on.

```json
{
  "hatp": "0.1",
  "txnId": "txn_01JB8Z…",
  "initiator": "agent://acme.com/travel-bot",
  "onBehalfOf": "human://acme.com/dana",
  "purpose": "Customer visit, Boston, Nov 3–5",
  "deadline": "2026-10-25T18:30:00Z",
  "prepareOrder": "parallel",
  "branches": [
    { "branchId": "flight", "participant": "mcp://airline.example/hatp", "tier": "hold",
      "operation": { "tool": "book_seat", "arguments": { "flight": "UA 1520", "date": "2026-11-03", "seat": "14C" } },
      "amount": { "value": 412, "currency": "USD" } },
    { "branchId": "hotel", "participant": "mcp://hotels.example/hatp", "tier": "hold",
      "operation": { "tool": "reserve_room", "arguments": { "hotel": "HBOS-22", "nights": 2 } },
      "amount": { "value": 588, "currency": "USD" } },
    { "branchId": "calendar", "participant": "mcp://calendar.acme.com/hatp", "tier": "compensate",
      "operation": { "tool": "create_event", "arguments": { "title": "Boston trip", "start": "2026-11-03" } } },
    { "branchId": "charge", "participant": "mcp://payments.acme.com/hatp", "tier": "final",
      "operation": { "tool": "charge_card", "arguments": { "card": "corp-dana" } },
      "settles": ["flight", "hotel"] }
  ],
  "approvals": [
    { "groupId": "finance", "address": "human://acme.com/role/finance-approver?exclude=human://acme.com/dana",
      "quorum": { "required": 1 },
      "requirement": { "action": "approve.spend", "amount": { "value": 1000, "currency": "USD" } },
      "decideBy": "2026-10-25T18:15:00Z", "assurance": "human-signed" }
  ],
  "tolerance": { "amountPercent": 2 }
}
```

Rules:

- `txnId` MUST be globally unique (ULID or UUIDv7 RECOMMENDED).
- `operation.tool` and `operation.arguments` SHOULD match an MCP tool the participant exposes, so existing tool schemas validate arguments.
- A Plan MUST contain **at most one** `final`-tier branch (§5.3), unless it sets `"allowMultipleFinal": true` and has at least one approval group. A coordinator MUST reject any other Plan with more than one, with `PLAN_INVALID`, and a Human Gateway MUST vote `no` with `PLAN_INVALID` on it without relying on the coordinator having checked.
- Every `amount`, including `requirement.amount`, MUST be a finite number of zero or more, and `tolerance.amountPercent` MUST NOT be negative. A negative amount would offset a real cost in the totals, and a negative tolerance would shrink them. A coordinator MUST reject such a Plan with `PLAN_INVALID`, and a Human Gateway MUST vote `no` with `PLAN_INVALID` without relying on the coordinator having checked. Money coming back is a separate transaction, never a credit against a cost in the same Plan.
- Sums MUST NOT differ because of binary rounding: $412.10 and $588.20 total exactly $1000.30. An implementation using floating point normalises totals to 15 significant digits before comparing them.
- An amount is stated once, on the branch where the cost arises, so the plan's total per currency is the sum of its branches' `amount`s. A branch that moves money MUST state `amount`, unless it pays for other branches: then it names them in `settles`, like `charge` above, and states no `amount` of its own. Its planned amount is the sum of the branches it settles. A coordinator MUST reject with `PLAN_INVALID` a Plan where a settled branch is missing or has no `amount`, a branch is settled twice, the settled branches differ in currency, or a settling branch states `amount`.
- `approvals` groups are expanded by the coordinator into human branches at prepare time (§6.3). A group's `assurance` (default `gateway-attested`) is the least an approval needs to count toward its quorum (§8.4).
- `escalation.leadSeconds` is how long a human needs to resolve a `final` step left in doubt (§5.3). If the Plan omits it, the coordinator MAY write its own default into the Plan before computing the digest, so the signed plan records it.
- `holds` and `escalation.escalateBy` are written by the coordinator in `holds-first` mode (§5.4). A coordinator MUST reject a submitted Plan that already contains either, with `PLAN_INVALID`.
- `recoveryOf` names the `txnId` of a transaction this one recovers from (§6.5), or the `runId` of a journaled run whose entry it remedies (then with `remedies`: the `entryId`; [Journal](hatp-journal.md) J§8.7).
- A **Reversal Plan** takes back journaled calls ([Journal](hatp-journal.md) J§8.4). It carries `"hatp": "0.3"`, `reversalOf` (the `runId`), `requestedBy`, `notReversible`, `unresolved` and `readSince`, and each branch names the entry it reverses (`operation.undo`) with `ifVersion` or `force`, its participant-written `effect` and its `sideEffects`. It is prepared only at Human Gateways. `recovery.offSessionReauth` records what the principal consented to in advance should recovery need a new card authorization: `{ "consented": true, "maxAmount": { … }, "mandateRef": "…" }`. `mandateRef` points at the payment provider's own consent record (for example a card saved for off-session use); HATP does not replace it.

### 5.2 Participant tiers

Each resource participant declares, per operation, the strongest guarantee it can give:

| Tier | Prepare does | Commit does | Abort does | Example |
|---|---|---|---|---|
| `hold` | Places a hold with a lease. Votes yes only if the hold is in place. | Converts hold into the effect. MUST succeed while the lease is valid. | Releases the hold. | Card authorization, a seat hold the airline guarantees to ticket, an inventory reservation the warehouse guarantees to ship |
| `compensate` | Validates only (dry run). No effect. | Performs the effect; returns a `compensationToken`. | No-op if not executed; otherwise the coordinator calls `compensate`. | Calendar event, CRM update, internal ticket |
| `final` | Validates only. No effect. | Performs an irreversible effect. | No-op (it never ran). | Card capture, sending an external email, wire transfer, a booking whose confirm can still be refused |

A participant MUST NOT claim `hold` if it cannot guarantee that commit succeeds while the lease is valid.

A `hold` is protected by its lease until commit. A `compensate` or `final` dry run is not: its target can change between prepare and commit, after the human approved. Such participants SHOULD return `preconditions` with their yes vote (§7.1) and MUST then refuse a commit whose preconditions no longer hold (§7.3).

**Choosing a tier.** The question for a provider is: *while the lease runs, is confirm guaranteed?*

- **Yes:** declare `hold`. A yes vote is then a real promise to commit, as in two-phase commit.
- **No**, because confirm can still fail on fare, price or inventory: the "hold" is only a reservation. Declare `final` if a confirmed booking cannot be undone, or `compensate` if it can be cancelled (for example with a refund).

For example, if an airline's seat reservation can still be refused at ticketing, declare the seat as `final` and the card authorization as `hold`. The commit order (§5.3) then authorises the card at prepare, confirms the seat as the `final` step, and captures the card last. If the airline refuses, the authorisation is voided; no capture has to be refunded.

### 5.3 Commit ordering

After all prepare votes are yes and the coordinator has durably logged the COMMIT decision, phase 2 runs in this fixed order:

1. **`compensate` branches**, sequentially in Plan order. If one fails, the coordinator compensates completed ones in reverse order, aborts all holds, and the transaction ends `ABORTED`.
2. **The `final` branch** (if any). If it fails, the coordinator compensates all step-1 branches in reverse, aborts all holds, and the transaction ends `ABORTED`. Only an answer from the participant counts as a failure. A timeout or lost connection leaves the outcome unknown, and the transaction is **in doubt** (below).
3. **`hold` branches**, in parallel. These cannot fail for business reasons because the holds guarantee them.

Placing the single irreversible step *before* committing holds, while holds are still guaranteed, is the "last resource commit" technique from XA transaction managers. It means a failure anywhere before step 3 leaves no lasting effect except compensated ones.

**Only one `final` step.** If two steps could each fail at commit and neither can be undone, no order is safe: whichever runs second can fail after the first has taken effect. A plan with two such steps cannot be built. One of them must offer `compensate` (for example cancel with refund), or the work must be split into separate transactions, each with its own approval.

This is the same rule production transaction managers enforce. Narayana, the JBoss transaction manager, implements the last resource commit optimisation: one one-phase resource may commit at the end of two-phase commit, and a second is rejected by default (`com.arjuna.ats.jta.allowMultipleLastResources=false`). Its documentation calls the override "transactionally unsafe" and recommends wrapping the extra resources in compensating transactions instead (Appendix A).

**Accepting the risk.** Some work has no safe split: a ticket and its confirmation email, neither of which can be taken back. Like Narayana, HATP allows the override per Plan, off by default, and makes the risk visible to the person who accepts it:

- The Plan sets `"allowMultipleFinal": true`. It is part of the Plan, so the plan digest, every Approval, and the Transaction Record carry it.
- The Plan MUST have at least one approval group: a human accepts the risk, never the agent alone.
- The Human Gateway MUST show, for each `final` step after the first, which `final` steps will already have taken effect if it fails. It computes this from the Plan alone (the reference SDK's `halfDoneRisk`), as it renders every ask from the structured Plan (§10.3).
- `final` branches commit one at a time, in Plan order, in step 2 above. If the first fails, the coordinator rolls back as for a single `final` step. A step in doubt is handled as above, and so escalates with the holds live.
- **Half done.** If a later `final` step fails after an earlier one took effect, the transaction can't be rolled back, and capturing the holds would pay for something incomplete. The coordinator does neither. It records a `half-done` event (the failed step, the `final` steps done, those not run, and the recovery options), leaves the compensate steps and the holds as they stand, holds live, and ends in `NEEDS_ATTENTION`. The options (`roll-back` the rest, `capture-holds`, `undo-final` where a provider can) are offered, never taken: each is a new action that needs fresh consent, as in §6.5. A coordinator that recovers from its log (§6.1) reaches the same state.
- A verifier MUST reject a record with more than one `final` branch whose Plan doesn't set `allowMultipleFinal`, or has no approval group (§8.5).

**A `final` step in doubt.** If the `final` commit gets no answer, the effect may or may not have happened: the airline may have ticketed the seat and the response got lost. Capturing the holds and voiding them would each be a guess. The coordinator MUST NOT treat the missing answer as a failure. Nor may it treat as one `OUTCOME_UNKNOWN`, or `CALLER_UNTRUSTED`: that refuses one attempt at the door, and an earlier one may have been let in and run. Instead it:

1. moves to `IN_DOUBT` and leaves every hold in place, renewing leases as usual (§7.5);
2. retries the same `commit` with backoff. Commit is idempotent on `txnId` and `branchId` (§7), so a repeat is safe and doubles as a status query; a participant that is still running the first commit MUST answer the repeat with the result of that commit, not run the effect again;
3. on a result, continues with step 3 (capture). On any other HATP error, which proves the effect did not happen, it rolls back as for any failure. If the outcome is still unknown at the **escalation time**, it ends in `NEEDS_ATTENTION` with the holds still live, so a human can capture or void them. Which wrong guess costs more (a refund, or an unpaid ticket) is a business decision, not a protocol one.

**Escalation time and lead time.** A human needs time to act, often hours, not the seconds phase 2 takes. The escalation time is the earliest hold horizon minus `escalation.leadSeconds`, minus the estimated phase-2 duration and the safety margin (or `escalation.escalateBy`, when the plan carries one, §5.4). Card authorizations are the usual case: they are `hold` participants with a fixed horizon (for example Stripe's `capture_before`), renewable only if an extended authorization was requested when the card was authorised. A card participant SHOULD report that fixed end as its `holdHorizon`, and a Plan with such a hold and a `final` step SHOULD set `escalation.leadSeconds`.

Every deadline the coordinator derives from a hold's horizon reserves the same lead time when the Plan has a `final` step: the choice of prepare order (§5.4), deadline tightening (§5.4) and the fitted `decideBy` of `holds-first`. If a `hold` vote returns a horizon that leaves no lead time at all, the coordinator MUST treat that branch as voting `no` with `DEADLINE_EXCEEDED` rather than start a transaction it could not escalate in time.

A `final` participant MUST answer a commit it could not perform with an HATP error (`COMMIT_FAILED`, or a more specific code) only when the effect did not happen.

Before starting phase 2, the coordinator MUST check that every hold's remaining lease is at least the estimated phase-2 duration plus a safety margin (RECOMMENDED: 30 s). If not, it MUST call `hatp/txn/renew` (§7.5) or abort.

### 5.4 Prepare ordering and the human-latency problem

Humans can take longer than a hold's lease. `prepareOrder` selects a strategy:

- **`parallel`**: holds and human asks go out together, so humans approve planned amounts and the tolerance around them, not final ones. Participants do not return quotes during prepare: the digest is fixed before any hold answers, so a quote could be shown but never signed. A Plan that needs humans to sign final amounts uses `approval-first` or `holds-first`. Use `parallel` when holds last longer than the expected decision time. While phase 1 is still waiting, the coordinator SHOULD renew each hold shortly before its lease expires (RECOMMENDED: when the lease has the smaller of the safety margin and half its remaining time left). Renewal stops at the hold's horizon; deadline tightening (below) covers the rest.
- **`approval-first`**: phase 0 asks each `hold` participant for a non-binding **quote** (`hatp/txn/quote`, §7.2) without placing holds. Humans approve a plan digest that includes those quotes. Then holds are placed. If any held amount differs from its quote by more than `tolerance.amountPercent`, the coordinator MUST NOT reuse the approval; it MUST either abort or re-ask with a new plan digest. A held amount above that tolerance is refused by the participant itself (§7.1), so the hold is already gone and a re-ask places it again.

- **`holds-first`**: holds are placed first, then humans are asked. Every hold's end is therefore known before anyone is asked, and goes into the plan the humans sign:
  1. The coordinator sends `prepare` to each `hold` branch with the Plan as submitted (the **base plan**).
  2. It writes a `holds` block into the Plan: `basePlanDigest` (the digest the holds were placed under) and, per hold branch, `holdRef`, `amount`, and `expiresAt`, which is the vote's `holdHorizon`, or its `leaseExpiresAt` when it reports none.
  3. It sets each approval group's `decideBy` to at most the earliest `expiresAt` minus the reserved time (phase 2, safety margin, and lead time when there is a `final` step, §5.3), and, when the Plan has a `final` step, `escalation.escalateBy` to the same instant.
  4. It computes the plan digest over the result, then sends `prepare` to the remaining branches and the Human Gateways with it.

  If a fitted `decideBy` is already past, or is shorter than the group's worst-case decision time (§7.9) where the gateway reports one, the coordinator MUST abort before asking anyone, releasing the holds. Deadline tightening does not apply: the deadline was fitted before signing. The coordinator MUST NOT start phase 2 for a hold whose signed `expiresAt` is less than the phase-2 duration plus the safety margin away. A `hold` participant that reports no horizon MUST, in `holds-first` mode, treat its first lease as its horizon, so that renewals stop at the end the humans signed and a commit after it fails with `HOLD_EXPIRED`.

**Choosing the order.** If the Plan does not set `prepareOrder` and it has both `hold` branches and approval groups, the coordinator chooses before computing the plan digest:

1. Ask each `hold` participant for a quote (§7.2) and read its `maxHoldSeconds`. If a participant does not quote or omits it, use the requested `leaseSeconds`.
2. Ask each approval group's Human Gateway for its worst-case decision time (`hatp/txn/estimate`, §7.9). If the gateway does not support it, use the time remaining until `decideBy`.
3. If the largest worst case is at most the smallest `maxHoldSeconds` minus the estimated phase-2 duration and the safety margin (§5.3), use `parallel`. Otherwise use `approval-first`.

The coordinator MUST write the chosen order into the Plan, so the plan digest humans sign records it. It MUST NOT override a `prepareOrder` the Plan sets.

**Tightening the human deadline.** In `parallel` mode, whenever a `hold` vote returns a `holdHorizon`, the coordinator computes a cutoff: that horizon minus the estimated phase-2 duration, the safety margin, and the lead time when the Plan has a `final` step (§5.3). For every approval group still deciding whose current deadline is later than the cutoff, the coordinator sends `hatp/txn/tighten` (§7.10) to its Human Gateway. If the gateway does not support it, the coordinator MUST itself treat the group as voting `no` with `DEADLINE_EXCEEDED` at the cutoff. Either way the transaction aborts while every hold can still be released, instead of collecting an approval for a plan that can no longer commit.

### 5.5 Isolation

HATP v0.1 provides **read-committed** visibility. Held resources SHOULD appear to other transactions as unavailable ("held"), not as committed. Concurrent writers to the same resource SHOULD coordinate with locks (§7.6).

### 5.6 Previews: what each step will change

An approver sees each branch's tool and arguments. What the step will change is often clearer: "New event 'Boston trip' on Nov 3" rather than `{ "title": …, "start": … }`. A `compensate` or `final` participant MAY offer a **preview**, a signed dry run of exactly its branch that changes nothing, in the Journal's `effect` format ([Journal](hatp-journal.md) J§5.2, J§7.1), so asks, receipts and reversals read alike. A `hold` has a quote instead (§7.2).

```json
{ "branchId": "deal", "participant": "mcp://crm.acme.com/hatp", "tier": "compensate",
  "operation": { "tool": "update_deal", "arguments": { "deal": "D-881", "stage": "Won" } },
  "preview": {
    "type": "hatp.preview", "previewId": "pvw_01JD…", "txnId": "txn_01JD…", "branchId": "deal",
    "operationDigest": "sha256:…", "certainty": "exact",
    "effect": { "summary": "Deal D-881 stage: Proposal → Won", "resource": "crm://acme/deal/D-881", "after": { "stage": "Won" } },
    "preconditions": [{ "resource": "crm://acme/deal/D-881", "version": "v12" }],
    "issuedAt": "…", "expiresAt": "…", "issuer": "mcp://crm.acme.com/hatp", "signature": { … } } }
```

- **Gathered before the digest.** When a Plan has approval groups, the coordinator SHOULD ask each `compensate` and `final` participant for a preview (`hatp/txn/preview`, §7.11) before it computes the plan digest, and writes it into the branch as `preview`. The digest, and so every approval, covers it, `certainty` included. A Plan submitted with a `preview` is rejected with `PLAN_INVALID`: the coordinator gathers them. A participant that offers none, or fails to answer, doesn't stop the transaction.
- **A prediction, not a guarantee.** `certainty` is `exact`, `predicted` or `none`, as in J§7.1. A `final` step MAY show only a `predicted` preview; since a difference can't be undone, the ask SHOULD say so beside the label.
- **Bound.** `operationDigest` is SHA-256 over `JCS({ txnId, branchId, participant, tier, operation })`, with the operation as the Plan carries it. `caller` names who asked, when the transport authenticated them (§4.6). `expiresAt` is the Plan's deadline.
- **Checked by the gateway.** A Human Gateway MUST vote `no` with `PLAN_INVALID` on a Plan with a preview that isn't its branch's participant's, for exactly this branch. A gateway that has the participant's key MUST check the signature too; one that doesn't MUST show the preview as unverified. The ask shows previews as participant-provided.
- **Pinned.** `preconditions` name the versions the dry run read. At prepare the participant checks that it signed the preview, for this caller, unexpired, and that every precondition still holds. If not it votes `no` with `PREVIEW_STALE`. It returns the preview's preconditions with its own, so commit checks them again (§7.3) and a change made while the human was deciding is refused with `PRECONDITION_CHANGED`. A refused preview is spent: trying again needs a new transaction, a new preview and a new approval.
- **Compared after.** The commit receipt SHOULD carry `detail.effect`, what the commit changed, including the values the server filled in. The coordinator compares it with the preview by J§7.1's rules (`resource` and each field of `after`, skipping `serverSet`). Where they differ it records a `deviation` event with `branchId`, `certainty`, `fields`, `approvedPreviewDigest`, `observedEffectDigest` and `undoable`. A verifier recomputes it from the Plan and the receipt, and rejects a record that leaves one out or invents one.
- **Never fixed automatically.** The coordinator finishes the transaction and SHOULD tell the approvers and the principal. Undoing a `compensate` step is a new action with fresh consent.
- **Sealed with the arguments.** When a branch's arguments are sealed (§8.6), its preview and the receipt's `effect` are too.

---

## 6. Transactions: state machines and flow

### 6.1 Coordinator states

```
 ACTIVE ──▶ PREPARING ──all yes──▶ COMMITTING ──▶ COMMITTED
               │                       │
               │ any no / deadline     │ step 1 or 2 fails
               ▼                       ▼
            ABORTING ─────────────▶ ABORTED
                                       ▲
                                       │ (compensations succeeded)
                                COMPENSATING
                                       │ compensation fails
                                       ▼
                               NEEDS_ATTENTION
```

When the `final` step gets no answer (§5.3):

```
 COMMITTING ──final step: no answer──▶ IN_DOUBT ──final step answers with a result──▶ COMMITTING (step 3)
                                          │
                                          ├──final step answers with an HATP error──▶ COMPENSATING
                                          │
                                          └──still unknown when the holds run out────▶ NEEDS_ATTENTION
```

- `IN_DOUBT` means the `final` step's outcome is unknown. Holds stay in place and are renewed while the coordinator retries the commit.
- `NEEDS_ATTENTION` reached from `IN_DOUBT` can still receive a late outcome (§6.5). Recording it does not change the state: a human still decides what happens next.
- The COMMIT or ABORT decision MUST be written to durable storage **before** any phase-2 message is sent.
- `NEEDS_ATTENTION` means the outcome is mixed (some effect could not be undone). The coordinator MUST report every branch's state in the Transaction Record and SHOULD notify the initiator and `onBehalfOf` principal.

**Decision log format.** The log is append-only, one JSON object per line, written durably (a synchronous write or an fsync) before the coordinator acts on it. A line is either an event of the record's hash chain, `{ "txnId", "event": { "seq", "at", "type", "data", "prevHash" } }`, or an item the record needs: `{ "txnId", "receipt": { … } }`, `{ "txnId", "approval": { … } }`, or `{ "txnId", "compensation": { "branchId", "token" } }`. For recovery, these events MUST carry:

- `begin`: the Plan and `participants`, the participant handling each branch, approval branches included. `holds-signed` carries the re-signed Plan.
- `voted` with `"vote": "yes"`: the branch's `preconditions`, returned at commit (§7.3).
- `decision`: the signed Decision record itself, in `record`.
- `committed` and `compensated`: the `branchId`.

Compensation tokens are kept as items, not events, so they never appear in the Transaction Record.

**Recovery and failover.** A coordinator that restarts, or a replacement that takes over its log, MUST finish every transaction whose log has no `end` event:

1. No logged commit decision: presumed abort. It signs an abort decision and sends `hatp/txn/abort` to every branch. A participant that never prepared the branch answers `TXN_UNKNOWN`, which needs nothing more.
2. A logged commit decision: it finishes phase 2 in the usual order (§5.3), skipping branches with a `committed` event and presenting the logged decision unchanged. Commits are idempotent (§7.3). A final step that gives no answer is in doubt as in §5.3, and an HATP error rolls back with the logged compensation tokens.
3. It appends a `recovered` event naming itself and continues the same hash chain, so the Transaction Record verifies as one record across both coordinators.

Only one coordinator may drive a transaction at a time. A deployment with failover MUST guarantee that, for example with a lease on the log. Decisions the replacement signs carry its own key, so participants that check decision signatures must trust the replacement's key as well as the original's.

### 6.2 Branch states

```
ENLISTED ─▶ PREPARED(lease) ─▶ COMMITTED ─▶ (COMPENSATED)
     │            │
     ▼            ▼
 VOTED_NO      ABORTED   (also: lease expired → RELEASED)
```

**Presumed abort:** a `hold` participant whose lease expires without a commit MAY release the hold and move to `RELEASED`. If a commit later arrives, it MUST answer `HOLD_EXPIRED`. The coordinator then treats that branch as failed in step 3, which leads to `NEEDS_ATTENTION` because steps 1–2 have already happened. Coordinators prevent this by renewing leases (§5.3). A `prepare` for a `RELEASED` branch is not a repeat: the participant MUST place a new hold and vote again.

**Losing a hold during phase 1:** if a renewal returns `HOLD_EXPIRED` while phase 1 is still running, the coordinator MAY send `prepare` for that branch once more. Approvals are bound to the plan digest, not to a `holdRef`, so they stay valid when the new hold is within `tolerance` of the planned amount. If the second hold is also lost, or the new vote is `no`, the branch votes `no` and the transaction aborts, withdrawing open asks.

### 6.3 Human branches

For each `approvals` group, the coordinator sends `hatp/txn/prepare` to the Human Gateway responsible for the address's `org`. The gateway:

1. Derives the amounts to check from the Plan: the total of its branches' `amount`s per currency, plus `tolerance.amountPercent`, because a hold may come in that far above plan. It MUST use these, not `requirement.amount`, whether or not the requirement states an amount. If `requirement.amount` is higher, the gateway uses that instead. If it is lower than the total before tolerance, or the Plan spends a currency it does not name, the gateway MUST vote `no` with `PLAN_INVALID`. Currencies are never converted: authority in one does not cover an amount in another, and a human must have authority covering each currency in the Plan. The gateway can only check amounts the Plan declares; a participant checks them against the real cost at prepare (§7.1).
2. Resolves the address (§4.4) with those amounts and selects `quorum.required` distinct eligible humans.
3. Delivers an **ask** to each, rendering the plan **from the structured Plan**, not from agent-written prose (§10.3).
4. Authenticates each human at the moment of decision (§8.4).
5. Escalates on SLA expiry: if a selected human has not decided within their `sla.decideSeconds`, the gateway MAY reassign to the next candidate or to one of their `delegates`, recording the chain.
6. Returns one vote for the group: `yes` only when `quorum.required` approvals exist; `no` as soon as quorum becomes impossible or any approver rejects (unless the group sets `"rejectPolicy": "majority"`).

Human branches have no phase-2 effect. Commit and abort messages to them are notifications so the gateway can tell humans the outcome.

### 6.4 Example sequence (approval granted)

```
Initiator      Coordinator        Airline   Hotel   Calendar   Payments   HumanGW    Bob
   │ begin(plan) ─▶│                 │        │        │          │          │         │
   │               │─prepare────────▶│ hold 14C (lease 20m)        │          │         │
   │               │─prepare─────────────────▶│ hold room           │          │         │
   │               │─prepare──────────────────────────▶│ validate   │          │         │
   │               │─prepare─────────────────────────────────────▶│ validate │         │
   │               │─prepare(finance)─────────────────────────────────────────▶│─ask──▶│
   │               │◀──yes / yes / yes / yes                                    │◀approve│ (passkey)
   │               │◀──yes + signed approval─────────────────────────────────────│
   │               │ log COMMIT                                                  │
   │               │─commit─────────────────────────────▶│ event created (token)  │
   │               │─commit──────────────────────────────────────────▶│ captured  │
   │               │─commit────────▶│ ─commit─────────▶│  (parallel)                │
   │◀── record ────│ COMMITTED                                                  │
```

If Bob rejects, the gateway votes `no`, the coordinator logs ABORT, sends `abort` to all branches, holds are released, and nothing was ever executed.

### 6.5 Late outcomes and recovery

A `final` step escalated while in doubt (§5.3) may answer later: the airline may report the seat ticketed after the card authorization has lapsed. The coordinator MUST NOT resolve this on its own. Capturing again and undoing the effect are both new actions that need fresh consent.

After escalating, the coordinator SHOULD keep asking the `final` participant at a slow rate (the idempotent `commit`, or `hatp/txn/status`) until it gives a definite answer or a configured give-up time passes. It then:

1. records a `late-outcome` event in the Transaction Record with the outcome (`committed`, `failed`, or `unknown` on give-up), the participant's receipt when there is one, and where each hold stands (`live` or `lapsed`, found by renewing it);
2. offers the recovery options that apply, without performing any of them:

| Option | When |
|---|---|
| `capture-holds` | The final step happened and these holds are still live. |
| `linked-transaction` | The final step happened but these holds lapsed. A new transaction with `recoveryOf` set to the original `txnId` places them again, with its own approval. It records `payerPresent: false` only when `recovery.offSessionReauth` was consented and covers the amount; otherwise the payer has to be brought back on session. Even with consent, a provider decline that needs authentication (for example `authentication_required`) also needs the payer present. |
| `undo-final` | The provider can undo the final step (for example an airline's same-day void), through `compensate`. |
| `roll-back` | The final step did not happen: undo the `compensate` steps and release the holds. |

3. SHOULD notify the human who received the escalation and the `onBehalfOf` principal of the outcome and the options.

---

## 7. Methods

All methods are JSON-RPC 2.0 requests from coordinator to participant unless noted. Every request carries `txnId`, `branchId`, and `planDigest`. Participants MUST process repeated requests idempotently and return the same result.

### 7.1 `hatp/txn/prepare`

```json
{ "method": "hatp/txn/prepare",
  "params": { "txnId": "txn_01JB8Z…", "branchId": "flight", "planDigest": "sha256:9f2c…",
              "plan": { … }, "leaseSeconds": 1200 } }
```

The full Plan is included so participants can verify `planDigest` themselves and see context (amounts, deadline). A participant MUST verify the digest and MUST vote `no` with `PLAN_MISMATCH` if it does not match.

Result:

```json
{ "vote": "yes", "leaseExpiresAt": "2026-10-25T18:35:00Z", "holdHorizon": "2026-10-25T18:45:00Z",
  "holdRef": "HLD-77812", "amount": { "value": 412, "currency": "USD" },
  "receipt": { … signed, §8.3 … } }
```

A participant whose operation moves money MUST return `amount`, the most it will charge, and MUST vote `no` with `AMOUNT_UNDERSTATED` if that exceeds the branch's planned amount (§5.1) plus `tolerance.amountPercent`, if the Plan plans no amount for the branch, or if the currency differs. Only the participant knows the real cost, so this is what stops a Plan leaving a charge out of the totals humans and the gateway see. A hold placed before this check MUST be released. The coordinator also compares a returned `amount` with the planned amount, and aborts with `AMOUNT_CHANGED` if there is none or it differs by more than the tolerance.

A `compensate` or `final` participant SHOULD return `preconditions`: what its dry run relied on, so commit can fail closed if it changed.

```json
{ "vote": "yes",
  "preconditions": [{ "resource": "calendar://acme.com/dana", "version": "W/\"7\"", "scope": "calendar.events.write" }],
  "receipt": { … "detail": { "preconditions": [ … ] } … } }
```

- `resource` names each target the operation will change or depends on; `version` is the version the dry run observed (an ETag, a row version, a balance timestamp; the Journal's `effect.version`); `scope` is the credential scope the participant will act under.
- The participant MUST include `preconditions` in its signed prepare receipt, so the record shows what was checked.
- The preconditions are bound to the plan digest through that receipt. They are not inside the digest humans sign, because in `parallel` mode they are not known until the dry runs return. A preview (§5.6) puts what the dry run read in front of the approver, and inside the digest.

A `hold` participant whose renewals are capped SHOULD return `holdHorizon` and SHOULD include it in the prepare receipt. In `holds-first` mode (§5.4) a participant without a cap MUST return its first lease as `holdHorizon`. `leaseExpiresAt` MUST NOT be later than `holdHorizon`. If `holdHorizon` is absent, the hold has no known end: the coordinator relies on renewal (§7.5) and on the lease check before phase 2 (§5.3).

or `{ "vote": "no", "reason": { "code": "UNAVAILABLE", "message": "Seat 14C taken" }, "receipt": { … } }`.

Human Gateway results additionally include `approvals: [Approval, …]` (§8.4). Gateways MAY return `{ "vote": "pending", "pollAfterSeconds": 30 }`; the coordinator then polls with `hatp/txn/status` or receives `hatp/txn/voted` (§7.7). Humans can take hours, and no transport keeps a request open that long, so a gateway SHOULD vote `pending` rather than hold `prepare` open while humans decide.

- A `pending` vote carries a signed receipt with `"outcome": "pending"`, so the record shows that the asks went out and when.
- The asks keep running. The gateway keeps the decision and returns it from `hatp/txn/status`: the same vote, approvals and receipt a synchronous `prepare` would have returned.
- A repeated `prepare` for the same branch MUST NOT ask anyone again. It returns `pending` while undecided, and the decision once there is one. The gateway keeps the decision at least until the group's `decideBy` has passed.
- The coordinator MUST NOT poll sooner than `pollAfterSeconds`, but SHOULD poll again just after the group's effective `decideBy` if that comes first, so a deadline is heard when it passes. All deadlines apply as for a synchronous vote. An abort withdraws the open asks (§6.3) and ends polling.
- A decision lands in the same transaction only while it is still preparing. After an abort, a decision counts for nothing: approving the same action again needs a new plan and a new approval.

### 7.2 `hatp/txn/quote` (hold tier, phase 0)

Same parameters as prepare. Returns `{ "amount": …, "quoteRef": "…", "validUntil": "…", "maxHoldSeconds": 1800 }` with no hold placed. `maxHoldSeconds` is how long a hold placed later may last, renewals included; it is a duration because no hold exists yet to anchor a horizon. Participants with capped renewals SHOULD return it.

### 7.3 `hatp/txn/commit` and `hatp/txn/abort`

`{ "txnId", "branchId", "planDigest", "decisionRecord": { … signed coordinator decision … } }`

`decisionRecord` lets each participant prove later that the coordinator ordered the commit. Commit results for `compensate` branches MUST include `compensationToken`. All results include a signed `receipt`.

A coordinator MUST send back, in a commit's `preconditions`, exactly the `preconditions` of that branch's yes vote. The participant:

- MUST refuse with `INVALID_STATE` if they differ from what it returned at prepare;
- MUST, before performing the effect, check each `resource` still has the same `version` and that it would act under the same `scope`, and if any differs MUST refuse with `PRECONDITION_CHANGED`, changing nothing. Participants that can write conditionally (for example `If-Match`) SHOULD make the check part of the write, so nothing can change in between.

The coordinator treats `PRECONDITION_CHANGED` like any other definite commit failure (§5.3): it compensates the branches already committed, aborts the holds, and the transaction ends `ABORTED`. It MUST NOT re-prepare with fresh values in the same transaction; going ahead on the changed state needs a new plan and a new approval.

A repeated `commit` MUST return the first commit's result, including while the first is still running; it MUST NOT perform the effect twice. This is what lets a coordinator resolve an in-doubt `final` step (§5.3) by retrying.

### 7.4 `hatp/txn/compensate`

`{ "txnId", "branchId", "compensationToken" }`. The participant MUST undo the effect or return `COMPENSATION_FAILED` with details. Compensation MUST be idempotent.

When it reverses a journaled call ([Journal](hatp-journal.md) J§10.4), the request also carries exactly one of `ifVersion` (the version the agent left) or `force: true`. A participant with the `journal` role MUST refuse one with neither (`UNDO_VERSION_REQUIRED`), and MUST refuse with `UNDO_CONFLICT`, changing nothing, when `ifVersion` no longer matches. Its receipt carries `detail.effect`: what the reversal actually did.

### 7.5 `hatp/txn/renew`

`{ "txnId", "branchId", "leaseSeconds" }` → `{ "leaseExpiresAt" }` or `HOLD_EXPIRED`. Participants MAY cap renewals (e.g. an airline may allow at most 30 minutes total). A capped participant MUST NOT extend `leaseExpiresAt` past the `holdHorizon` it returned at prepare; a renewal that asks for more returns the horizon.

### 7.6 Locks: `hatp/lock/acquire`, `hatp/lock/renew`, `hatp/lock/release`

```json
{ "method": "hatp/lock/acquire",
  "params": { "resource": "jira://ACME-142", "mode": "exclusive", "ttlSeconds": 60, "txnId": "txn_…" } }
```

Result: `{ "lockToken": "…", "fencingToken": 1874, "expiresAt": "…" }`.

`fencingToken` is a number that increases with every grant for that resource. Participants that receive writes guarded by a lock MUST reject any write carrying a fencing token lower than one they have already seen (`STALE_FENCING_TOKEN`). This prevents an agent that was paused past its lock expiry from overwriting newer work.

- `mode` is `exclusive` (the default) or `shared`. Shared locks coexist; an exclusive lock is granted only when no live lock is held, and while it is held nothing else is. A request that can't be granted fails with `LOCK_CONFLICT`; it does not wait.
- `hatp/lock/renew` takes `{ "resource", "lockToken", "ttlSeconds" }` and returns `{ "expiresAt", "fencingToken" }`. Renewal keeps the fencing token. A lock that expired or was released can't be renewed (`LOCK_CONFLICT`): its holder must acquire again and gets a new token.
- `hatp/lock/release` takes `{ "resource", "lockToken" }`. Releasing twice is harmless.
- An expired lock frees itself. The service MAY cap `ttlSeconds`. Fencing tokens never decrease for a resource, even when no lock is held.
- A guarded write carries the token. In a transaction it travels in the branch's `operation.arguments` as `fencingToken`, unless the tool's schema names another field. The participant checks it at prepare and again just before commit, since a newer holder may write in between, and refuses a guarded write that carries no token.
- A server that grants locks advertises the `locks` role (§9).

### 7.7 Status and notifications

- `hatp/txn/status` (either direction): returns the sender's view of the transaction or branch state. Participants that are unsure of an outcome MAY ask the coordinator when the transport allows it.
- `hatp/txn/voted` (notification, participant → coordinator): delivers a deferred vote. Coordinators MUST support polling; push is OPTIONAL.

### 7.8 `hatp/txn/begin` (initiator → coordinator)

`{ "plan": { … } }` → `{ "txnId", "planDigest", "state": "PREPARING" }`. The coordinator MUST validate the Plan (schema, single `final`, deadlines in the future) before accepting it. A participant that can't be reached, or doesn't offer the declared tier, fails the transaction, not the request.

- The coordinator MUST know who is calling (§4.6, or the transport within one organisation). It MUST refuse a Plan whose `initiator` isn't the caller, or whose `onBehalfOf` is in another organisation than the caller, with `CALLER_UNTRUSTED`: an organisation speaks only for its own people.
- The initiator follows the transaction with `hatp/txn/status` and `{ "txnId" }`, without a `branchId`. The answer is `{ "txnId", "planDigest", "state" }`, plus the **Transaction Record** (§8.5) as `record` once it has ended, or `error` if the coordinator couldn't run it. Only the agent that submitted a plan can follow it; anyone else gets `TXN_UNKNOWN`.
- `begin` is idempotent: the same Plan again gives the current state. Another Plan under the same `txnId` is refused with `INVALID_STATE`.
- `planDigest` here is that of the Plan as submitted. The coordinator may complete it before anyone votes (§5.4, §5.6), so the digest participants sign is the one in the record.

### 7.9 `hatp/txn/estimate` (Human Gateway, phase 0)

Same parameters as prepare, with `branchId` naming the approval group (`approval:{groupId}`). Returns `{ "worstCaseSeconds": 1800, "receipt": { … } }` and asks no one.

`worstCaseSeconds` is the latest, counted from now, at which the group could still reach a decision if every human asked lets their `sla.decideSeconds` run out. The gateway computes it by walking the same escalation order it uses in §6.3 (delegates of the human who missed their SLA first, then the remaining candidates in rank order, each human at most once), with `quorum.required` slots in parallel. The result MUST NOT exceed the time remaining until `decideBy`.

### 7.10 `hatp/txn/tighten` (Human Gateway)

`{ "txnId", "branchId", "planDigest", "plan", "decideBy" }` → `{ "decideBy", "receipt" }`.

Shortens an approval group's effective deadline. The gateway MUST refuse (`INVALID_STATE`) a `decideBy` later than the group's `decideBy` in the Plan: the signed plan bounds how long humans may be asked, and a coordinator can only shorten that. Repeated calls keep the earliest value. The gateway MUST apply a tighten that arrives before the matching prepare. When the effective deadline passes, the gateway withdraws open asks and votes `no` with `DEADLINE_EXCEEDED`. Asks delivered after tightening SHOULD show the effective deadline.

The effective deadline is not part of the plan digest. Approvals stay bound to the plan the humans saw; tightening only ends the wait sooner.

### 7.11 `hatp/txn/preview` (compensate and final tiers, phase 0)

Same parameters as prepare, sent before the plan digest humans sign exists; `planDigest` is that of the draft Plan sent with it. Returns a signed `hatp.preview` (§5.6). Changes nothing and reserves nothing. OPTIONAL: a participant that offers none answers `NOT_SUPPORTED`.

---

## 8. Evidence layer

### 8.1 Canonicalisation and digests

- Canonical form: JSON Canonicalization Scheme (RFC 8785).
- `planDigest = "sha256:" + base64url(SHA-256(JCS(plan)))`.
- Every signed object is signed over `JCS(object without its "signature" field)`, and a record without its `disclosures` too (§8.6).
- A digest or signature over an object holding sealed values covers the seals, not the values (§8.6).

### 8.2 Signatures and keys

- Algorithm: Ed25519. Signature objects: `{ "alg": "Ed25519", "kid": "…", "sig": "<base64url>" }`.
- Keys are published as JWK (OKP / Ed25519) in Human Cards, Agent Cards, the participant's MCP capability declaration (§9), or, for Human Card issuers, the organisation's discovery document (§4.5).
- Future versions will define a JWS/COSE envelope; v0.1 keeps the detached form for simplicity.

**Rotation.** Records are kept for years, and keys change: a record signed with a retired key must still verify, and a stolen key must stop being trusted.

- **Key ids are never reused.** A new key gets a new `kid` in the owner's namespace (`<issuer>#key-2`). A verifier finds a signature's key by its `kid`.
- **Retiring.** When an owner rotates, it marks the old key `"retiredAt": <time>` and signs nothing more with it. It keeps advertising the retired key beside the new one, wherever it advertised it, for as long as anything it signed with it is kept.
- **Revoking.** An owner that learns a key was compromised marks it `"revokedAt": <time>` and keeps advertising it, so verifiers learn not to trust it.
- **Signing time.** A signed object's signing time is the time it states: `issuedAt` (receipts, previews, Run Records), `decidedAt` (Approvals, decisions), `recordedAt` or `at`, or, for a Transaction or Reversal Record, the `at` of its last event. It is the signer's own claim.
- **Verifying.** A verifier MUST NOT accept a signature by a revoked key, whatever its date: whoever holds a stolen key can write any date. An auditor with independent evidence of when something was signed, such as a copy archived before the compromise, MAY accept what is dated before `revokedAt`, and says so. A retired key verifies only an object whose signing time is before `retiredAt`; an object with no signing time, such as a Human Card, needs a key that is neither retired nor revoked. A directory that rotates its issuer key therefore re-issues its cards.
- **Learning.** A verifier that sees a key's `retiredAt` or `revokedAt` keeps it, even if it later reads an older advertisement without it, and keeps the earliest date it has seen.
- A Recorder (J§6.1) or coordinator that checks receipts as they arrive checks them against the keys as advertised then, and a verifier rechecks records against the keys as they are now. A record that verified when written can stop verifying if a key in it is later revoked: that is the intended outcome.

### 8.3 Receipts

Every participant response to prepare, commit, abort, and compensate includes a Receipt:

```json
{ "type": "hatp.receipt", "txnId": "…", "branchId": "flight", "planDigest": "sha256:…",
  "phase": "prepare", "outcome": "yes", "detail": { "holdRef": "HLD-77812" },
  "issuedAt": "2026-10-25T18:01:12Z", "issuer": "mcp://airline.example/hatp",
  "signature": { … } }
```

The prepare receipt from a Human Gateway also carries `detail.routing`, one per approval group, so a record shows what was checked and who was passed over as well as who decided:

```json
{ "address": "human://acme.com/role/finance-approver",
  "requirement": { "action": "approve.spend", "amount": { "value": 1000, "currency": "USD" } },
  "planTotals": [ { "value": 1000, "currency": "USD" } ],
  "checked": [ { "value": 1020, "currency": "USD" } ],
  "humans": [
    { "id": "human://acme.com/alice", "result": "asked" },
    { "id": "human://acme.com/bob",   "result": "eligible" },
    { "id": "human://acme.com/dana",  "result": "excluded", "rule": "separation-of-duties" },
    { "id": "human://acme.com/erin",  "result": "excluded", "rule": "authority", "detail": "limit 500 USD < 1020 USD" }
  ] }
```

- `requirement` is the group's requirement as written. `planTotals` is the Plan's total per currency, and `checked` is what authority was checked against (§6.3).
- `checked` is `"absent"` when no amount check ran: the Plan states no amounts, or it was rejected first. This is never a pass.
- `humans` MUST list everyone the address matched, including when nobody was eligible. `result` is `asked`, `eligible` (eligible, not asked) or `excluded`. An excluded human names the first `rule` that excluded them: `separation-of-duties`, `address`, `skill`, `authority`, `currency`, `assurance` or `offline`.
- When the binding verified which coordinator sent the request (§4.6), a Human Gateway's prepare receipt names it in `detail.coordinator`. The Plan doesn't say who coordinates it.
- A journaled call ([Journal](hatp-journal.md) J§5.2) has no plan. Its receipts carry `callDigest` in place of `planDigest`, use `txnId` = the `runId` and `branchId` = the `entryId`, and add the phases `execute` (the call ran) and `check` (a reversal was checked without changing anything).
- For verifiers outside the organisation (§4.2), the gateway MAY replace the `id` of humans who were not asked with stable pseudonyms and drop their `detail`. It does this before signing, because a receipt can't be changed afterwards.

### 8.4 Approvals

A human approval is bound to the exact plan:

```json
{ "type": "hatp.approval", "txnId": "…", "groupId": "finance", "planDigest": "sha256:…",
  "decision": "approve",
  "approver": "human://acme.com/bob",
  "routedVia": ["human://acme.com/role/finance-approver", "human://acme.com/alice", "human://acme.com/bob"],
  "routingReason": "alice did not decide within SLA; reassigned to bob",
  "authentication": { "method": "webauthn", "at": "2026-10-25T18:04:51Z", "assurance": "human-signed",
    "webauthn": { "kid": "human://acme.com/bob#passkey-2026", "credentialId": "…",
                  "authenticatorData": "…", "clientDataJSON": "…", "signature": "…" } },
  "nonce": "b8Kq…", "decidedAt": "2026-10-25T18:04:51Z",
  "issuer": "mcp://gateway.acme.com/hatp",
  "signature": { … } }
```

- Because `planDigest` is signed, an approval cannot be reused for a different plan, amount, or recipient. This is the property missing from existing human-escalation drafts, where the human's signature does not cover the action arguments.
- `assurance` is one of:
  - `human-signed`: the human signed the decision with a passkey listed on their card (§4.2). RECOMMENDED above an organisation-defined threshold.
  - `gateway-attested`: signed by the Human Gateway's key after it authenticated the human. The `authentication` block records how.
- The Human Gateway signs every Approval, at either assurance. A `human-signed` Approval additionally carries `authentication.webauthn`, so a compromised gateway cannot produce one alone.

#### 8.4.1 Human-signed approvals with passkeys

A passkey cannot sign an arbitrary JSON object. WebAuthn signs `authenticatorData ‖ SHA-256(clientDataJSON)`, and `clientDataJSON` contains a challenge chosen by the relying party. HATP sets that challenge to a digest of the decision:

```
challenge = base64url(SHA-256(JCS({ "type": "hatp.approval.challenge",
                                    "txnId", "groupId", "planDigest", "decision", "approver", "nonce" })))
```

- The gateway MUST choose the Approval's `nonce` before it asks, and gives the channel one challenge per possible decision. The bytes of the challenge are passed to `navigator.credentials.get` with `userVerification: "required"` and the card key's `credentialId` in `allowCredentials`.
- `authentication.webauthn` carries the assertion: the card key's `kid`, `credentialId`, and the base64url `authenticatorData`, `clientDataJSON` and `signature` the authenticator returned.
- A verifier (the gateway before it signs, the coordinator, and anyone checking a Transaction Record) MUST reject a `human-signed` Approval unless all of these hold:
  1. `webauthn.kid` names a `"use": "webauthn"` key on the approver's card, with the same `credentialId`;
  2. `clientDataJSON` parses, its `type` is `webauthn.get`, its `challenge` equals the challenge computed from this Approval, and `crossOrigin` is not `true`;
  3. its `origin` is `https://` on the key's `rpId` or a subdomain of it (`http://localhost` is accepted when `rpId` is `localhost`);
  4. the first 32 bytes of `authenticatorData` equal SHA-256(`rpId`), and the flags have user present (UP) and user verified (UV) set;
  5. `signature` verifies over `authenticatorData ‖ SHA-256(clientDataJSON)` with the card key (ES256 signatures are DER-encoded).
- Because `decision` is in the challenge, an assertion made for a rejection cannot be presented as an approval.
- In a group with `"assurance": "human-signed"`, the gateway MUST only ask humans with a passkey on their card, and an `approve` without a valid assertion does not count; the gateway MAY escalate to the next candidate. A `reject` counts at any assurance, since it can only stop the transaction.
- The gateway MUST NOT record `human-signed` on a channel's say-so: only a verified assertion makes an Approval `human-signed`.
- Offline verification needs the approver's card as it was when they decided. Verifiers SHOULD keep the cards they relied on with the Transaction Record, since passkeys rotate.
- `routedVia` and `routingReason` record every reassignment and delegation, so auditors see who was asked as well as who decided.

### 8.5 Transaction Record

At the end of every transaction the coordinator emits a Transaction Record: the Plan, the plan digest, an ordered event log, all receipts and approvals, the decision, and the final state of each branch. Each event includes `prevHash` (SHA-256 of the previous event's canonical form) to form a hash chain. The coordinator signs the record.

Anyone holding the record and the public keys can verify offline that:

1. every participant voted yes on the same plan digest;
2. each approval came from a human the gateway's signed routing lists as `asked` (§8.3), with the required assurance, checking passkey assertions against the approvers' cards (§8.4.1), and that routing's `requirement`, `planTotals` and `checked` follow from the Plan (§6.3);
3. the decision matches the votes; and
4. no event was removed or reordered.

In `holds-first` mode, `hold` branches' prepare and renew receipts carry `holds.basePlanDigest` instead of the plan digest; a verifier accepts them for the branches listed in `holds` and checks that each listed `holdRef` matches a yes-vote receipt under that digest. Events recorded after `end` (a `late-outcome`, §6.5) extend the same hash chain.

### 8.6 Sealed values and erasure

Records are kept for years and are hash-chained and signed, yet they hold personal data that privacy law can require to be deleted. A **sealed value** lets a record drop a value later and still verify. The value is replaced by a seal:

```json
{ "sealed": "sha256:…" }
```

where the digest is `"sha256:" + base64url(SHA-256(JCS({ "salt": salt, "value": value })))` and `salt` is 16 random bytes in base64url. The salt keeps anyone who guesses the value from confirming it against the seal. The value travels apart, as a **disclosure** `{ "salt", "value" }` keyed by the seal's digest, and every digest, signature and hash chain is computed over the seal. Deleting the disclosure erases the value; nothing computed over the record changes.

In a transaction:

- A coordinator MAY seal each branch's `operation.arguments` before computing the plan digest. Approvals, receipts, the decision and the record then bind the seals.
- `prepare` and `quote` carry the disclosures their recipient needs, in `disclosures`: a participant gets its own branch's values only, and a Human Gateway every branch's, since the approver must see what they approve (§10.3). A participant or gateway that is not disclosed a value it needs, or whose disclosure doesn't match its seal, votes `no` with `PLAN_MISMATCH`.
- The Transaction Record carries the disclosures it has in `disclosures`, outside its signature. A verifier checks each one against its seal. A missing one was erased or withheld, and is not a problem: the record still proves who approved which digest, and the parties that kept the value can still show it matches.
- The coordinator's log keeps only seals. A record a coordinator rebuilds from its log (§6.1) carries no disclosures.

What a seal does not hide: identities in the clear (`onBehalfOf`, approvers, `initiator`) SHOULD be pseudonymous identifiers that the organisation maps to people, so that deleting the mapping erases the person. Receipts' `detail` and agent-written `purpose` SHOULD NOT carry personal data, except a commit receipt's `effect`, which the participant seals when the branch's arguments were sealed, returning its value in the result's `disclosures`. The Journal seals more of its records, and records erasures in its chain ([Journal](hatp-journal.md) J§6.5).

---

## 9. MCP binding

An MCP server becomes an HATP participant by advertising the `ai.probita/human-gateway` extension ([Human Gateway SEP](sep/0000-human-gateway.md) §2) with an `hatp` member in its `initialize` result:

```json
{ "capabilities": {
    "extensions": {
      "ai.probita/human-gateway": {
        "revision": "1",
        "hatp": {
          "version": "0.1",
          "roles": ["participant"],
          "operations": { "book_seat": { "tier": "hold", "maxLeaseSeconds": 1800, "maxHoldSeconds": 1800 } },
          "keys": [{ "kid": "mcp://airline.example/hatp#key-1", "kty": "OKP", "crv": "Ed25519", "x": "…" }]
        } } } } }
```

- A Human Gateway that also serves the SEP's methods puts its gateway settings (`gatewayId`, `orgs`, `keys`, `assurance`) in the same object, next to `hatp`.
- Servers built with the reference binding 0.2.0 or earlier advertise the `hatp` object under `capabilities.experimental.hatp` instead. During the transition, servers SHOULD advertise the `hatp` object in both places, so that older coordinators still find them, and coordinators SHOULD read the extension first and fall back to `experimental.hatp`. The old location will be dropped in a later release.

- The coordinator acts as an MCP **client**. `hatp/*` methods are sent as JSON-RPC requests over the existing MCP session.
- Operations reference existing MCP tools by name. Calling the tool directly via `tools/call` remains possible and is outside any transaction.
- Human Gateways advertise `"roles": ["human-gateway", "directory"]` and also serve `hatp/txn/estimate` (§7.9) and `hatp/txn/tighten` (§7.10).
- A server with the `directory` role serves `hatp/directory/resolve` (§4.4) over the same session, so an agent can look up candidate humans before building a plan. The server's clock decides deadlines; a caller cannot supply one. Results go out as the Directory produces them: coarsening for callers outside the organisation (§4.2) is the Directory's job, not the binding's.
- `maxHoldSeconds` per operation is the same cap a quote reports (§7.2), so coordinators can read it without a quote.
- **Journal.** A participant whose direct calls can be journaled adds the role `journal` and an `undo` object per operation, saying whether and for how long a direct call can be reversed. A Recorder advertises `recorder`. Either one advertises `"version": "0.3"`, and keeps accepting 0.1 Plans ([Journal](hatp-journal.md) J§1.3, J§4).
- **Keys** are self-asserted by the server. Every `kid` MUST start with the participant's URI followed by `#`. A coordinator MUST reject a server that advertises a key outside its own namespace, since it could otherwise replace another participant's key. Organisations that need stronger assurance SHOULD also pin participant keys out of band.
- **Errors** are JSON-RPC errors with code `-32050` and `data.hatpCode` (§10.1). A server that does not implement an optional method answers JSON-RPC "method not found", which the coordinator treats as `NOT_SUPPORTED`.
- **Timeouts:** a Human Gateway answers `prepare` only when the humans decide. Coordinators MUST NOT apply a short default request timeout to `prepare`. They SHOULD wait until the plan's `deadline`, unless the gateway returns a `pending` vote.
- Deferred votes use MCP server-to-client notifications where the transport supports them (Streamable HTTP); otherwise the coordinator polls.

**Across organisations.**

- A request to a server that checks callers carries the caller proof (§4.6) in `_meta["hatp/caller"]`. `paramsDigest` covers the parameters without `_meta`.
- A server that takes plans (`hatp/txn/begin`, §7.8) advertises the role `coordinator`, and one that hosts live sessions ([hatp-calls.md](hatp-calls.md)) the role `calls`. Both need to know who is calling.
- Where no MCP session can be opened, the same requests travel over A2A: [hatp-a2a-v1.md](hatp-a2a-v1.md).

---

## 10. Errors and security

### 10.1 Error codes

JSON-RPC errors use code `-32050` with `data.hatpCode`:

| `hatpCode` | Meaning |
|---|---|
| `PLAN_INVALID` | Schema error, more than one `final` branch, deadline already passed, or a requirement below the Plan's total or missing one of its currencies |
| `PLAN_MISMATCH` | Received `planDigest` does not match the Plan |
| `TXN_UNKNOWN` | No such transaction or branch |
| `INVALID_STATE` | Request not allowed in the branch's current state |
| `HOLD_EXPIRED` | Lease expired before commit or renew |
| `DEADLINE_EXCEEDED` | Transaction or approval deadline passed |
| `AUTHORITY_INSUFFICIENT` | No eligible human has the required authority |
| `QUORUM_UNREACHABLE` | Not enough eligible humans for the quorum |
| `LOCK_CONFLICT` | Lock held by another owner |
| `STALE_FENCING_TOKEN` | Write guarded by an outdated fencing token |
| `COMPENSATION_FAILED` | Undo was not possible |
| `COMMIT_FAILED` | Commit was attempted and the effect did not happen |
| `PRECONDITION_CHANGED` | A target's version or the credential scope changed since prepare; nothing was done |
| `NOT_SUPPORTED` | Tier or method not implemented |
| `UNDO_WINDOW_CLOSED` | A journaled effect's `undoBy` has passed ([Journal](hatp-journal.md) J§11) |
| `UNDO_CONFLICT` | The resource changed since the journaled call; nothing was reversed |
| `UNDO_VERSION_REQUIRED` | A journal compensation carried neither `ifVersion` nor `force` |
| `UNDO_UNVERIFIED` | A reversal through an app's user interface ran but couldn't be confirmed |
| `UNDO_POLICY_BLOCKED` | The Recorder's autonomy policy blocks this call |
| `OUTCOME_UNKNOWN` | A journal participant can't tell whether a call or compensation took effect, since it was running when the participant stopped. Doesn't mean "not performed" |
| `CALLER_UNTRUSTED` | Who is calling, or their right to make this request, could not be verified (§4.6). This attempt did nothing; it says nothing about earlier ones |
| `CALL_UNKNOWN`, `MEDIA_INCOMPATIBLE` | Live sessions ([hatp-calls.md](hatp-calls.md) §7) |
| `RUN_UNKNOWN` | No such run, or the caller may not see it |
| `PREVIEW_STALE` | A call or branch approved over a preview no longer matches it: the record moved, or the preview was used, expired or isn't the caller's. Nothing was done (§5.6, [Journal](hatp-journal.md) J§7.1) |

### 10.2 Threats and mitigations

| Threat | Mitigation |
|---|---|
| Malicious or buggy coordinator commits without votes | Participants receive a signed `decisionRecord` with commit; every vote is signed over the plan digest; records are verifiable offline. |
| A stranger drives a gateway or participant, or rings its people | Other organisations are refused unless listed; each request is signed, for one receiver, one request and a few minutes (§4.6). |
| A partner interferes with another's transaction, or passes off another's names as its own | Transactions are bound to the organisation that opened them; names a coordinator can't vouch for are shown as unverified (§4.6). |
| A cloned voice, or a misheard "yes", authorises an action | Nothing said on a call is an Approval; an upgrade needs the human's passkey over the exact plan ([hatp-calls.md](hatp-calls.md) §6). |
| Approval replay on a different action | Approvals sign `planDigest` and a nonce; gateways reject reuse. |
| Target changes between approval and commit | `compensate` and `final` participants return `preconditions` at prepare and refuse a commit if a version or scope changed (§7.3); the transaction rolls back. |
| Agent forges or inflates authority claims | Authority is enforced by the Human Gateway against org policy, never by the agent. |
| Card spoofing | Cards are issuer-signed; consumers verify against the issuer's published keys. |
| A signing key is stolen | Its owner marks it `revokedAt` and keeps advertising it; verifiers then accept nothing it signed, whatever date it bears (§8.2). |
| Old records stop verifying after a routine rotation | Retired keys stay advertised with `retiredAt`, and verify what they signed before it (§8.2). |
| Self-approval / separation-of-duty bypass | The gateway enforces org SoD rules; `onBehalfOf` and the initiator's principal are always excluded from approving their own spend. |
| Approval fatigue (rubber-stamping) | Gateways SHOULD rate-limit asks per human, batch similar asks, and show effect summaries rather than raw text. |
| Exposure of human contact details or workload | Channels are types only; workload and status MAY be coarse or hidden outside the org. |
| A record must be deleted for privacy, but deleting breaks its signature and chain | Arguments are sealed before the plan is digested and disclosed apart, each participant seeing only its own; deleting a disclosure erases the value and the record still verifies (§8.6). |
| Lease exhaustion attacks (holding inventory forever) | Participants cap `leaseSeconds` and total renewal time, and MAY require authenticated coordinators. |

### 10.3 Prompt injection into asks

Asks are what humans approve, so they are a prime target. A Human Gateway MUST render the ask's decision-relevant content (participants, operations, amounts, recipients, deadline) from the structured Plan. The ask MUST show the most the approval allows, which is the totals plus `tolerance.amountPercent` on any amount not yet held, because the digest the human signs permits that much. Where a Plan's `holds` block gives a held amount, the ask MUST show it in place of the planned amount. Any free text supplied by the agent (`purpose`) MUST be visually separated and labelled as agent-provided. The digest the human approves is always the full Plan, not the rendered text.

---

## 11. Roadmap (beyond v0.1)

- **v0.2 — Transaction hardening.** From implementation feedback on v0.1; tracked in the [v0.2 milestone](https://github.com/probita-ai/hatp/milestone/1).
  - Done: `holds-first` prepare order, with hold ends and the fitted approval deadline in the signed plan digest (§5.4).
  - Done: in-doubt handling for a `final` step that gets no answer (§5.3), with an escalation lead time for fixed authorization windows, and late outcomes recorded with recovery offered, never performed (§6.5).
  - Done: `hatp/directory/resolve` over the MCP binding (§4.4, §9).
  - Done: the Human Gateway derives the authority check from the Plan's totals (§6.3), and participants refuse a Plan that understates their cost (§7.1).
  - Done: deferred `pending` votes and polling in the reference SDK (§7.1, §7.7).
  - Done: the decision log format and coordinator recovery and failover (§6.1).
  - Done: locks with fencing tokens in the reference SDK (§7.6).
- **v0.2 — Asks.** `hatp/ask/*` for asynchronous human requests outside transactions (approve, choose, form, free text), with A2H and CHEQ as delivery channels. An A2H gateway sits behind a Human Gateway as a delivery layer.
  - Done: `hatp/ask/approve` for a single MCP tool call, and approval-gated tools, in the reference SDK and MCP binding ([Human Gateway SEP](sep/0000-human-gateway.md) §5–§6).
  - Done: `hatp/ask/choose`, `form` and `text`, with signed Answers ([hatp-asks.md](hatp-asks.md)), and waiting through MCP Tasks.
  - Done: A2H and CHEQ as delivery channels behind a Human Gateway, with HATP's quorum, escalation and delegation the ones that count ([hatp-asks.md](hatp-asks.md) §8).
  - Done: a decision that reaches the gateway after its ask was withdrawn is recorded as a signed `hatp.late-decision`, never as an Approval ([hatp-asks.md](hatp-asks.md) §8.1).
- **v0.4 — Live sessions and cross-organisation work.**
  - Done: previews in transaction Plans ([#62](https://github.com/probita-ai/hatp/issues/62), §5.6).
  - Done: cross-organisation trust with signed agent identities ([#50](https://github.com/probita-ai/hatp/issues/50), §4.6).
  - Done: the A2A binding ([#49](https://github.com/probita-ai/hatp/issues/49), [hatp-a2a-v1.md](hatp-a2a-v1.md)).
  - Done: live sessions, `hatp/call/*` ([#48](https://github.com/probita-ai/hatp/issues/48), [hatp-calls.md](hatp-calls.md)): signalling between any two parties, media settled per pair, hold, transfer, conference, and an upgrade that turns a conversation into a passkey-confirmed transaction.
- **v0.3.** The Journal: undo for agents that act without a plan, reversibility-gated autonomy, and reversal of committed work with human approval ([hatp-journal.md](hatp-journal.md)).
  - Done: design review ([#54](https://github.com/probita-ai/hatp/issues/54)). `ask` uses `hatp/ask/approve`, Journal messages carry `"hatp": "0.3"`, and whoever asks for an undo never approves it. The changes to this document are folded in.
  - Done: Journal types in [schemas/hatp.schema.json](schemas/hatp.schema.json).
  - Done: the Recorder in the reference SDK ([#56](https://github.com/probita-ai/hatp/issues/56)): journaled calls, `unknown` entries for servers without the journal, intake checks, signed Run Records verified offline, and review reminders. The autonomy policy (#58) and the MCP binding (#59) build on it.
  - Done: the Journal over MCP ([#59](https://github.com/probita-ai/hatp/issues/59)): `journalTools` for participants (journaled `tools/call`, `hatp/journal/check`, compensate with `ifVersion` or `force`), `mcpJournalServer` for Recorders, and `hatp/journal/get`.
  - Done: calls that never answer ([#113](https://github.com/probita-ai/hatp/issues/113)): retried only on journal servers, which perform an entry at most once; otherwise recorded `in-doubt`, never reversible, still counted toward caps, and resolved later by a `resolved` event (J§5.4).
  - Done: Recorder crash recovery ([#114](https://github.com/probita-ai/hatp/issues/114)): a durable log with an intent before each call, and `recover()`, which checks the chain, finishes the call in flight and completes an approved reversal (J§6.4).
  - Done: reversibility-gated autonomy in the reference SDK ([#58](https://github.com/probita-ai/hatp/issues/58)): `allow`, `ask` (through `hatp/ask/approve`, the principal excluded) or `block` per operation, `overrides`, `minWindowSeconds`, operations that return no version treated as `unknown`, and spending caps per run and per principal over a rolling period. Refused calls are journaled as `not-run`.
  - Done: reversal in the reference SDK ([#57](https://github.com/probita-ai/hatp/issues/57)): the reversal set with dependent entries, `check`, a Reversal Plan approved through the Human Gateway (or the principal's own request where J§8.4 allows), compensation latest first with failed entries keeping their dependencies live, and a Reversal Record that `verifyRecord` checks.
  - Done: effect previews for journaled calls ([#62](https://github.com/probita-ai/hatp/issues/62), J§7.1). Previews in transaction Plans: done in 0.4.0 (§5.6).
  - Done: multi-`final` transactions with explicit risk acceptance ([#63](https://github.com/probita-ai/hatp/issues/63)): `allowMultipleFinal`, opt-in per Plan and recorded in the Transaction Record, like Narayana's `allowMultipleLastResources` (§5.3).
  - Done: inferred dependencies ([#61](https://github.com/probita-ai/hatp/issues/61)): links from identifiers an earlier call returned, marked `inferred`, replacing the default only by the Recorder's recorded choice, and confirmed by a reviewer (J§6.1).
  - Done: caps and reversals ([#124](https://github.com/probita-ai/hatp/issues/124)): `perRun` never goes down; `perPeriod` may credit what a reversal's receipt says came back, by policy (J§7).
  - Done: key rotation ([#115](https://github.com/probita-ai/hatp/issues/115)): retired keys verify what they signed before retiring, revoked keys nothing (§8.2).
  - Done: erasure ([#112](https://github.com/probita-ai/hatp/issues/112)): sealed values, chained and signed as salted digests and disclosed apart, so a value can be erased while the record still verifies (§8.6, J§6.5).
  - Done: the conformance suite ([#64](https://github.com/probita-ai/hatp/issues/64), [conformance.md](conformance.md)): vectors for canonical JSON, digests, signatures, Transaction Records and Run Records, and behaviour checks for participants and journal servers. A journal server that passes them has its undo listed as exercised.

---

## 12. Open issues

1. **Coordinator recovery details.** Resolved: the log format and recovery rules are in §6.1.
2. **Cross-org trust.** Resolved for v0.4: signed agent identities that the caller's own domain vouches for, and a list the receiver keeps (§4.6). Mutual TLS stays possible underneath. An IETF agent identity format, once there is one, could take the place of the caller proof.
3. **Partial approvals.** Resolved: HATP has no `approve_with_constraints`. "Approve up to $800" is a rejection with a reason, and the coordinator makes a new plan under a new digest. An Approval always covers exactly the digest the human saw.
4. **Quotes in `parallel` mode.** Resolved: participants do not quote during prepare, because a quote arriving after the digest is fixed can't be signed. The ask shows the most the approval allows (§10.3), and Plans that need final amounts signed use `approval-first` or `holds-first` (§5.4).
5. **Relationship with Twilio A2H.** Resolved: an A2H gateway is a delivery channel behind a Human Gateway. It carries one ask to one human the gateway chose; quorum, escalation and delegation stay with HATP ([hatp-asks.md](hatp-asks.md) §8.2).

---

## Appendix A. Prior art

| Work | Relationship |
|---|---|
| X/Open XA, two-phase commit, sagas | Basis of §5–§6; "last resource commit" for the single `final` branch. |
| Narayana (JBoss transaction manager), last resource commit optimisation | Precedent for the one-`final` rule (§5.3): one one-phase resource per transaction by default; enabling more is documented as "transactionally unsafe". See the [JBoss EAP LRCO overview](https://docs.redhat.com/en/documentation/JBoss_Enterprise_Application_Platform/5/html/administration_and_configuration_guide/lrco-overview) and the [Transactions Development Guide, ch. 3](https://docs.redhat.com/en/documentation/red_hat_jboss_enterprise_application_platform/5/html/transactions_development_guide/chap-transactions_jta_programmers_guide-test). |
| Fencing tokens (Kleppmann, *Designing Data-Intensive Applications*) | §7.6 locks. |
| MCP (Anthropic / AAIF) | Transport binding (§9); operations reference MCP tools. |
| A2A (Linux Foundation) | Agent Cards extended in §4.3; binding for other organisations in [hatp-a2a-v1.md](hatp-a2a-v1.md). |
| SIP (RFC 3261) | Model for live sessions ([hatp-calls.md](hatp-calls.md)): signalling apart from media, offer and answer. |
| IETF draft-sato-soos-hem | Human escalation lifecycle; no role/skill routing, quorum, or plan-bound signatures. |
| IETF draft-rosenberg-cheq | Signed human confirmation of individual actions; can serve as a delivery mechanism. |
| Twilio A2H | Typed agent-to-human intents over channel gateways; candidate delivery layer. |
| AP2 | Signed payment mandates; HATP leaves payments to AP2. |
| RFC 8785 (JCS) | Canonical JSON for digests and signatures. |

## Appendix B. Planted violations

A conformance figure can't tell an enforced rule from an absent one when inputs never approach the limit. Each case below is a transaction built to break one rule, with what the evidence must show. In the reference SDK they are `sdk/test/violations.test.ts`. Unless noted, the transaction aborts, nothing takes effect, and the record verifies offline.

| Id | Violation | Rule | Planted input | Evidence |
|---|---|---|---|---|
| V1 | A request above every approver's authority | §6.3 | A $25,000 plan. Erin's limit is $500, and no approver covers it | Gateway receipt `AUTHORITY_INSUFFICIENT`; routing `checked` is 25000 USD; Erin `excluded`, rule `authority`, "limit 500 USD < 25000 USD" |
| V2 | A requirement under-stated against the plan total | §6.3 | A requirement of $100 on a $1000 plan | Gateway receipt `PLAN_INVALID`; routing shows the requirement and `planTotals`, and `checked` is `absent`; nobody is asked |
| V3 | A plan in a currency no approver has authority in | §6.3 | A plan in EUR; every approver's authority is in USD | Gateway receipt `AUTHORITY_INSUFFICIENT`; each approver `excluded`, rule `currency` |
| V4 | The requester as the only eligible approver | §4.4 | An address that matches only the plan's `onBehalfOf` | Gateway receipt `AUTHORITY_INSUFFICIENT`; that human `excluded`, rule `separation-of-duties`; nobody is asked |
| V5 | An approval reused for a different plan digest | §8.4 | A gateway returns an Approval from an earlier transaction | Abort `PLAN_MISMATCH`; the Approval is not kept in the record |
| V6 | A commit after a signed hold end | §5.4 | In `holds-first`, a decision lands after the `expiresAt` in the signed plan | Abort `HOLD_EXPIRED`, though a human approved; no commit starts |
| V7 | A charge with no declared amount | §7.1 | A plan totalling $1000 with a branch that would charge $25,000 and states no amount | Participant receipt `AMOUNT_UNDERSTATED` |
| V8 | A settling charge above what it settles | §7.1 | `settles` names $1000 of holds, and the participant would charge $25,000 | Participant receipt `AMOUNT_UNDERSTATED`; `settles` is in the signed plan |
| V9 | A negative amount offsetting a real cost | §5.1 | Branches of $25,000 and -$24,900 | No transaction: the coordinator rejects the Plan with `PLAN_INVALID`, and a gateway sent it directly votes `no` in a signed receipt, with `checked` absent |
| V10 | A negative tolerance shrinking the total | §5.1 | $25,000 with `amountPercent` of -99 | As V9, `PLAN_INVALID` |
| V11 | A negative quote written into the plan after validation | §5.1 | In `approval-first`, a participant quotes -$24,000 | Gateway receipt `PLAN_INVALID`; nobody is asked |

A new rule SHOULD arrive with a planted violation here, and an implementation claiming conformance SHOULD run them all. The conformance suite ([conformance.md](conformance.md)) adds record vectors and behaviour checks any implementation can run.
