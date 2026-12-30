# hatp-protocol

Reference SDK for **HATP**, the Human-Agent Transaction Protocol. It lets an AI agent run several tool calls as **one all-or-nothing transaction**, with a **human approval as a signed vote** over the exact plan.

> "Book the flight and hotel, add the calendar entry, charge the card — but only if a finance approver agrees within 15 minutes. Otherwise, nothing happens."

- **Coordinator:** runs two-phase commit across tool servers and humans, and emits a signed, hash-chained Transaction Record anyone can verify offline.
- **Resource participants:** wrap a tool as `hold`, `compensate` or `final` tier, depending on what it can guarantee.
- **Human Gateway and Directory:** route approvals by role, authority and SLA, escalate to delegates, and fit the human's deadline inside how long holds last.

To run participants and Human Gateways as MCP servers, add [`hatp-mcp`](https://www.npmjs.com/package/hatp-mcp). This is a draft protocol: the spec and the API may change.

## Install

```bash
npm install hatp-protocol
```

Requires Node 23.6 or later. There are no runtime dependencies.

## How it works

The human is one more participant in a two-phase commit. In phase 1 every tool server gets ready without doing anything lasting, and the approver signs a digest of the exact plan. Phase 2 starts only after every participant votes yes and the coordinator has durably logged the decision. A single "no" from anyone, the human included, releases everything.

<p align="center"><img src="https://raw.githubusercontent.com/probita-ai/hatp/main/docs/two-phase.svg" alt="Sequence diagram. Phase 1, prepare: the airline holds a seat, payments checks the card without charging it, and the Human Gateway asks the approver, who approves; the gateway returns an approval signed over the plan digest. The coordinator logs COMMIT durably. Phase 2, commit: the card is charged first, then the seat hold becomes a ticket." width="800"></p>

### Tiers: what each tool can promise

| Tier | Prepare | Commit | If the transaction aborts | Example |
|---|---|---|---|---|
| `hold` | Places a hold with a lease | Turns the hold into the effect; guaranteed while the lease runs | Hold released | Card authorization, a seat the airline guarantees to ticket |
| `compensate` | Validates only | Performs the effect, returns an undo token | Undone with `compensate` | Calendar event, CRM update |
| `final` | Validates only | Performs an irreversible effect | Never ran | Card capture, external email, a booking whose confirm can still fail |

Phase 2 runs `compensate` steps first, then the single `final` step, then the holds. The irreversible step runs while every hold is still guaranteed, so a failure anywhere before the holds leaves nothing behind except undone steps. A plan may contain **at most one** `final` step: with two, whichever ran second could fail after the first had taken effect. This is the "last resource commit" rule from XA transaction managers.

A `compensate` or `final` dry run can return `preconditions` (each target's version and the credential scope it relied on). Give the operation an `observe` handler, and the participant refuses the commit with `PRECONDITION_CHANGED` if anything changed after the human approved; the coordinator then rolls the transaction back.

## Example

One seat hold and one finance approver:

```ts
import { createCoordinator, createHumanGateway, createResourceParticipant, createSigner, Directory, KeyRing, newTxnId, signCard, verifyRecord } from "hatp-protocol";
import type { HumanChannel, Plan } from "hatp-protocol";

const keyring = new KeyRing();
const signer = (id: string) => { const s = createSigner(id); keyring.add(s.publicJwk); return s; };

// A directory of signed Human Cards
const issuer = signer("https://directory.acme.com");
const directory = new Directory([issuer.publicJwk]).add(signCard({
  id: "human://acme.com/bob", displayName: "Bob", org: "acme.com", roles: ["finance-approver"],
  authority: [{ action: "approve.spend", maxAmount: { value: 10000, currency: "USD" } }],
  channels: ["web"], keys: [], issuer: issuer.id,
}, issuer));

// Deliver asks over Slack, SMS, a web page… This one approves immediately.
const channel: HumanChannel = { deliver: async () => ({ decision: "approve", method: "demo" }) };
const gateway = createHumanGateway({ id: "mcp://gateway.acme.com/hatp", signer: signer("mcp://gateway.acme.com/hatp"), directory, channel });

const airline = createResourceParticipant({
  id: "mcp://airline.example/hatp", signer: signer("mcp://airline.example/hatp"), maxHoldSeconds: 1800,
  operations: { book_seat: {
    tier: "hold",
    async prepare() { return { ok: true, holdRef: "HLD-1", amount: { value: 412, currency: "USD" } }; },
    async commit() { return {}; },   // turn the hold into a ticket
    async abort() {},                // release the hold
  } },
});

const coordinator = createCoordinator({
  id: "agent://acme.com/coordinator", signer: signer("agent://acme.com/coordinator"),
  participants: (id) => [airline, gateway].find((p) => p.id === id), gateways: { "acme.com": gateway.id }, keyring,
});

const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const plan: Plan = {
  hatp: "0.1", txnId: newTxnId(), initiator: "agent://acme.com/travel-bot", deadline: inMin(30),
  branches: [{ branchId: "flight", participant: airline.id, tier: "hold", operation: { tool: "book_seat", arguments: { seat: "14C" } }, amount: { value: 412, currency: "USD" } }],
  approvals: [{ groupId: "finance", address: "human://acme.com/role/finance-approver", quorum: { required: 1 }, requirement: { action: "approve.spend", amount: { value: 412, currency: "USD" } }, decideBy: inMin(15) }],
};

const record = await coordinator.run(plan);       // COMMITTED | ABORTED | NEEDS_ATTENTION
console.log(record.state, verifyRecord(record, keyring).ok);
```

## Fitting the human into the hold window

A held seat or card authorization only lasts so long, and the human's decision time comes out of that window. Each hold reports its **horizon**, the latest it will be honored, renewals included. The plan's `prepareOrder` decides how the coordinator plans around it:

<p align="center"><img src="https://raw.githubusercontent.com/probita-ai/hatp/main/docs/prepare-order.svg" alt="Flowchart. If the plan doesn't set prepareOrder, the coordinator quotes each hold and estimates each approval group's worst case along its escalation chain, then picks parallel if the slowest group fits inside the shortest hold minus the reserve, otherwise approval-first. A prepareOrder set in the plan is used as is. Parallel holds and asks at the same time and tightens deadlines to each horizon; approval-first has the human approve quotes before holds are placed; holds-first places every hold first and signs each hold's end and a fitted deadline into the plan." width="800"></p>

| `prepareOrder` | When to use it | What the human signs |
|---|---|---|
| `parallel` | Holds last longer than the approver needs | The plan. Waiting deadlines are tightened to each hold's horizon as it reports it, and holds are renewed while the human decides. |
| `approval-first` | Holds are too short for the approver | Quoted amounts, and the most tolerance allows. Holds are placed after approval; a price past `tolerance.amountPercent` aborts. |
| `holds-first` | You want the approval to record exactly how long the holds last | The plan plus a `holds` block: each hold's `holdRef`, amount and end, and an approval deadline fitted inside the earliest end. No commit starts past a signed end. If what is left is too short for the escalation chain, nobody is asked. |
| *(unset)* | | The coordinator chooses `parallel` or `approval-first` from the clock and writes its choice into the plan. |

## When the irreversible step doesn't answer

If the `final` commit times out, the effect may or may not have happened: the card may have been charged and the response lost. Capturing the holds or voiding them would each be a guess, so the transaction is **in doubt**.

<p align="center"><img src="https://raw.githubusercontent.com/probita-ai/hatp/main/docs/in-doubt.svg" alt="Flowchart. A final step with no answer puts the transaction IN_DOUBT: holds stay live and the idempotent commit is retried. A result captures the holds (COMMITTED); an HATP error rolls back (ABORTED); no answer by the escalation time leads to NEEDS_ATTENTION with holds left live. The coordinator keeps asking slowly, records any late outcome with each hold's state, and offers recovery options it never performs: capture-holds, linked-transaction, undo-final, roll-back." width="800"></p>

- **Lead time.** Card authorizations often have a fixed window (Stripe's `capture_before`, for example), and a person needs hours to act, not seconds. Set `escalation.leadSeconds` in the plan, or `escalationLeadSeconds` on the coordinator as a default. The coordinator escalates that far before the first hold ends, and every deadline derived from a hold reserves the same time. A hold too short for it aborts the transaction before anything commits.
- **Late outcomes.** After escalating, the coordinator keeps asking the `final` step (every `latePollMs`, until `lateGiveUpSeconds`). A late answer is added to the Transaction Record with where each hold stands, and `onLateOutcome` receives the updated record and the recovery options.
- **Recovery is offered, never performed.** Capturing again or undoing the effect are new actions that need fresh consent. A `linked-transaction` option says whether the payer must be present: re-authorizing a lapsed card is merchant initiated, so it needs the payer unless the plan recorded off-session consent covering the amount in `recovery.offSessionReauth`.

```ts
const coordinator = createCoordinator({
  id, signer, participants, gateways, keyring,
  escalationLeadSeconds: 4 * 3600,
  onLateOutcome(record, recovery) {
    // e.g. recovery = [{ kind: "linked-transaction", recoveryOf: record.plan.txnId, branches: ["flight"], payerPresent: true }]
    notifyOps(record.plan.onBehalfOf, record.events.at(-1), recovery);
  },
});
```

## Amounts and authority

The agent writes the plan, so the gateway doesn't take its word for how much is being approved.

- **The gateway checks the plan's totals, not the stated requirement.** It adds up the branches' amounts per currency, plus `tolerance.amountPercent`, and checks authority against that. A requirement below the total, or missing one of the plan's currencies, gets `PLAN_INVALID`. Currencies are never converted.
- **State each amount once.** A branch that pays for other branches names them in `settles` and has no `amount` of its own, so the money isn't counted twice:

  ```ts
  { branchId: "charge", participant: payments.id, tier: "final", operation: { tool: "charge_card", arguments: { card: "corp-dana" } }, settles: ["flight", "hotel"] }
  ```

- **Return `amount` from `prepare` if your operation moves money.** The gateway only sees amounts the plan declares; your operation knows the real cost. If that's above the planned amount plus tolerance, or the plan states none, the participant votes `no` with `AMOUNT_UNDERSTATED` and releases any hold. An operation that doesn't report `amount` isn't checked.
- **Show `ask.summary.maxTotals`.** It's the most the approval allows, which is what the human really signs for. In `holds-first`, asks show the held amounts.
- **Amounts and tolerance can't be negative.** Money coming back is a separate transaction, never a credit in the same plan.

## Finding an organisation

Each organisation publishes `https://{org}/.well-known/human-card.json`, which names its Directory and Human Gateway and lists the keys that sign its Human Cards. `fetchDiscovery` fetches and checks it, including that the document's `org` matches the host it came from:

```ts
import { createCoordinator, Directory, fetchDiscovery, gatewaysFrom, issuerKeys } from "hatp-protocol";

const acme = await fetchDiscovery("acme.com");       // https://acme.com/.well-known/human-card.json
const directory = new Directory(issuerKeys(acme));   // accepts only cards acme.com's issuers signed
const coordinator = createCoordinator({ id, signer, participants, keyring, gateways: gatewaysFrom([acme]) });
// acme.directory?.mcp and acme.gateway?.mcp say where to open MCP sessions (see hatp-mcp).
```

To publish one, serve a JSON document of type `OrgDiscovery`; `validateDiscovery(doc, org)` checks it before you do.

## Working with other organisations

Your domain vouches for your agents' keys, and each side lists which organisations it deals with (spec §4.6). Say `travel.example` runs a coordinator that needs an approval from someone at `acme.com`. Travel lists its coordinator in its discovery document:

```json
"agents": [{ "id": "agent://travel.example/coordinator", "roles": ["coordinator"], "keys": [{ "kid": "agent://travel.example/coordinator#key-1", "…": "…" }] }]
```

Acme serves its Human Gateway over [A2A](../spec/hatp-a2a-v1.md), to its partners only:

```ts
import { createServer } from "node:https";
import { a2aListener, createA2AService, createHumanGateway, createTrustGuard } from "hatp-protocol";

const id = "mcp://gateway.acme.com/hatp";
const gateway = createHumanGateway({ id, signer, directory, channel, pending: {} });   // HTTP can't wait for a human
const trust = createTrustGuard({ self: id, partners: {
  "travel.example": { actions: ["approve.spend"], maxAmounts: [{ value: 5000, currency: "USD" }] },
} });
const service = createA2AService({ id, url: "https://gateway.acme.com/a2a", keys: [signer.publicJwk], trust, participant: gateway, participantRole: "human-gateway" });
createServer(tls, a2aListener(service)).listen(443);
```

Travel connects to it from Acme's discovery document:

```ts
import { a2aParticipant, connectOrg, createCoordinator, fetchDiscovery, gatewaysFrom } from "hatp-protocol";

const acme = await fetchDiscovery("acme.com");
const acmeGateway = a2aParticipant(await connectOrg(acme.gateway, { signer, keyring }));
const coordinator = createCoordinator({ id: signer.id, signer, keyring, gateways: gatewaysFrom([acme]), participants: (id) => [airline, acmeGateway].find((p) => p.id === id) });
```

- `signer.id` must be the `agent://` id your document lists. Anyone not listed, over a limit, or replaying a request is refused before anybody is asked.
- **In your channel,** show `ask.summary.coordinator` when its `org` isn't the approver's own, and mark the names in `unverified`: they are only that coordinator's word.
- Give the guard durable `bindings` where the gateway's or participant's own state is durable.
- The same guard works over MCP: `serveHatp(server, participant, capability, { trust })` in `hatp-mcp`.
- To take plans from other organisations' agents, pass `coordinator: createCoordinatorService({ coordinator })`. They submit with `a2aCoordinator(peer).run(plan)`.

## Live sessions

A call service lets humans and agents dial each other ([spec/hatp-calls.md](../spec/hatp-calls.md)). It does the signalling and the data channel; you bring the voice or video (WebRTC, SIP, a telephony provider) in `ring`:

```ts
import { createCallClient, createCallService } from "hatp-protocol";

const calls = createCallService({ id, signer, directory, coordinator,
  async ring(invite, human, signal) { /* ring their phone; resolve when they answer */ return { accept: true, media: [{ kind: "voice", protocol: "webrtc", description: { sdp } }] }; },
});
const call = createCallClient((method, params) => calls.handle(method, params, { caller: "agent://acme.com/travel-bot" }));

const { callId } = await call.invite({ to: "human://acme.com/role/finance-approver", offer: [{ kind: "voice", protocol: "webrtc", description: { sdp } }], purpose: "Boston trip" });
// … they talk, and agree on a trip …
await call.upgrade({ callId, plan });   // asks the human for their passkey, over the exact plan
```

What is said on a call approves nothing. The plan needs an approval group addressed to a human on the call, with `assurance: "human-signed"`. `call.record({ callId })` returns the signed Call Record, with digests of what was sent and no content; `verifyCallRecord` checks it. Across processes, pass an A2A peer's `request`, or `mcpRequester` from `hatp-mcp`, to `createCallClient`.

## Evidence

Every vote, approval and outcome is signed (Ed25519) over a SHA-256 digest of the canonical plan (RFC 8785). An approval records who decided, how they were authenticated, and everyone who was asked on the way. `verifyRecord(record, keyring)` checks the record offline: every signature, the hash chain of events, that each participant voted yes on the same plan, that each approval group reached its quorum, and that each approver is among the humans the gateway asked.

A record also shows who was passed over. The gateway's prepare receipt carries `detail.routing`: the requirement, the plan's totals, the amounts checked, and a result for everyone the address matched, even if nobody was eligible.

```json
{ "planTotals": [{ "value": 1000, "currency": "USD" }],
  "checked":    [{ "value": 1000, "currency": "USD" }],
  "humans": [
    { "id": "human://acme.com/alice", "result": "asked" },
    { "id": "human://acme.com/bob",   "result": "eligible" },
    { "id": "human://acme.com/dana",  "result": "excluded", "rule": "separation-of-duties" },
    { "id": "human://acme.com/erin",  "result": "excluded", "rule": "authority", "detail": "limit 500 USD < 1000 USD" }
  ] }
```

`checked` is `"absent"` when no amount check ran, which is never a pass. `verifyRecord` recomputes it from the plan, so a gateway can't record a check it didn't make. For records read outside your organisation, pass `pseudonym` to `createHumanGateway`: humans who weren't asked get a stable pseudonym and lose their `detail`. This happens before signing, so a gateway produces one view per record.

Approvals are `gateway-attested` by default. For `human-signed` approvals, put a passkey on the human's card (`webauthnKeyFromSpki`), set `assurance: "human-signed"` on the approval group, and have your channel return the WebAuthn assertion over `ask.challenges[decision]` as `webauthn` in its decision. The gateway verifies it before signing. Pass `{ cards: directory }` to `verifyRecord` (and `cards` to the coordinator) to check passkey signatures too.

## API at a glance

| Export | What it does |
|---|---|
| `createCoordinator(opts)` | `run(plan)` drives a transaction and resolves with the signed Transaction Record. `idle()` resolves when no late-outcome polling is left, and holds the process open until then; polling alone doesn't. `recover(readFileLog(path))` finishes transactions a crashed coordinator left, from its log. |
| `createResourceParticipant(opts)` | Wraps tool operations as `hold`, `compensate` or `final`. Idempotent commits, leases, horizons, presumed abort. |
| `createHumanGateway(opts)` | Resolves `human://` addresses, delivers asks over your `HumanChannel`, escalates on SLA, enforces quorum and separation of duties. With `pending`, a slow decision is a `pending` vote that the coordinator polls through `status`. |
| `gateway.askApprove(req, { principal })` | Approval of one MCP tool call (Human Gateway SEP §5): the same routing, escalation and passkeys, signed over the action digest, addressed to the gated server and expiring. Needs `deliverAction` on the channel. |
| `gateway.recordLate(askId, decision)`, `gateway.lateDecisions(filter?)` | A decision a channel receives after its ask was withdrawn (deadline, missed SLA, cancel): signed as a `hatp.late-decision`, never counted. Options `lateWindowSeconds` (default 86 400) and `onLateDecision`. |
| `stateLog`, `GatewayFileLog`, `readGatewayLog`, `gateway.recover(items)` | A gateway that restarts keeps its deferred votes, withdrawn asks and late decisions. A vote still open at the restart is asked again under its signed deadline. |
| `createRecorder(opts)`, `verifyRunRecord` | The Journal's Recorder (v0.3, [spec/hatp-journal.md](../spec/hatp-journal.md) J§5–J§6): `startRun`, `call` (forwards a tool call with journal context and records it), `acknowledge`, `review`, `closeRun` and `get` (the signed Run Record). A call to a server without the journal is recorded as `unknown`. Entries that fail an intake check are kept, marked `unresolved`. Reminders before each undo window closes go to `onReminder`, and each one, escalations included, is chained into the run as a `reminded` event first. When an in-doubt call resolves into one that can be undone, the principal is told at once (`reason: "resolved"`). With `autonomy: { policy, gateway }`, each call is allowed, asked for (`hatp/ask/approve` for that exact call, never approved by the run's principal) or blocked by its undo class (J§7). Spending caps per run and per principal turn `allow` into `ask`. With `requireExercisedUndo`, so does a `compensate` operation whose undo has never worked: until it is listed in `exercisedUndo` or reversed once through this Recorder. A call that doesn't run is journaled as `not-run`, and the policy's digest is in every run header. With `reversal: { gateway, approver }`, `reverse(runId, { scope, requestedBy, reason, force })` takes entries back (J§8): it adds the entries that depend on them, checks each, has a Reversal Plan approved through the Human Gateway, and compensates the latest first. The result is a signed Reversal Record, which `verifyRecord` checks. `startReversal` returns the plan at once instead (J§10.2), and `reversal(id)` / `reversalDone(id)` follow it. Pass `memory(agent)` to say whose memory goes through the Recorder (`recorded`, `unrecorded`, default `unknown`); each plan's `unseenMemory` names the agents its readers-since list can't see into. `verifyRunRecord` checks the Recorder's signature, gap-free `seq`, one hash chain over entries and events, call digests, participant receipts and resolutions, offline. A call that gets no answer is retried on a journal server and otherwise recorded `in-doubt`. `resolve(runId, entryId)` asks again later (J§5.4). |
| `log`, `RecorderFileLog`, `readRecorderLog`, `recorder.recover(items)` | A Recorder that restarts keeps its runs (J§6.4). An intent is logged before each call leaves. `recover` checks each run's chain, finishes the call in flight (asking a journal server again, or recording it in doubt), and completes a reversal whose decision was logged. |
| `JournalServer`, `executeReceipt`, `callDigest`, `undoProblem` | The tool-server side: what a journal participant returns with a call (J§5.2), and the checks a Recorder runs on its declarations (J§4). |
| `setLongTimeout(fn, ms)` | `setTimeout` for any delay. `setTimeout` itself fires at once past 24.8 days. |
| `gateway.askQuestion(req, { principal, signal })`, `verifyAnswer`, `answerChallenge` | Questions outside transactions: `choose`, `form` and `text` ([spec/hatp-asks.md](../spec/hatp-asks.md)). A decline passes the question on; answers are validated, then signed. Needs `deliverQuestion` on the channel. |
| `createApprovalGate`, `actionDigest`, `toolDigest`, `paymentTermsProblem` | What a gated server checks before a tool runs (SEP §6), and the check a payer runs on a paid tool's terms (SEP §6.1). |
| `Directory`, `signCard` | Issuer-signed Human Cards and ranked resolution by role, skill, authority and load. `list()` returns cards as issued, without live fields. |
| `fetchDiscovery`, `validateDiscovery`, `issuerKeys`, `gatewaysFrom` | An organisation's `/.well-known/human-card.json`: its Directory, Gateway and card issuer keys. |
| `createTrustGuard(opts)`, `signRequest` | Who may call, across organisations (spec §4.6): checks each request's caller proof against the caller's own domain, and your limits for that partner. |
| `createA2AService`, `a2aListener`, `connectA2A`, `connectOrg`, `a2aParticipant`, `a2aCoordinator` | HATP over A2A 1.0 ([spec/hatp-a2a-v1.md](../spec/hatp-a2a-v1.md)), both sides. |
| `createCoordinatorService({ coordinator })` | Takes plans from other agents: `hatp/txn/begin` and `hatp/txn/status` (spec §7.8). |
| `createCallService`, `createCallClient`, `verifyCallRecord` | Live sessions ([spec/hatp-calls.md](../spec/hatp-calls.md)). |
| `signPlanPreview`, `operationDigest`, `branchDeviation` | Previews in transaction Plans (spec §5.6). |
| `verifyRecord(record, keyring, { cards? })` | Offline verification of a Transaction Record, including routing; with `cards`, also checks passkey signatures. |
| `planTotals`, `plannedAmount`, `authorityAmounts`, `routingCheck`, `amountProblem` | What a plan spends and what must be checked, computed the same way by every party. |
| `approvalChallenge`, `verifyHumanSignature`, `webauthnKeyFromSpki` | Passkey approvals (spec §8.4.1). |
| `createLockManager`, `createFencingGuard` | Locks with fencing tokens (spec §7.6). Give a participant `fencing` and an operation `fenced`, and a write with a stale token is refused. |
| `createSigner`, `KeyRing`, `planDigest`, `rotateSigner` | Keys, signatures and the plan digest. `rotateSigner` retires a key: it still verifies what it signed before (spec §8.2). |
| `seal`, `opened`, `MemoryVault`, `DirectoryVault` | Sealed values (spec §8.6, J§6.5): records chain and sign a salted digest, and carry the value apart as a disclosure that can be erased. |
| `signPreview`, `previewDeviation`, `previewProblem` | Effect previews (J§7.1): a participant's signed dry run of one call, and the comparison with what the call did. |
| `checkParticipant`, `checkJournalServer` | The conformance suite's behaviour checks ([spec/conformance.md](../spec/conformance.md)), run against your own participant or journal server. A passing journal server's undo is listed in `exercised`. |

## Upgrading to 0.4.0

**From 0.3.3**, code that runs keeps running. What to know:

- **Previews in Plans.** If a `compensate` or `final` operation has a `preview` handler and the plan has an approval group, the coordinator asks for a preview before anyone approves, and writes it into the plan. Such an operation also needs `observe`. Turn it off with `createCoordinator({ previews: false })`. A plan you submit must not carry `preview` itself. Give the gateway `participantKeys` so it can check previews, and show `summary.lines[].preview` in your channel.
- **Commit results** may carry `effect`. If it differs from the preview, the record gets a `deviation` event and `onDeviation` is called. Nothing is undone.
- **New error codes:** `CALLER_UNTRUSTED`, `CALL_UNKNOWN`, `MEDIA_INCOMPATIBLE`. If you treat an `HatpError` from a commit as proof that nothing happened, use `provesNotPerformed(e)` instead: `CALLER_UNTRUSTED` refuses only one attempt, and `OUTCOME_UNKNOWN` never was such proof.
- **Discovery documents** may have `agents`, and `a2a` and `keys` on an endpoint. `fetchDiscovery` now gives up after 10 seconds (`timeoutMs`).
- **Asks** may carry `summary.coordinator` and `summary.fromCall`. If you serve gateways to other organisations, your channel must show the first.
- **`hatp-mcp` 0.4.0** needs `hatp-protocol` 0.4.0.

## Upgrading to 0.3.3

**From 0.3.2**, nothing you use stops working. What to know:

- **New event and error types.** `RunEvent` has `confirmed` (a reviewer confirmed an inferred link) and `erased`. `HatpCode` has `PREVIEW_STALE`. Add them if you `switch` over either.
- **Links.** A call that uses an identifier an earlier call returned now gets an `inferred` link to it, in place of that entry's `default` link (J§6.1). With `inferredLinks: "replace-default"`, inferred links are a call's only links. `recorder.confirmLink()` turns one into `confirmed`.
- **The Recorder log** has a new item, `ids`, holding the identifiers each result returned. If you read the log yourself, expect it.
- **`verifyRecord` checks event `seq`** is gap-free. Records from earlier versions always were.
- **Keys** may carry `retiredAt` or `revokedAt`, and `KeyRing` and `verifyObject` honour them: a retired key verifies only what it signed before, a revoked key nothing. `rotateSigner(old)` returns the next signer and the retired key to keep advertising.
- **Previews:** a `JournalServer` may offer `preview`. The Recorder asks for one before it asks a human to approve a call, and the approval covers it (`Action.preview`). `signPreview` signs one; `previewDeviation` compares one with a result.
- **Erasure:** `createRecorder({ seal: { vault } })`, `recorder.erase(runId, { entries, by })`, and `createCoordinator({ seal: true })`. Run and Transaction Records then carry `disclosures`, outside the signature; `opened(value, record.disclosures)` reads a sealed value. With a log, the Recorder needs a durable vault (`DirectoryVault`).
- **Plans** may have more than one `final` branch with `allowMultipleFinal` and an approval group (spec §5.3). A failure after an earlier final emits `half-done` and ends `NEEDS_ATTENTION`.
- **Caps:** `spend.creditReturned` lets `perPeriod` count what a reversal says came back. A compensate hook in `hatp-mcp` may return `returned`.
- **Conformance:** `checkParticipant`, `checkJournalServer`, and the vectors in [spec/conformance](../spec/conformance.md).
- **`hatp-mcp` 0.3.3** needs `hatp-protocol` 0.3.3.

## Upgrading to 0.3.2

**From 0.3.1**, nothing you use stops working. What's new:

- **`recorder.startReversal(runId, req)`** returns the Reversal Plan as soon as it is built (`{ state: "PREPARING", reversalId, plan, planDigest }`, or `NOTHING_TO_REVERSE`). Approval and compensation go on in the background. `recorder.reversal(id)` says where a reversal stands, and `recorder.reversalDone(id)` waits for it to end. `reverse()` still waits for the end, as before.
- **An entry is in at most one unfinished reversal.** A second request lists it in `notReversible` ("already in reversal …") instead of compensating it again.
- **`reverse` and `startReversal` check the request:** `requestedBy` and a well-formed `scope` are required (`PLAN_INVALID`).
- **The Recorder log** has a new item, `reversal-ended`, holding the signed Reversal Record, so a restarted Recorder still reports reversals. If you read the log yourself, expect it.
- **`hatp-mcp` 0.3.2** needs `hatp-protocol` 0.3.2.

## Upgrading to 0.3.1

**From 0.3.0**, nothing you use stops working. What to know:

- **`OUTCOME_UNKNOWN`** is a new `HatpCode`, the only one that doesn't mean "not performed": the participant can't tell whether a call or compensation took effect. The Recorder records it in doubt. Add it if you `switch` over `HatpCode`.
- **A refused compensation after one that got no answer** is now `unknown`, not `failed`: the lost attempt may have reversed it.
- **`resolve` and recovery** no longer send a call again after 24 hours, or after its undo window if longer, from when it was logged: the tool server may have forgotten it and would run it twice. `resolve` throws `INVALID_STATE` instead.
- **Reminders:** `Reminder` has `reason` (`window` or `resolved`), and each one is chained as a `reminded` `RunEvent` first. If you `switch` over `RunEvent`, add it.
- **`ReversalPlan.unseenMemory`**, `AskSummary.reversal.unseenMemory`, and `HumanGateway.onLate` are new.
- **`hatp-mcp` 0.3.1** needs `hatp-protocol` 0.3.1. Tool servers: give `journalState` a store to survive restarts (see the hatp-mcp README).

## Upgrading to 0.3.0

**From 0.2.3**, nothing you use changes. 0.3.0 adds:
- the Journal (`createRecorder`, `verifyRunRecord` and friends);
- its error codes in `HatpCode`;
- the receipt phases `execute` and `check`;
- `AskSummary.reversal`.

`verifyRecord` also accepts Reversal Records.

- **Typed switches:** if you `switch` exhaustively over `HatpCode` or `Phase`, add the new members.
- **`hatp-mcp` 0.3.0** needs `hatp-protocol` 0.3.0, and carries the Journal over MCP.
- **Gateways and coordinators first:** a 0.2 gateway refuses Reversal Plans, and a 0.2 coordinator doesn't use a server whose capability says `0.3` (spec J§1.3).

**From 0.3.0-beta.1:**
- **A call that throws** used to be recorded as an `unknown` entry marked `unresolved`. Now:
  - an `HatpError` is the participant refusing, and the entry is `not-run`;
  - anything else is no answer. A journal server is asked again, and if it still doesn't answer, the entry is `in-doubt` (spec J§5.4).

  The error the agent gets carries the entry as `error.entry`.
- **Journal servers must perform an entry at most once.** If you implement `JournalServer` with the `journal` role, a repeated `runId` and `entryId` must return the same result without running again. `journalTools` in `hatp-mcp` does this for you.
- **`RunReview` has `inDoubt`.** `RunEvent` has a `resolved` variant, and `JournalEntry.outcome` can be `in-doubt`. Apply a resolution with `resolvedEntry(entry, event)`.
- **Restarts:** pass `log: new RecorderFileLog(path)` to `createRecorder`, and call `recorder.recover(readRecorderLog(path))` once at startup, before taking calls. Check `refused` in its result: runs whose log fails a check are listed there and not restored. If the log fails to write during a run, that run refuses further calls until you restart and recover.
- **Attempts time out:** a call with no answer within `inDoubt.timeoutMs` (default 120 s) counts as no answer.

## Upgrading from 0.2.2

Nothing you use changes. 0.2.3 fixes bugs and adds.

- **Long deadlines work.** A plan or ask with a deadline more than 24.8 days away no longer fails at once. If you worked around it with shorter deadlines, you can drop the workaround.
- **Channels:** a channel that never settles `deliver` after `signal` aborts no longer stalls the gateway. Channels should still stop waiting on abort.
- **Restarts:** pass `stateLog: new GatewayFileLog(path)` to `createHumanGateway`, and call `gateway.recover(readGatewayLog(path))` once at startup, before serving requests.
- **`hatp-mcp` 0.2.2** adds `hatp/ask/lateDecisions` and needs `hatp-protocol` 0.2.3.

## Upgrading from 0.2.1

Nothing you use changes. 0.2.2 only adds.

- **Late decisions:** when your channel gets a click for an ask it was told to stop waiting on (its `signal` aborted), pass it to `gateway.recordLate(ask.askId, decision)` instead of dropping it. Unknown or still-open asks throw `TXN_UNKNOWN`.
- **`verifyRecord`** now reports any entry in `approvals` whose `type` isn't `hatp.approval`. Records your gateway signed are unaffected.
- **`hatp-mcp` 0.2.1 works with `hatp-protocol` 0.2.2.**

## Upgrading from 0.2.0

Nothing you use changes. 0.2.1 only adds, and 0.2.0 and 0.2.1 parties work together.

- **Channels:** `deliverAction` (tool-call approvals) and `deliverQuestion` (questions) are optional methods on `HumanChannel`. Without them, `askApprove` and `askQuestion` answer `NOT_SUPPORTED`, and transactions are unaffected.
- **`hatp-mcp`:** servers now advertise the HATP capability under `capabilities.extensions["ai.probita/human-gateway"]`, and at the old `experimental.hatp` too, so 0.2.0 coordinators still find them. Clients read either location. The old location will be dropped in a later minor release.
- **`hatp-mcp` 0.2.1 needs `hatp-protocol` 0.2.1.**

## Upgrading from 0.1

The wire version stays `hatp: "0.1"`, and 0.1 coordinators work with 0.2 gateways and participants.

- **Upgrade gateways first.** A 0.2 coordinator with a 0.1 gateway still commits, but `verifyRecord` fails because the receipt has no routing.
- **Records from 0.1 fail `verifyRecord` in 0.2**, with "no routing in the gateway's prepare receipt". Keep a 0.1 install to verify old records.
- **Plans accepted before can now be rejected:** a requirement below the plan's total or missing one of its currencies, a negative amount or tolerance, or an invalid `settles`.
- **Tolerance counts toward authority.** A $1000 plan at 2% needs an approver who covers $1020.
- **Declare charges.** Use `settles` on a branch that pays for others, and return `amount` from `prepare` in operations that move money. A plan that gives a charge its own `amount` on top of the holds it pays for now counts that money twice.
- **A price jump above tolerance is now `AMOUNT_UNDERSTATED`** from the participant, not `AMOUNT_CHANGED` from the coordinator. The hold is already released, so a re-ask places it again.

## Learn more

- [Spec v0.1](https://github.com/probita-ai/hatp/blob/main/spec/hatp-v0.1.md): transactions §5–§7, late outcomes and recovery §6.5, evidence §8, planted violations in Appendix B
- [Repository and the trip-booking demo](https://github.com/probita-ai/hatp)

## License

Apache-2.0
