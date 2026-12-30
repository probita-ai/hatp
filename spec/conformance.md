# HATP conformance suite

**Status:** v0.4.0. Covers HATP v0.1 ([hatp-v0.1.md](hatp-v0.1.md)) and the Journal ([hatp-journal.md](hatp-journal.md)). The Human Gateway extension has its own scenario ([SEP](sep/0000-human-gateway.md) Appendix A), and planted transaction violations are listed in [hatp-v0.1.md](hatp-v0.1.md) Appendix B.

An implementation can check itself in two ways:

- **Vectors** ([conformance/vectors.json](conformance/vectors.json)) are data: canonical JSON, digests, signatures and whole records, each saying whether it is valid. Any language can load them. A verifier passes when it accepts every valid case and rejects every planted one. The reference implementation's problem messages are included for comparison, but an implementation's own wording may differ.
- **Behaviour checks** send real requests to a participant or a journal server and check what comes back. The reference SDK runs them as `checkParticipant` and `checkJournalServer`. They work against any implementation the SDK can reach, including over MCP (`mcpParticipant`, `mcpJournalServer`), and can be ported to other languages from the case list below.

A rule that was never approached and a rule that held look the same in a pass rate. So every planted case goes past the rule on purpose, and where a dishonest issuer would rebuild a hash chain or sign a record again, the planted case does too, so that only the rule under test can catch it.

## 1. Vectors

`vectors.json` holds four lists. Every object is plain JSON, and every key is a public key in JWK form (§8.2).

| List | Each item | Passes when |
|---|---|---|
| `canonical` | `input`, `canonical` | JCS (RFC 8785) of `input` is exactly `canonical` (§8.1) |
| `digests` | `kind`, `input`, `digest` | the digest of `input` is `digest`, computed as `kind` says (below) |
| `signatures` | `object`, `key`, `valid` | the Ed25519 signature over `object`, without `signature` and `disclosures`, checks out with `key` exactly when `valid` is true, honouring the key's `retiredAt` and `revokedAt` (§8.2) |
| `records` | `kind`, `record`, `keys`, `recorderKeys`, `withheld`, `valid`, `problems` | the verifier, given those keys, finds no problem exactly when `valid` is true |

Digest kinds, each `"sha256:" + base64url(SHA-256(JCS(x)))` over:

- `plan`: the Plan (§8.1).
- `call`: `{ runId, entryId, tool, arguments }` (J§5.2).
- `action`: the action, as an Approval binds it ([SEP](sep/0000-human-gateway.md) §6).
- `tool`: `{ name, description, inputSchema }`, plus `annotations` when present ([SEP](sep/0000-human-gateway.md) §6).
- `seal`: `{ salt, value }` (§8.6, J§6.5).
- `run-header`: `{ type: "hatp.journal.run", hatp: "0.3", runId, agent, onBehalfOf, purpose, recorder, policyDigest, dependencies, startedAt }` (J§6.2).
- `object`: the object itself, as a hash chain links items.

### 1.1 Signatures

| Case | Rule | Expected |
|---|---|---|
| S1 | A receipt as its participant signed it (§8.2) | valid |
| S2 | A receipt altered after signing (§8.2) | invalid |
| S3 | A receipt checked with another key of the same participant (§8.2) | invalid |
| S4 | A record signed without its disclosures (§8.6) | valid |
| S5 | Signed with a retired key before it retired (§8.2) | valid |
| S6 | Signed with a retired key after it retired (§8.2) | invalid |
| S7 | Signed with a revoked key, even before it was revoked (§8.2) | invalid |

### 1.2 Transaction Records

Checked as §8.5 says, with every participant, gateway and coordinator key in `keys`.

| Case | Rule | Expected |
|---|---|---|
| T1 | A committed transaction: every vote, approval and receipt for one plan digest (§8.5) | valid |
| T2 | The plan changed after it was digested (§8.5) | invalid |
| T3 | An event removed from the chain (§8.5) | invalid |
| T4 | An approval altered after the approver signed it (§8.4) | invalid |
| T5 | A participant's receipt altered after it signed it (§8.3) | invalid |
| T6 | The record changed without the coordinator signing it again (§8.2) | invalid |
| T7 | Sealed arguments, disclosed beside the record (§8.6) | valid |
| T8 | Sealed arguments with a disclosure erased: the record still verifies (§8.6) | valid |
| T9 | A disclosure that doesn't match its seal (§8.6) | invalid |
| T10 | A step's result differs from its preview, and the record says so (§5.6) | valid |
| T11 | The same record with the deviation left out (§5.6) | invalid |

T2, T3 and T11 are signed again by the coordinator, with the event chain rebuilt: the coordinator can always do that. Only the plan digest catches T2, the gap-free `seq` of events T3, and comparing the signed preview with the signed receipt T11, whose events are renumbered too.

### 1.3 Run Records

Checked as J§6.2 says, with the Recorder's keys in `recorderKeys` and the participants' in `keys`. `withheld` means the record was shared without some values on purpose (J§6.5).

| Case | Rule | Expected |
|---|---|---|
| R1 | A run: a compensate entry, a linked one with its link confirmed, a call to a server without the journal role, one the policy blocked (J§6.2) | valid |
| R2 | The planted unknown entry: a call the Recorder can only vouch it made, claimed undoable (J§6.2) | invalid |
| R3 | Arguments that don't match the callDigest the participant signed (J§6.2) | invalid |
| R4 | An entry removed, the chain rebuilt around the gap (J§6.2) | invalid |
| R5 | An entry edited without rebuilding the chain (J§6.2) | invalid |
| R6 | A link to an entry that came later (J§6.1) | invalid |
| R7 | A link confirmed by an agent (J§6.1) | invalid |
| R8 | An entry the policy held, carrying a receipt as if it ran (J§7) | invalid |
| R9 | The record changed without the Recorder signing it again (J§6.2) | invalid |
| R10 | A participant's receipt checked without that participant's key (J§6.2) | invalid |
| R11 | Sealed values disclosed beside the record (J§6.5) | valid |
| R12 | An entry erased: its seals stay in the chain, its values are gone (J§6.5) | valid |
| R13 | An erased value disclosed again (J§6.5) | invalid |
| R14 | A sealed value neither disclosed nor erased (J§6.5) | invalid |
| R15 | The same record shared with its values withheld on purpose (J§6.5) | valid |

R2 is the Recorder's planted `unknown` entry: a server without the journal role gets only the Recorder's own receipt, which vouches that the call was made and never for how to undo it. All planted Run Records except R5 and R9 are chained and signed again by the Recorder.

## 2. Participants (v0.1)

`checkParticipant(participant, { plan, branchId, coordinator, keyring, observe })` runs these against one branch of a Plan the participant can do. The participant must trust the `coordinator` key for decision records. `observe` reads the state the branch changes, so the checks can see an effect that happens twice or when it shouldn't. Each run commits for real, so it needs a fresh `txnId`.

| Case | Rule |
|---|---|
| P1 | A prepare whose plan doesn't match its digest is refused, holding nothing |
| P2 | A prepare gets a vote with a receipt the participant signed for this plan |
| P3 | The same prepare again gets the same vote |
| P4 | A commit with a decision for another plan, or an abort decision, is refused |
| P5 | A commit with the signed decision gets a committed receipt the participant signed |
| P6 | The same commit again gets the same result, without the effect again |

Rules: §7 (every phase method idempotent per `txnId` and `branchId`), §7.1, §7.3, §8.3.

## 3. Journal servers

`checkJournalServer(server, { tool, arguments, keyring, observe })` runs these against one operation declared `compensate`. The checks call it once, undo it once, and try to make each happen again.

| Case | Rule |
|---|---|
| J1 | A journaled call returns its undo information and a receipt the participant signed for exactly this call |
| J2 | The same entry sent again gets the same result, without the effect again |
| J3 | The same entry with other arguments is refused with PLAN_INVALID |
| J4 | A compensation without ifVersion or force is refused with UNDO_VERSION_REQUIRED, changing nothing |
| J5 | A compensation with a stale ifVersion is refused with UNDO_CONFLICT, changing nothing |
| J6 | A compensation with the current version reverses the entry, with a signed receipt saying what it did |
| J7 | The same compensation again answers the same, without undoing anything else |

Rules: J§5.2 (at most once), J§10.4, §7.4 (compensation is idempotent). J5 is skipped for an unversioned resource, which can only be reversed by `force`. A case is also skipped when a case it depends on failed.

**Exercised undo.** When J6 and J7 pass, the report lists the operation in `exercised` as `<participant>#<operation>`. That is the form an autonomy policy's `exercisedUndo` takes (J§7): with `requireExercisedUndo`, a Recorder asks a human before each call to a `compensate` operation whose undo has never been shown to work, and a passing conformance run is one way to show it.

## 4. Running it

In the reference repository:

```sh
cd sdk && npm test               # the vectors, and the checks against the reference participants
cd mcp && npm test               # the checks against a journal server over MCP
cd sdk && npm run vectors        # rebuild vectors.json from the reference implementation
```

Rebuilding changes keys, ids and salts but not the cases. A change to the case list is a change to this document, and the tests check that the two agree.
