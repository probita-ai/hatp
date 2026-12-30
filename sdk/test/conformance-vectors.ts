// Builds spec/conformance/vectors.json (#64) from the reference implementation: digests, signatures and records,
// valid ones and planted violations. A violation is re-chained and re-signed where that is what a dishonest
// issuer would do, so only the rule it plants can catch it. Run `npm run vectors` in sdk/ to rebuild the file;
// conformance.test.ts checks the reference implementation against the committed copy.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  actionDigest, callDigest, canonicalize, createCoordinator, createRecorder, createResourceParticipant, createSigner, executeReceipt, hashObject, KeyRing,
  MemoryVault, planDigest, rotateSigner, runHeaderDigest, sealDigest, signObject, toolDigest, verifyObject, verifyRecord, verifyRunRecord,
  withoutDisclosures,
} from "../src/index.ts";
import type { Action, Disclosures, Effect, Jwk, JournalEntry, JournalServer, Receipt, RunEvent, RunRecord, Signature, Signer, TransactionRecord } from "../src/index.ts";
import { buildWorld, tripPlan } from "./fixtures.ts";

export interface Vectors {
  hatp: string;
  canonical: { name: string; input: unknown; canonical: string }[];
  digests: { name: string; kind: "plan" | "call" | "action" | "tool" | "seal" | "run-header" | "object"; input: unknown; digest: string }[];
  signatures: { name: string; object: unknown; key: Jwk; valid: boolean; rule: string }[];
  records: { name: string; kind: "transaction" | "run"; rule: string; record: TransactionRecord | RunRecord; keys: Jwk[]; recorderKeys?: Jwk[]; withheld?: boolean; valid: boolean; problems: string[] }[];
}

type Obj = { [k: string]: unknown; signature?: Signature; disclosures?: Disclosures };
const resign = <T extends { signature?: Signature; disclosures?: Disclosures }>(o: T, s: Signer): T => {
  const { disclosures } = o;
  const bare = withoutDisclosures(o) as T;
  delete bare.signature;
  const signed = signObject(bare, s);
  return disclosures === undefined ? signed : { ...signed, disclosures };
};

/** The run's items in chain order. */
function chainOrder(r: RunRecord): (JournalEntry | RunEvent)[] {
  const items = [...r.entries, ...r.events];
  const out: (JournalEntry | RunEvent)[] = [];
  let at = runHeaderDigest(r);
  for (;;) {
    const next = items.find((x) => x.prevHash === at);
    if (!next) return out;
    out.push(next);
    at = hashObject(next);
  }
}

/** Plants a violation in a copy of a Run Record; re-chains and re-signs it unless told not to. */
function plantRun(r: RunRecord, recorder: Signer, mutate: (c: RunRecord) => void, o: { rechain?: boolean; resign?: boolean } = {}): RunRecord {
  const c = structuredClone(r);
  const order = chainOrder(c);
  mutate(c);
  if (o.rechain !== false) {
    let at = runHeaderDigest(c);
    for (const it of order) {
      if (!c.entries.includes(it as JournalEntry) && !c.events.includes(it as RunEvent)) continue;
      it.prevHash = at;
      at = hashObject(it);
    }
  }
  return o.resign === false ? c : resign(c, recorder);
}

async function transactions(): Promise<Vectors["records"]> {
  const coordinator = createSigner("agent://acme.com/coordinator", "agent://acme.com/coordinator#key-vectors");
  const plain = buildWorld({ coordinator: { signer: coordinator } });
  plain.keyring.add(coordinator.publicJwk);
  const record = await plain.coordinator.run(tripPlan());
  const sealedWorld = buildWorld({ coordinator: { signer: coordinator, seal: true } });
  sealedWorld.keyring.add(coordinator.publicJwk);
  const sealed = await sealedWorld.coordinator.run(tripPlan());
  const out: Vectors["records"] = [];
  const add = (name: string, rule: string, rec: TransactionRecord, w: ReturnType<typeof buildWorld>) => {
    const { ok, problems } = verifyRecord(rec, w.keyring);
    out.push({ name, kind: "transaction", rule, record: rec, keys: w.keyring.list(), valid: ok, problems });
  };
  const planted = (mutate: (c: TransactionRecord) => void, o: { resign?: boolean; from?: TransactionRecord } = {}) => {
    const c = structuredClone(o.from ?? record);
    mutate(c);
    if (o.resign === false) return c;
    // What a dishonest coordinator would do: rebuild the event chain, then sign again.
    let prev = "sha256:genesis";
    for (const e of c.events) {
      if (e.type === "begin") e.data = { ...e.data, plan: c.plan, planDigest: c.planDigest };
      e.prevHash = prev;
      prev = hashObject(e);
    }
    return resign(c, coordinator);
  };
  add("T1", "a committed transaction: every vote, approval and receipt for one plan digest (§8.5)", record, plain);
  add("T2", "the plan changed after it was digested (§8.5)", planted((c) => { c.plan.purpose = "Something else"; }), plain);
  add("T3", "an event removed from the chain (§8.5)", planted((c) => { c.events.splice(2, 1); }), plain);
  add("T4", "an approval altered after the approver signed it (§8.4)", planted((c) => { c.approvals[0].decidedAt = new Date(0).toISOString(); }), plain);
  add("T5", "a participant's receipt altered after it signed it (§8.3)", planted((c) => { c.receipts.find((r) => r.phase === "commit")!.outcome = "aborted"; }), plain);
  add("T6", "the record changed without the coordinator signing it again (§8.2)", planted((c) => { c.state = "ABORTED"; }, { resign: false }), plain);
  add("T7", "sealed arguments, disclosed beside the record (§8.6)", sealed, sealedWorld);
  add("T8", "sealed arguments with a disclosure erased: the record still verifies (§8.6)", { ...sealed, disclosures: Object.fromEntries(Object.entries(sealed.disclosures!).slice(1)) }, sealedWorld);
  const [d] = Object.keys(sealed.disclosures!);
  add("T9", "a disclosure that doesn't match its seal (§8.6)", { ...sealed, disclosures: { ...sealed.disclosures, [d]: { ...sealed.disclosures![d], value: { card: "someone-else" } } } }, sealedWorld);

  // A step whose result differs from the preview the approver saw.
  const world = buildWorld();
  world.keyring.add(coordinator.publicJwk);
  const crmSigner = createSigner("mcp://crm.acme.com/hatp");
  world.keyring.add(crmSigner.publicJwk);
  const effect = (stage: string): Effect => ({ summary: `Deal D-881 stage: Proposal → ${stage}`, resource: "crm://acme/deal/D-881", after: { stage } });
  const read = async () => [{ resource: "crm://acme/deal/D-881", version: "v12" }];
  const crm = createResourceParticipant({ id: crmSigner.id, signer: crmSigner, operations: { update_deal: {
    tier: "compensate", observe: read,
    async preview() { return { certainty: "predicted", effect: effect("Won"), preconditions: await read() }; },
    async prepare() { return { ok: true }; },
    async commit() { return { effect: effect("Won, pending review"), compensationToken: "ctk_1" }; },
    async compensate() {},
  } } });
  const base = tripPlan();
  const deviated = await createCoordinator({
    id: coordinator.id, signer: coordinator, participants: (id) => [crm, world.gateway, world.airline].find((p) => p.id === id), gateways: { "acme.com": world.gateway.id }, keyring: world.keyring,
  }).run({ ...base, branches: [base.branches[0], { branchId: "deal", participant: crm.id, tier: "compensate", operation: { tool: "update_deal", arguments: { deal: "D-881", stage: "Won" } } }] });
  add("T10", "a step's result differs from its preview, and the record says so (§5.6)", deviated, world);
  add("T11", "the same record with the deviation left out (§5.6)", planted((c) => {
    c.events = c.events.filter((e) => e.type !== "deviation");
    c.events.forEach((e, i) => { e.seq = i; });
  }, { from: deviated }), world);
  return out;
}

/** A CRM journal server, a server without the journal role, on a clock the caller moves. */
function runWorld(seal: boolean) {
  let t = Date.parse("2026-12-01T09:00:00Z");
  const now = () => t;
  const crmSigner = createSigner("mcp://crm.acme.com/hatp");
  let n = 0;
  const crm: JournalServer = {
    id: crmSigner.id,
    undo: { add_contact: { kind: "compensate", windowSeconds: 3600 }, add_note: { kind: "compensate", windowSeconds: 3600 }, delete_all: { kind: "none", reason: "Gone for good" } },
    async call({ tool, arguments: args, journal }) {
      n++;
      return { result: { id: `C-${10 * n}` }, journal: {
        entryId: journal.entryId,
        undo: { kind: "compensate", undoBy: new Date(now() + 3_600_000).toISOString() },
        compensationToken: `ctk_${journal.entryId}`,
        effect: { summary: `${tool} #${n}`, resource: `crm://acme/contacts/C-${10 * n}`, version: "v1" },
        receipt: executeReceipt(crmSigner, { runId: journal.runId, entryId: journal.entryId, callDigest: callDigest({ runId: journal.runId, entryId: journal.entryId, tool, arguments: args }) }),
      } };
    },
  };
  const legacy: JournalServer = { id: "mcp://legacy.acme.com/mcp", async call() { return { result: { ok: true } }; } };
  const recorderSigner = createSigner("mcp://recorder.acme.com/hatp");
  const keyring = new KeyRing().add(crmSigner.publicJwk);
  const recorder = createRecorder({
    id: recorderSigner.id, signer: recorderSigner, keyring, now,
    servers: (id) => [crm, legacy].find((s) => s.id === id),
    autonomy: { policy: { compensate: "allow", compensateViaUi: "block", unknown: "allow", none: "block" } },
    ...(seal ? { seal: { vault: new MemoryVault() } } : {}),
  });
  return { recorder, recorderSigner, keyring, crm, legacy, later: (s: number) => { t += s * 1000; } };
}

async function runs(): Promise<Vectors["records"]> {
  const out: Vectors["records"] = [];
  const w = runWorld(false);
  const run = w.recorder.startRun({ agent: "agent://acme.com/sales-bot", onBehalfOf: "human://acme.com/u-4821" });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_contact", arguments: { name: "Globex" } });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_note", arguments: { contact: "C-10", note: "Kickoff" } });
  await w.recorder.call(run, { participant: w.legacy.id, tool: "ping", arguments: {} });
  await w.recorder.call(run, { participant: w.crm.id, tool: "delete_all", arguments: {} }).catch(() => undefined);
  await w.recorder.confirmLink(run, { entryId: "e2", dependsOn: "e1", by: "human://acme.com/u-1007" });
  w.recorder.acknowledge(run, "human://acme.com/u-4821");
  const record = await w.recorder.closeRun(run);
  const keys = w.keyring.list();
  const recorderKeys = [w.recorderSigner.publicJwk];
  const add = (name: string, rule: string, rec: RunRecord, o: { recorderKeys?: Jwk[]; keyring?: KeyRing; withheld?: boolean } = {}) => {
    const ring = o.keyring ?? w.keyring;
    const rk = o.recorderKeys ?? recorderKeys;
    const { ok, problems } = verifyRunRecord(rec, { recorderKeys: rk, keyring: ring, withheld: o.withheld });
    out.push({ name, kind: "run", rule, record: rec, keys: ring.list(), recorderKeys: rk, ...(o.withheld ? { withheld: true } : {}), valid: ok, problems });
  };
  const plant = (mutate: (c: RunRecord) => void, o: { rechain?: boolean; resign?: boolean } = {}) => plantRun(record, w.recorderSigner, mutate, o);
  const entry = (c: RunRecord, id: string) => c.entries.find((e) => e.entryId === id)!;

  add("R1", "a run: a compensate entry, a linked one with its link confirmed, a call to a server without the journal role, one the policy blocked (J§6.2)", record);
  add("R2", "the planted unknown entry: a call the Recorder can only vouch it made, claimed undoable (J§6.2)", plant((c) => { entry(c, "e3").undo = { kind: "compensate", undoBy: "2026-12-01T10:00:00.000Z" }; entry(c, "e3").compensationToken = "ctk_forged"; }));
  add("R3", "arguments that don't match the callDigest the participant signed (J§6.2)", plant((c) => { entry(c, "e1").arguments = { name: "Initech" }; }));
  add("R4", "an entry removed, the chain rebuilt around the gap (J§6.2)", plant((c) => { c.entries.splice(1, 1); }));
  add("R5", "an entry edited without rebuilding the chain (J§6.2)", plant((c) => { entry(c, "e1").effect!.summary = "something else"; }, { rechain: false }));
  add("R6", "a link to an entry that came later (J§6.1)", plant((c) => { entry(c, "e1").dependsOn = [{ entryId: "e2", source: "declared" }]; }));
  add("R7", "a link confirmed by an agent (J§6.1)", plant((c) => { const ev = c.events.find((e) => e.type === "confirmed")!; (ev as { by: string }).by = "agent://acme.com/sales-bot"; }));
  add("R8", "an entry the policy held, carrying a receipt as if it ran (J§7)", plant((c) => { entry(c, "e4").receipt = entry(c, "e1").receipt; }));
  add("R9", "the record changed without the Recorder signing it again (J§6.2)", plant((c) => { c.closedAt = "2026-12-31T00:00:00.000Z"; }, { rechain: false, resign: false }));
  add("R10", "a participant's receipt checked without that participant's key (J§6.2)", record, { keyring: new KeyRing() });

  // Sealed (J§6.5): a run with two entries, the first erased once its window closed.
  const s = runWorld(true);
  const srun = s.recorder.startRun({ agent: "agent://acme.com/sales-bot", onBehalfOf: "human://acme.com/u-4821" });
  await s.recorder.call(srun, { participant: s.crm.id, tool: "add_contact", arguments: { name: "Jane Doe", email: "jane.doe@example.org" } });
  await s.recorder.call(srun, { participant: s.crm.id, tool: "add_note", arguments: { note: "Prefers mornings" } });
  const before = s.recorder.get(srun);
  s.later(3601);
  const erased = await s.recorder.erase(srun, { entries: ["e1"], by: "human://acme.com/u-0042" });
  const sealedRecord = await s.recorder.closeRun(srun);
  const sk = { recorderKeys: [s.recorderSigner.publicJwk], keyring: s.keyring };
  add("R11", "sealed values disclosed beside the record (J§6.5)", before, sk);
  add("R12", "an entry erased: its seals stay in the chain, its values are gone (J§6.5)", sealedRecord, sk);
  add("R13", "an erased value disclosed again (J§6.5)", { ...sealedRecord, disclosures: { ...sealedRecord.disclosures, [erased.seals[0]]: before.disclosures![erased.seals[0]] } }, sk);
  add("R14", "a sealed value neither disclosed nor erased (J§6.5)", { ...before, disclosures: {} }, sk);
  add("R15", "the same record shared with its values withheld on purpose (J§6.5)", { ...before, disclosures: {} }, { ...sk, withheld: true });
  return out;
}

export async function buildVectors(): Promise<Vectors> {
  const plan = tripPlan({ txnId: "txn_01JC0VECTORS0000000000000", deadline: "2026-12-01T10:00:00.000Z" }, { decideBy: "2026-12-01T09:30:00.000Z" });
  const action: Action = { type: "mcp.tools/call", server: "https://payments.example", tool: "charge_card", arguments: { amount: { value: 2140, currency: "USD" }, payee: "Lufthansa" } };
  const disclosure = { salt: "AAECAwQFBgcICQoLDA0ODw", value: { email: "jane.doe@example.org" } };
  const header = { runId: "run_01JC0VECTORS", agent: "agent://acme.com/sales-bot", onBehalfOf: "human://acme.com/u-4821", recorder: "mcp://recorder.acme.com/hatp", startedAt: "2026-12-01T09:00:00.000Z" };

  const signer = createSigner("mcp://crm.acme.com/hatp");
  const receipt = executeReceipt(signer, { runId: "run_01JC0VECTORS", entryId: "e1", callDigest: callDigest({ runId: "run_01JC0VECTORS", entryId: "e1", tool: "add_contact", arguments: { name: "Globex" } }) }) as unknown as Receipt;
  const other = createSigner("mcp://crm.acme.com/hatp", "mcp://crm.acme.com/hatp#key-other");
  const old = createSigner("mcp://calendar.acme.com/hatp");
  const { retired } = rotateSigner(old, { at: Date.parse("2026-12-01T00:00:00.000Z") });
  const before = signObject<Obj>({ type: "hatp.receipt", issuer: old.id, issuedAt: "2026-11-30T12:00:00.000Z", outcome: "committed" }, old);
  const after = signObject<Obj>({ type: "hatp.receipt", issuer: old.id, issuedAt: "2026-12-02T12:00:00.000Z", outcome: "committed" }, old);
  const revoked = { ...old.publicJwk, revokedAt: "2026-12-01T00:00:00.000Z" };
  const withDisclosures = { ...signObject<Obj>({ type: "hatp.example", issuedAt: "2026-12-01T09:00:00.000Z", value: { sealed: sealDigest(disclosure) } }, signer), disclosures: { [sealDigest(disclosure)]: disclosure } };

  const signatures: Vectors["signatures"] = [
    { name: "S1", rule: "a receipt as its participant signed it (§8.2)", object: receipt, key: signer.publicJwk, valid: true },
    { name: "S2", rule: "a receipt altered after signing (§8.2)", object: { ...receipt, outcome: "aborted" }, key: signer.publicJwk, valid: false },
    { name: "S3", rule: "a receipt checked with another key of the same participant (§8.2)", object: receipt, key: { ...other.publicJwk, kid: signer.publicJwk.kid }, valid: false },
    { name: "S4", rule: "a record signed without its disclosures (§8.6)", object: withDisclosures, key: signer.publicJwk, valid: true },
    { name: "S5", rule: "signed with a retired key before it retired (§8.2)", object: before, key: retired, valid: true },
    { name: "S6", rule: "signed with a retired key after it retired (§8.2)", object: after, key: retired, valid: false },
    { name: "S7", rule: "signed with a revoked key, even before it was revoked (§8.2)", object: before, key: revoked, valid: false },
  ];
  for (const s of signatures) {
    const got = verifyObject(withoutDisclosures(s.object as Obj), s.key);
    if (got !== s.valid) throw new Error(`${s.name}: the reference implementation says ${got}`);
  }

  const records = [...(await transactions()), ...(await runs())];
  for (const r of records) {
    const planted = !/^(T1|T7|T8|T10|R1|R11|R12|R15)$/.test(r.name);
    if (planted === r.valid) throw new Error(`${r.name}: expected ${planted ? "problems" : "none"}, got ${JSON.stringify(r.problems)}`);
  }
  return {
    hatp: "0.3",
    canonical: [
      { name: "C1", input: { b: 2, a: 1, c: { z: true, y: null } }, canonical: canonicalize({ b: 2, a: 1, c: { z: true, y: null } }) },
      { name: "C2", input: { amount: 412.5, n: -0, big: 1e21, small: 1e-7, int: 100 }, canonical: canonicalize({ amount: 412.5, n: -0, big: 1e21, small: 1e-7, int: 100 }) },
      { name: "C3", input: { "é": "ü", "€": "\u0001\n", a: ["x", 1, false] }, canonical: canonicalize({ "é": "ü", "€": "\u0001\n", a: ["x", 1, false] }) },
      { name: "C4", input: [{ b: [] }, {}, "s"], canonical: canonicalize([{ b: [] }, {}, "s"]) },
    ],
    digests: [
      { name: "D1", kind: "plan", input: plan, digest: planDigest(plan) },
      { name: "D2", kind: "call", input: { runId: "run_01JC0VECTORS", entryId: "e1", tool: "update_deal", arguments: { deal: "D-881", stage: "Won" } }, digest: callDigest({ runId: "run_01JC0VECTORS", entryId: "e1", tool: "update_deal", arguments: { deal: "D-881", stage: "Won" } }) },
      { name: "D3", kind: "action", input: action, digest: actionDigest(action) },
      { name: "D4", kind: "tool", input: { name: "charge_card", description: "Charge the corporate card", inputSchema: { type: "object" } }, digest: toolDigest({ name: "charge_card", description: "Charge the corporate card", inputSchema: { type: "object" } }) },
      { name: "D5", kind: "seal", input: disclosure, digest: sealDigest(disclosure) },
      { name: "D6", kind: "run-header", input: header, digest: runHeaderDigest(header) },
      { name: "D7", kind: "object", input: { type: "reviewed", by: "human://acme.com/u-4821", at: "2026-12-01T09:05:00.000Z", prevHash: "sha256:genesis" }, digest: hashObject({ type: "reviewed", by: "human://acme.com/u-4821", at: "2026-12-01T09:05:00.000Z", prevHash: "sha256:genesis" }) },
    ],
    signatures,
    records,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const v = await buildVectors();
  const path = new URL("../../spec/conformance/vectors.json", import.meta.url);
  writeFileSync(path, JSON.stringify(v, null, 1) + "\n");
  console.log(`wrote ${v.canonical.length + v.digests.length + v.signatures.length + v.records.length} vectors to ${path.pathname}`);
}
