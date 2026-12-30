# HATP — Human-Agent Transaction Protocol

An open protocol that lets AI agents **find the right human**, run **multi-step actions as one all-or-nothing transaction** across tool servers, and make a **human approval a signed vote** in that transaction.

> "Book the flight and hotel, add the calendar entry, charge the card — but only if a finance approver agrees within 15 minutes. Otherwise, nothing happens."

| Path | What |
|---|---|
| [spec/hatp-v0.1.md](spec/hatp-v0.1.md) | Protocol spec v0.1: Discovery, Transactions, Evidence, MCP binding |
| [spec/schemas/hatp.schema.json](spec/schemas/hatp.schema.json) | JSON Schema for all core types |
| [spec/hatp-a2a-v1.md](spec/hatp-a2a-v1.md) | HATP over A2A, for other organisations' gateways, participants and coordinators |
| [spec/hatp-calls.md](spec/hatp-calls.md) | Live sessions: calls between humans and agents, and their upgrade to a transaction |
| [sdk/](sdk/) | TypeScript reference SDK, [`hatp-protocol`](https://www.npmjs.com/package/hatp-protocol) on npm (zero runtime dependencies, Node ≥ 23.6) |
| [mcp/](mcp/) | MCP binding, `hatp-mcp`: participants and Human Gateways as MCP servers |
| [demo/](demo/) | Trip-booking demos: a browser approver, and tool servers over MCP |

## Human Cards

Agents find people the way they find other agents. A2A publishes an Agent Card for each agent; HATP publishes a **Human Card** for each person who can make decisions. The card lists what the person may approve, how fast they usually answer, who covers for them, and which kinds of channel reach them. A directory signs every card.

<p align="center"><img src="docs/human-card.svg" alt="Human Card for Bob Chen: finance-approver at acme.com, may approve spend up to $10,000, reachable over slack, sms and voice, decides within 15 minutes, delegates to Carol, signed by directory.acme.com" width="720"></p>

Agents address people by role, not by name: `human://acme.com/role/finance-approver?quorum=1-of-3&exclude=human://acme.com/dana`. The Human Gateway uses the cards to choose who to ask, and escalates to a delegate when someone misses their SLA. See [spec §4](spec/hatp-v0.1.md) for the full card format, addressing and resolution rules.

An agent finds an organisation the way a browser finds its keys: at a well-known URL. `https://acme.com/.well-known/human-card.json` names acme.com's Directory and Human Gateway and lists the keys that sign its Human Cards. It describes no individual person, and contact details stay inside the gateway.

```json
{
  "hatp": "0.1",
  "org": "acme.com",
  "issuers": [{ "id": "https://directory.acme.com", "keys": [{ "kid": "https://directory.acme.com#2026-1", "kty": "OKP", "crv": "Ed25519", "x": "…" }] }],
  "directory": { "participant": "mcp://gateway.acme.com/hatp", "mcp": "https://gateway.acme.com/mcp" },
  "gateway":   { "participant": "mcp://gateway.acme.com/hatp", "mcp": "https://gateway.acme.com/mcp" }
}
```

The document can only speak for the domain that serves it: `org` must match the host. See [spec §4.5](spec/hatp-v0.1.md).

## How it works

A transaction is two-phase commit in which the human is one more participant. In phase 1 every tool server gets ready without doing anything lasting, and the approver signs a digest of the exact plan. Phase 2 starts only after every participant votes yes and the coordinator has durably logged the decision. A single "no" from anyone, the human included, releases everything.

```mermaid
sequenceDiagram
    autonumber
    participant C as Coordinator
    participant A as Airline (hold)
    participant P as Payments (final)
    participant G as Human Gateway
    actor H as Approver

    rect rgba(127,127,127,0.08)
    Note over C,H: Phase 1: prepare. Nothing irreversible happens.
    C->>A: prepare(plan, digest)
    A-->>C: yes, seat held until lease expiry
    C->>P: prepare(plan, digest)
    P-->>C: yes, card checked but not charged
    C->>G: prepare(plan, digest)
    G->>H: ask, rendered from the plan
    H-->>G: approve
    G-->>C: yes + approval signed over the digest
    end

    C->>C: log COMMIT durably

    rect rgba(127,127,127,0.08)
    Note over C,H: Phase 2: commit. Irreversible step first, holds last.
    C->>P: commit, card charged
    C->>A: commit, hold becomes ticket
    end
```

If any vote is "no", or a deadline passes, the coordinator logs ABORT, releases every hold and withdraws the open asks. The result is a signed, hash-chained Transaction Record that anyone can verify offline.

### Fitting the human into the hold window

A held seat or card authorization only lasts so long, and the human's decision time comes out of that window. The coordinator plans around it:

```mermaid
flowchart TD
    start(["Plan has holds and approvals"]) --> set{"prepareOrder set in the plan?"}
    set -- yes --> keep["Use it"]
    set -- no --> ask["Quote each hold: maxHoldSeconds<br/>Estimate each approval group:<br/>worst case along its escalation chain"]
    ask --> fits{"slowest group ≤<br/>shortest hold − commit time − margin?"}
    fits -- yes --> par["parallel:<br/>hold and ask at the same time"]
    fits -- no --> af["approval-first:<br/>human approves quotes,<br/>holds placed afterwards"]
    keep --> which{"Which order?"}
    which -- "parallel / approval-first" --> vote
    which -- holds-first --> hf["holds-first:<br/>place every hold, then sign each hold's end<br/>and a decideBy fitted inside it"]
    par --> vote["Each hold vote returns its holdHorizon"]
    vote --> tight["Tighten each waiting group's deadline to<br/>horizon − reserve<br/>(never later than the signed decideBy)"]
    tight --> done{"Decided in time?"}
    hf --> done
    done -- yes --> commit(["Commit"])
    done -- no --> abort(["Abort: DEADLINE_EXCEEDED,<br/>every hold released"])
```

*reserve* is commit time plus a safety margin, plus the escalation lead time when the plan has an irreversible step (next section).

The chosen order is written into the plan before the human signs it. A tightened deadline only ends the wait sooner: the approval stays bound to the plan the human saw. In **`holds-first`** the holds are placed before anyone is asked, so their ends are known: they go into the plan the human signs, along with an approval deadline fitted inside them, and no commit may start past them. If what is left is too short for the approver's escalation chain, the coordinator aborts before asking anyone. The spec covers the details in §5.4, §7.9 and §7.10.

### When the irreversible step doesn't answer

If the `final` step's commit times out, the card may or may not have been charged. Capturing the holds or voiding them would each be a guess, so the transaction is **in doubt**: the holds stay live while the coordinator retries the idempotent commit, which doubles as a status query.

```mermaid
flowchart TD
    nf(["final step: commit sent, no answer"]) --> doubt["IN_DOUBT<br/>holds stay live and are renewed,<br/>commit retried with backoff"]
    doubt -- result --> cap(["capture holds → COMMITTED"])
    doubt -- HATP error --> rb(["roll back → ABORTED"])
    doubt -- "no answer by<br/>earliest hold end − leadSeconds − reserve" --> na["NEEDS_ATTENTION<br/>holds left live; a human has<br/>leadSeconds to capture or void"]
    na --> poll["keep asking, slowly,<br/>until an answer or give-up"]
    poll --> late["record the late outcome<br/>and where each hold stands"]
    late --> offer["offer recovery, never perform it:<br/>capture-holds · linked-transaction ·<br/>undo-final · roll-back"]
```

A card authorization usually has a fixed window (Stripe's `capture_before`, for example), so a human needs time to act before it ends. The plan's `escalation.leadSeconds` sets that time, and the coordinator escalates that far ahead. If the airline answers after an authorization lapsed, the coordinator records it and offers a **linked transaction** with its own approval. It never re-charges on its own: re-authorizing a card is merchant initiated, so unless the plan recorded the payer's off-session consent up to that amount (`recovery.offSessionReauth`), the payer has to be brought back. See spec §5.3 and §6.5.

## Run it

From the repo root (an npm workspace with `sdk/` and `mcp/`):

```bash
npm install
npm run build          # hatp-mcp and the MCP demo use the built hatp-protocol
npm test               # protocol and MCP binding tests
npm run typecheck

# Interactive: open http://localhost:4321 and act as the approver
node demo/trip.ts

# Non-interactive scenarios
node demo/trip.ts --auto
node demo/trip.ts --auto --scenario=hotel-sold-out   # one NO vote → every hold released
node demo/trip.ts --auto --scenario=card-declined    # irreversible step fails → calendar compensated, holds released
node demo/trip.ts --auto --scenario=escalate         # approver misses SLA → routed to delegate

# Approve with a real passkey (human-signed): enrol one in the browser, then start
node demo/trip.ts --passkey

# Airline and hotel as separate MCP server processes over stdio
npm run demo:mcp

# An approval-gated charge_card and a paid tool (Human Gateway SEP)
npm run demo:gated

# Undo part of an agent's run from the browser: open http://localhost:4322
npm run demo:undo
npm run demo:undo -- --auto                       # undo from step 2 and approve, no browser
npm run demo:undo -- --auto --scenario=conflict   # someone edits the deal first → UNDO_CONFLICT, nothing overwritten
```

Each browser-demo run writes a signed, hash-chained Transaction Record to `demo/out/` and verifies it offline.

### Releasing

Bump `version` in `sdk/package.json` and/or `mcp/package.json` in a PR. When it merges, the [Release workflow](.github/workflows/release.yml) builds and tests, then publishes every version that isn't on npm yet, `hatp-protocol` first. It uses npm trusted publishing, so no npm token is stored in GitHub, and each release carries provenance linking it to the commit that built it.

## SDK at a glance

```ts
import { createCoordinator, createResourceParticipant, createHumanGateway, Directory } from "hatp-protocol";

const airline = createResourceParticipant({ id, signer, operations: {
  book_seat: { tier: "hold", prepare: placeHold, commit: ticket, abort: releaseHold },
}});
const gateway = createHumanGateway({ id, signer, directory, channel /* Slack, SMS, web… */ });
const coordinator = createCoordinator({ id, signer, participants, gateways: { "acme.com": gateway.id } });

const record = await coordinator.run(plan);   // COMMITTED | ABORTED | NEEDS_ATTENTION
```

### Over MCP

An existing MCP server becomes a participant with one call, and the coordinator reaches it through an MCP client:

```ts
import { serveHatp, mcpParticipant, mcpDirectory } from "hatp-mcp";

// In the tool server, before connecting it:
serveHatp(mcpServer, airline, { version: "0.1", roles: ["participant"],
  operations: { book_seat: { tier: "hold", maxHoldSeconds: 1800 } }, keys: [signer.publicJwk] });

// In the coordinator, after connecting an MCP client to it:
const remoteAirline = mcpParticipant("mcp://airline.example/hatp", client, { keyring });

// An agent looking up who can approve, from a gateway that also serves its Directory:
const candidates = await mcpDirectory("mcp://gateway.acme.com/hatp", gatewayClient)
  .resolve({ address: "human://acme.com/role/finance-approver", requirement: { action: "approve.spend", amount: { value: 2140, currency: "USD" } } });
```

## Prior art

HATP's transaction model is classic two-phase commit with the human as a voter. The single irreversible step follows the **last resource commit** technique from XA transaction managers. [Narayana](https://narayana.io/) (the JBoss transaction manager) enforces the same one-last-resource rule by default and calls the override "transactionally unsafe". Discovery builds on A2A Agent Cards, and the transport is MCP. Spec [Appendix A](spec/hatp-v0.1.md) lists the rest.

## Roadmap

Shipped in 0.1.x, after feedback on the draft:

- Holds report how long they can last (`holdHorizon`), and the coordinator plans the human wait around it: it chooses `parallel` or `approval-first` from the clock, shortens the approval deadline to fit the tightest hold, and renews holds while the human decides.
- An MCP binding (`hatp-mcp`): participants and Human Gateways as MCP servers. Both packages are on npm.
- Guidance on choosing a tier: a reservation whose confirm can still fail is `final`, not `hold`.

Shipped in 0.1.3, toward the [v0.2 milestone](https://github.com/probita-ai/hatp/milestone/1):

- **In-doubt final step:** a timeout is no longer treated as a failure. Holds stay live while the coordinator retries the idempotent commit, and it escalates `escalation.leadSeconds` before the first hold ends.
- **Late outcomes:** after escalating, the coordinator keeps asking, records a late answer, and offers recovery without performing it.
- **`holds-first` mode:** hold ends and a fitted approval deadline go into the signed plan.
- **Directory resolution over MCP** (`hatp/directory/resolve`).
- **Organisation discovery** at `/.well-known/human-card.json`: an organisation's Directory, Human Gateway and card issuer keys.

Shipped in 0.2.0:

- **Authority from the plan:** the gateway checks the plan's totals plus tolerance, not the requirement the agent stated.
- **Who was passed over:** records show who was eligible, who was excluded, and by which rule, signed by the gateway and recomputed by `verifyRecord`.
- **Real costs:** participants refuse a plan that understates what they will charge, and `settles` states each amount once.
- **Honest asks:** humans see the most an approval allows, and held amounts in `holds-first`.
- **Planted violations:** a transaction built to break each rule, in spec Appendix B.

Upgrading from 0.1? See [the upgrade notes](sdk/README.md#upgrading-from-01).

Shipped in 0.2.1, completing the [v0.2 milestone](https://github.com/probita-ai/hatp/milestone/1) apart from A2H and CHEQ channels:

- **Humans can take hours:** a gateway answers `prepare` with a signed `pending` vote, and the coordinator polls `hatp/txn/status`.
- **Recovery:** `recover(readFileLog(path))` finishes transactions a crashed coordinator left, from its decision log.
- **Locks with fencing tokens:** `createLockManager` and `createFencingGuard`, and `hatp/lock/*` over MCP.
- **Approval of one tool call** ([Human Gateway SEP](spec/sep/0000-human-gateway.md)): `hatp/ask/approve` returns a signed approval bound to the exact call. It is addressed to the server that runs the tool and expires.
- **Approval-gated tools:** with `gateTools`, a server refuses a gated tool without a valid approval, before it runs. An approval works once, and not with other arguments. Paid tools are covered too: the approval fixes the price and payee, and `paymentTermsProblem` lets the payer check them.
- **Questions:** `hatp/ask/choose`, `form` and `text` ([spec/hatp-asks.md](spec/hatp-asks.md)) return signed Answers. Humans can decline, which passes the question on.
- **MCP Tasks:** asks can wait through a task instead of an open request, and cancelling one withdraws it from the humans.
- **Human Cards as MCP resources**, served as their issuer signed them.
- **A conformance scenario** for the SEP (18 planted violations, SEP Appendix A), and `npm run demo:gated`.

Upgrading from 0.2.0? See [the upgrade notes](sdk/README.md#upgrading-from-020).

Shipped in 0.2.2 (`hatp-protocol` only), closing the v0.2 milestone:

- **Late decisions are on the record:** a human who approves after `decideBy`, after their SLA passed, or after the ask was cancelled, leaves a trace. `gateway.recordLate(askId, decision)` signs a `hatp.late-decision` with `counted: false`. It never becomes an Approval or Answer, and `verifyRecord`, quorum counting and the approval gate all refuse it. `gateway.lateDecisions()` reads them back.
- **A2H and CHEQ as delivery channels** ([spec/hatp-asks.md](spec/hatp-asks.md) §8): behind a Human Gateway they carry one ask to one human the gateway chose. HATP's quorum, escalation and delegation are the ones that count.

Upgrading from 0.2.1? See [the upgrade notes](sdk/README.md#upgrading-from-021).

Shipped in 0.2.3, the last 0.2 feature release. From here 0.2 gets only bug and security fixes, and new work goes into v0.3.

- **Fixed: deadlines more than 24.8 days away.** `setTimeout` fires at once for longer delays, so such a plan or ask failed immediately with `DEADLINE_EXCEEDED`, and a deferred vote could be forgotten and asked again. Every timer derived from a deadline, SLA, lease or poll interval now uses `setLongTimeout`.
- **Fixed: a channel that ignores `signal`** could hold an ask, and the gateway, past `decideBy` forever. The gateway now stops waiting on its own.
- **Fixed: an ask through MCP Tasks whose `signal` was already aborted** was still delivered to the humans.
- **A gateway can restart:** with `stateLog` (`GatewayFileLog`), `gateway.recover(readGatewayLog(path))` restores deferred votes, withdrawn asks and late decisions. A vote that was still open is asked again under its signed deadline.
- **Late decisions over MCP:** `hatp/ask/lateDecisions` and `mcpHumanGateway(client).lateDecisions({ txnId })`. Records are checked against the gateway's keys.
- **Demos:** `charge_card` reports what it will charge, so the participant's cost check runs in the demos too.

Upgrading from 0.2.2? See [the upgrade notes](sdk/README.md#upgrading-from-022).

Shipped in 0.3.0: the Journal, undo for agents that act without a plan ([spec/hatp-journal.md](spec/hatp-journal.md)), in `hatp-protocol` and over MCP in `hatp-mcp`.

- **Recorder:** `createRecorder` journals an agent's direct tool calls with their undo information in one hash chain, and signs Run Records that `verifyRunRecord` checks offline. A call to a server without the journal is recorded as `unknown`, and never as reversible.
- **Undo with approval:** `recorder.reverse()` takes entries back, together with everything built on them, after a human approves a Reversal Plan. It never silently overwrites newer work. Whoever asks for an undo never approves it.
- **Autonomy by reversibility:** the organisation's policy lets the agent act freely on what can be undone, and asks before anything that can't, through `hatp/ask/approve`. The person the agent acts for never approves its calls. Spending caps apply per run and per person.
- **Reviews and reminders** before each undo window closes.
- **Over MCP** (#59): `journalTools` makes an MCP server a journal participant (journaled `tools/call`, `hatp/journal/check`, compensate with `ifVersion` or `force`). `mcpJournalServer` lets a Recorder journal any MCP server, and `serveJournalRuns` serves Run Records.
- **Calls that never answer** (#113): a call is retried only on a journal server, which performs an entry at most once. If it still gets no answer, it is recorded `in-doubt`. Such an entry is never reversible, still counts toward spending caps, and can be resolved later with `recorder.resolve()`. An HATP error from the server is recorded as `not-run`.
- **Crash recovery** (#114): with `log: new RecorderFileLog(path)`, `recorder.recover(readRecorderLog(path))` rebuilds runs and checks their chains, and refuses any run whose log doesn't check out. It finishes the call that was in flight and completes a reversal that had been approved.
- **Schema:** Journal types in [spec/schemas/hatp.schema.json](spec/schemas/hatp.schema.json).

Upgrading from 0.2.3 or 0.3.0-beta.1? See [the upgrade notes](sdk/README.md#upgrading-to-030).

Shipped in 0.3.1: tool servers that survive restarts, and what the Journal promised in public review.

- **Durable tool servers** (#126): `journalState({ store: new JournalFileStore(path), recover: readJournalStore(path) })` in `hatp-mcp`. After a restart, a repeated call gets its first answer and never runs again, and earlier calls can still be undone. A call or undo cut off by the restart is answered with the new `OUTCOME_UNKNOWN`, never run twice, and the Recorder records it in doubt. The Recorder also stops asking again once a tool server may have forgotten the call.
- **Reminders in the Run Record** (#127): each reminder and escalation is chained as a `reminded` event before it goes out, so an audit can tell a window that closed quietly from one that closed after everyone was told. An in-doubt call that turns out reversible is told to the principal at once.
- **Late decisions reach the requester** (#130): the gateway pushes each one to the session whose ask it was. Pass `onLateDecision` to `mcpHumanGateway` or `mcpParticipant`. Nothing changes because of one; asking again is a new ask.
- **Whose memory the Recorder can't see** (#128): `createRecorder({ memory(agent) })`, and Reversal Plans name those agents in `unseenMemory`.
- **Undo that has been tried** (#129): with `requireExercisedUndo`, a `compensate` operation asks until its undo has worked once.

Upgrading from 0.3.0? See [the upgrade notes](sdk/README.md#upgrading-to-031).

Shipped in 0.3.2: the Journal end to end over MCP, with an unmodified agent.

- **The Recorder as an MCP proxy** (#122): `serveRecorderProxy(server, recorder, { backends, run })` in `hatp-mcp`. The agent connects to the Recorder instead of its tool servers and sees their tools. Every call is journaled and gated by the policy. Compensation tokens stay with the Recorder.
- **Undo over MCP** (#121): `hatp/journal/reverse` answers with the Reversal Plan at once, and `hatp/txn/status` follows the reversal to its signed record. In the SDK: `recorder.startReversal()`, `recorder.reversal(id)` and `recorder.reversalDone(id)`. A session may ask only as itself, and two reversals never take back the same entry.
- **The undo demo** (#60): `npm run demo:undo`. Dana undoes an agent's run from step 2 in the browser, and Erin approves it. The meeting and the deal change are reversed, the email is listed as not reversible, and `--scenario=conflict` shows `UNDO_CONFLICT` when someone edits the deal first.

Upgrading from 0.3.1? See [the upgrade notes](sdk/README.md#upgrading-to-032).

Shipped in 0.3.3: the rest of the 0.3.x plan.

- **A conformance suite** (#64, [spec/conformance.md](spec/conformance.md)): vectors for canonical JSON, digests, signatures and whole records, valid and planted, that any implementation can load. `checkParticipant` and `checkJournalServer` send real requests to your own server and report each rule. A journal server that passes has its undo listed as exercised, ready for `exercisedUndo`.
- **Effect previews** (#62): before a human approves a call, the tool server shows a signed dry run of what it will change, labelled `exact` or `predicted`. The approval covers it, the call is refused if the record moved since, and the Run Record notes where the result differs.
- **Erasure** (#112): with `seal`, the Recorder chains salted digests of arguments, effects, approvals and previews, and keeps the values in a vault. `recorder.erase()` deletes them and the record still verifies. A coordinator with `seal` does the same for Plan arguments, and each participant sees only its own.
- **Key rotation** (#115): `rotateSigner` retires a key; retired keys verify what they signed before, revoked keys nothing.
- **More than one final step** (#63): `allowMultipleFinal`, with the approver shown which steps could end half done.
- **Inferred dependencies** (#61): a call that uses an identifier an earlier call returned is linked to it, marked `inferred`, and a reviewer can confirm the link.
- **Caps and reversals** (#124): `creditReturned` lets a `perPeriod` cap count what a reversal gave back.

Upgrading from 0.3.2? See [the upgrade notes](sdk/README.md#upgrading-to-033).

Shipped in 0.4.0: work across organisations, and live sessions.

- **Previews in transaction Plans** (#62, spec §5.6): before the human approves, each step without a hold gives a signed dry run of what it will change. It goes into the plan the human signs, the step refuses if the record moved since, and the record notes where the result differed.
- **Trust across organisations** (#50, spec §4.6): every request is signed by the calling agent, whose own domain vouches for its key. `createTrustGuard` admits only the partners you list, within limits you set, and nobody can touch another organisation's transaction. The approver sees which organisation is really asking.
- **The A2A binding** (#49, [spec/hatp-a2a-v1.md](spec/hatp-a2a-v1.md)): a coordinator can enlist another organisation's Human Gateway or participant over A2A 1.0, and an agent can submit a plan to another organisation's coordinator and follow it as an A2A task.
- **Live sessions** (#48, [spec/hatp-calls.md](spec/hatp-calls.md)): any human or agent can dial another, with hold, transfer, conference and a data channel between agents. Nothing said on a call approves anything: an *upgrade* turns it into a transaction the human confirms with a passkey.

Upgrading from 0.3.3? See [the upgrade notes](sdk/README.md#upgrading-to-040).

Next: feedback from real use across organisations. See spec [§11](spec/hatp-v0.1.md) for the roadmap and [§12](spec/hatp-v0.1.md) for open issues.

## Status and known gaps (0.4.0)

- Cross-organisation trust has been tested between local servers, not yet between real organisations. A partner's limits apply to the amounts its plans declare, and participants check that a plan declares their real cost. A key revoked at the partner's domain is noticed within `cacheSeconds` (5 minutes by default).
- A trust guard keeps used proofs, and which organisation opened each transaction, in memory. Give it durable `bindings`, or after a restart it refuses to commit transactions prepared before it. Several replicas need shared `bindings`, and each keeps its own list of used proofs: a replayed request can reach another replica, where HATP's idempotent methods limit what it does.
- Over MCP, `trust` doesn't cover `hatp/ask/*`, `hatp/journal/*` or `tools/call`. Those have no A2A binding yet either, and a late decision isn't pushed over A2A.
- A call service does the signalling only. Voice and video need your own WebRTC, SIP or telephony. Calls live in the memory of one process and don't survive a restart.
- A coordinator that takes plans from others (`createCoordinatorService`) keeps in memory who submitted what. After a restart, `recover` finishes the transactions, but their initiators can no longer ask about them.

- A coordinator recovers from its decision log (`recover`, `readFileLog`), and a gateway from its `stateLog` (`recover`, `readGatewayLog`). An ask waiting through an MCP task does not survive a gateway restart: the task stays `working` until the requester gives up at `decideBy`. Without `pending`, a gateway holds `prepare` open, and a restart drops it: the coordinator's `prepare` fails and the transaction aborts.
- A deferred vote that was still open at a restart is asked again from the start. A human who clicked while the gateway was down has to decide again.
- A participant's cost is only checked if its operation reports `amount` from `prepare`. The spec requires this, but nothing can detect an operation that doesn't.
- Approvals in the demo are `gateway-attested` with a simulated click unless you run it with `--passkey`, which approves with a real passkey in the browser (`human-signed`, spec §8.4.1).
- A Recorder recovers from its log (`recover`, `readRecorderLog`), and still reports reversals that ended before the crash. A reversal that was still waiting for approval at a crash is abandoned: nothing was compensated, and it has to be asked for again.
- The Recorder proxy forwards tools only. An agent that also needs a server's resources or prompts has to reach them some other way, which skips the journal for them. It doesn't pass on cancellation: a call the agent cancels still runs, and is journaled.
- A tool server keeps compensation tokens, and the record that makes a repeated call safe, in `journalState`. Since 0.3.1 that can be durable (`JournalFileStore`), so a restart neither loses the undo nor runs a repeated call twice. Without a store it stays in memory. A server running as several replicas needs one shared store, which the file store isn't (spec J§14, open issue 9).
- Erasure needs the values in one place to delete them. `DirectoryVault` is a directory on one machine. A Recorder's log and a coordinator's log hold only seals, but a Transaction Record a coordinator rebuilds from its log carries no disclosures. `callDigest` is unsalted, so whoever guesses a call's exact arguments can confirm the guess (J§6.5).
- A tool server keeps the previews it issued in memory. After a restart, a call approved over an earlier preview is refused with `PREVIEW_STALE` and has to be approved again.
- The bare npm name `hatp` is taken by an unrelated package; this SDK is published as `hatp-protocol`.
