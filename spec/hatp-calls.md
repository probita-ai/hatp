# HATP live sessions: `hatp/call/*`

**Status:** Working draft, since 0.4.0. Builds on [HATP v0.1](hatp-v0.1.md) (written § with a "v0.1" prefix below).

Some decisions need a conversation. In a live session any party, `human://` or `agent://`, dials another, as in SIP: ring, answer, hold, transfer, conference, hang up. And when the people and agents on the line agree on something, the session is *upgraded* to a transaction, where the human approves with a passkey.

## 1. What this layer is, and isn't

A **call service** does the signalling: who is on the line, in which media, and what happened when. It doesn't carry sound or pictures. Voice and video flow outside HATP, between endpoints the parties' media descriptions set up (WebRTC, SIP, a telephony provider). Only the data channel, between parties that both take `data`, goes through the service.

**Nothing said on a call is an Approval.** Not a spoken yes, not a message on the data channel, not a transcript. Only §6 leads to one.

## 2. Parties and legs

Each party has a **leg** (`L1`, `L2`, …; `L1` is the caller). A leg is `ringing`, `active`, `held`, `unanswered` or `left`.

- Every request acts for the caller the binding authenticated (v0.1 §4.6, §9). A party named inside a request is never believed. A service that can't tell who is calling MUST answer `CALLER_UNTRUSTED`.
- Someone who isn't on a call gets `CALL_UNKNOWN`, the same as for a call that doesn't exist.
- `from`, on an incoming call, is the verified party. `purpose` is the caller's own text, and channels MUST label it so.

**Dialling a human.** The address is resolved as for an ask: a role or pool rings the best-placed human who has a `voice`, `web` or `push` channel, then their delegates, then the next candidate (v0.1 §6.3). Each rings for at most `ringSeconds`. The view and the record show the address dialled and who answered. They MUST NOT show who was tried and didn't answer: when a person was away is not the caller's business.

**Dialling an agent.** An agent can be reached while it listens: `hatp/call/listen` marks it reachable for a while and returns the calls ringing it now. An agent that isn't listening is `unreachable` at once.

## 3. Methods

| Method | Request | Does |
|---|---|---|
| `hatp/call/invite` | `to`, `offer`, `purpose?` | Starts a call and rings `to`. Answers at once with the view |
| `hatp/call/listen` | | For an agent: be reachable, and get the calls ringing it |
| `hatp/call/answer` | `callId`, `leg`, `accept`, `media?` | For an agent: pick up or decline |
| `hatp/call/status` | `callId`, `after?` | The view, with the data sent since message `after` |
| `hatp/call/hold`, `resume` | `callId` | Puts the caller's own leg on hold, and back |
| `hatp/call/add` | `callId`, `to`, `offer?` | Conference: rings another party into the call |
| `hatp/call/transfer` | `callId`, `to`, `offer?` | Rings `to`, and leaves once they have answered |
| `hatp/call/send` | `callId`, `data` | Sends data to every other party that takes data |
| `hatp/call/upgrade` | `callId`, `plan` | §6 |
| `hatp/call/bye` | `callId` | Hangs up. Twice is harmless |
| `hatp/call/record` | `callId` | The signed Call Record (§5) |

Most of them answer with the **view**: the call as that party sees it.

```json
{ "callId": "call_7c0e…", "state": "active", "leg": "L1",
  "legs": [
    { "leg": "L1", "address": "agent://acme.com/travel-bot", "party": "agent://acme.com/travel-bot", "state": "active", "media": ["voice", "data"] },
    { "leg": "L2", "address": "human://acme.com/role/finance-approver", "party": "human://acme.com/bob", "state": "active", "media": ["voice"] } ],
  "pairs": [{ "a": "L1", "b": "L2", "media": ["voice"] }],
  "descriptions": { "L2": [{ "kind": "voice", "protocol": "webrtc", "description": { "sdp": "…" } }] },
  "messages": [], "transactions": [] }
```

- A call ends when fewer than two parties are on the line and nobody is ringing. `endedBecause` is `hung-up`, `no-answer`, `declined`, `unreachable`, `incompatible-media` or `time-limit`.
- **Hold.** A party on hold gets no data until it resumes, and then gets what it missed.
- **Transfer.** The transferring party stays on until the new party answers, so a failed transfer never strands the other side.
- Services SHOULD limit how many calls one party may have open, how many parties a call may have, and how long it may last. A person's phone is not a queue.

## 4. Media negotiation

A party lists the media it can use, best first: `{ "kind": "voice" | "video" | "data", "protocol"?, "description"? }`. `description` belongs to the protocol (an SDP offer or answer, for instance). HATP passes it to the other parties and never interprets or records it. An answer takes some or all of the kinds offered; one that takes others is refused with `MEDIA_INCOMPATIBLE`.

Media are settled **per pair**: what both sides have, in the order of the one who joined first, except that two agents that share `data` use it first. So in a conference two agents exchange data while each talks with the human.

## 5. The Call Record

The service keeps the events of each call in a hash chain (v0.1 §8.1; the first `prevHash` is `sha256:genesis`) and signs it for any party that was on the call:

```json
{ "type": "hatp.call", "callId": "call_7c0e…", "issuer": "mcp://calls.acme.com/hatp", "issuedAt": "…",
  "events": [
    { "seq": 0, "at": "…", "type": "started", "data": { "leg": "L1", "party": "agent://acme.com/travel-bot", "media": ["voice", "data"] }, "prevHash": "sha256:genesis" },
    { "seq": 1, "at": "…", "type": "invited", "data": { "leg": "L2", "address": "human://acme.com/role/finance-approver", "by": "L1" }, "prevHash": "sha256:…" },
    { "seq": 2, "at": "…", "type": "answered", "data": { "leg": "L2", "party": "human://acme.com/bob", "media": ["voice"] }, "prevHash": "sha256:…" }
  ],
  "signature": { … } }
```

Event types are `started`, `invited`, `answered`, `unanswered`, `held`, `resumed`, `transferred`, `left`, `message`, `upgraded`, `upgrade-ended` and `ended`. Only `upgrade-ended` may follow `ended`.

The record MUST NOT hold audio, video, transcripts or media descriptions. A `message` event has the digest of the data, not the data. The digest is unsalted, so someone who can guess a short message can confirm the guess.

A verifier checks the signature, the chain, that `seq` has no gaps, and that each event could follow the ones before it: nobody is held who wasn't on the line. A Call Record shows what the service says happened on the line. It is not evidence of consent.

## 6. Upgrade to a transaction

A party on the call submits a Plan with `hatp/call/upgrade`. The service:

1. MUST refuse it unless the caller is the plan's `initiator`, and `onBehalfOf`, if given, is in the caller's own organisation (v0.1 §7.8);
2. MUST refuse it unless at least one approval group is addressed to a human who is active on this call and sets `"assurance": "human-signed"` (v0.1 §8.4.1);
3. writes `"fromCall": <callId>` into the plan before it is digested, so the digest, every Approval and the Transaction Record name the call;
4. hands the plan to a coordinator, and answers with its `txnId`. The view shows how it ends.

From there it is an ordinary transaction. The Human Gateway asks the human through its own channel, shows what the plan says and not what was said on the line, and accepts only their passkey over that plan's digest. The ask SHOULD show that it comes from a call. The human may hang up first.

So someone who imitates a voice, or an agent that mishears one, gains nothing: the human still sees the exact plan and has to sign it.

## 7. Errors

| `hatpCode` | Meaning |
|---|---|
| `CALL_UNKNOWN` | No such call, or the caller isn't on it |
| `MEDIA_INCOMPATIBLE` | The answer takes media that weren't offered, or nobody else on the call takes data |
| `INVALID_STATE` | Not possible now: the call has ended or is full, or the caller's leg is on hold or has left |
| `CALLER_UNTRUSTED` | The binding didn't say who is calling, or a plan names someone else as its initiator |

## 8. Limits of this version

- A call lives in one service. It doesn't survive that service restarting, and two services can't join their calls.
- Updates are polled (`status`, `listen`), or read from `onEvent` in the service's own process.
- Changing media during a call needs a new call.
