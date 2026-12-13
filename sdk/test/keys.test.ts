// Key rotation (spec §8.2, #115): a retired key still verifies what it signed before it retired, and nothing after;
// a revoked key is trusted for nothing. Verifiers find the key by kid, with its lifecycle, as its owner advertises it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { callDigest, createRecorder, createSigner, Directory, executeReceipt, KeyRing, keyProblem, rotateSigner, signCard, signedAt, signObject, verifyObject, verifyRecord, verifyRunRecord } from "../src/index.ts";
import type { Jwk, JournalServer, Receipt, Signer } from "../src/index.ts";
import { buildWorld, tripPlan } from "./fixtures.ts";

const iso = (t: number) => new Date(t).toISOString();
const receipt = (s: Signer, at: number) => signObject<Receipt>({ type: "hatp.receipt", txnId: "t", branchId: "b", planDigest: "sha256:x", phase: "commit", outcome: "done", issuedAt: iso(at), issuer: s.id }, s);

test("a retired key verifies what it signed before it retired, never after; the new key takes over", () => {
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  const k1 = createSigner("mcp://crm.acme.com/hatp");
  const before = receipt(k1, t0);
  const { signer: k2, retired } = rotateSigner(k1, { at: t0 + 1000 });
  assert.equal(k2.kid, "mcp://crm.acme.com/hatp#key-2");
  assert.equal(retired.retiredAt, iso(t0 + 1000));
  const ring = new KeyRing().add(retired, k2.publicJwk);

  assert.ok(ring.verify(before), "signed before retirement");
  assert.ok(!ring.verify(receipt(k1, t0 + 5000)), "the old key can't sign anything new");
  assert.ok(ring.verify(receipt(k2, t0 + 5000)));
  assert.match(keyProblem({ issuedAt: iso(t0 + 5000) }, retired) ?? "", /retired at .*before this was signed/);
  assert.match(keyProblem({}, retired) ?? "", /carries no date/);
});

test("a revoked key is trusted for nothing; an auditor with other evidence may accept what is dated before", () => {
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  const k1 = createSigner("mcp://crm.acme.com/hatp");
  const old = receipt(k1, t0);
  const forged = receipt(k1, t0 - 60_000); // whoever stole the key can backdate
  const revoked: Jwk = { ...k1.publicJwk, revokedAt: iso(t0 + 1000) };
  const ring = new KeyRing().add(revoked);
  assert.ok(!ring.verify(old));
  assert.ok(!ring.verify(forged));
  assert.ok(ring.verify(old, { acceptBeforeRevocation: true }), "only on the auditor's own say-so");
  assert.ok(!ring.verify(receipt(k1, t0 + 2000), { acceptBeforeRevocation: true }));
});

test("retirement and revocation stick: an older copy of a capability doesn't bring a key back", () => {
  const k1 = createSigner("mcp://crm.acme.com/hatp");
  const ring = new KeyRing().add({ ...k1.publicJwk, revokedAt: "2026-12-05T00:00:00Z" });
  ring.add(k1.publicJwk);
  ring.add({ ...k1.publicJwk, revokedAt: "2026-12-09T00:00:00Z", retiredAt: "2026-12-01T00:00:00Z" });
  assert.deepEqual(ring.get(k1.kid), { ...k1.publicJwk, revokedAt: "2026-12-05T00:00:00Z", retiredAt: "2026-12-01T00:00:00Z" }, "the earliest date wins");
});

test("signedAt: what the object says, or a record's last event", () => {
  assert.equal(signedAt({ issuedAt: "2026-12-01T00:00:00Z" }), Date.parse("2026-12-01T00:00:00Z"));
  assert.equal(signedAt({ decidedAt: "2026-12-02T00:00:00Z" }), Date.parse("2026-12-02T00:00:00Z"));
  assert.equal(signedAt({ events: [{ at: "2026-12-03T00:00:00Z" }, { at: "2026-12-04T00:00:00Z" }] }), Date.parse("2026-12-04T00:00:00Z"));
  assert.equal(signedAt({}), undefined);
});

test("a Run Record verifies across a participant's rotation, and stops verifying where its key is revoked", async () => {
  let k = createSigner("mcp://crm.acme.com/hatp");
  const advertised: Jwk[] = [k.publicJwk];
  const crm: JournalServer = {
    id: k.id,
    undo: { touch: { kind: "none", reason: "Logged externally" } },
    async call({ tool, arguments: args, journal }) {
      return { result: {}, journal: { entryId: journal.entryId, undo: { kind: "none" }, effect: { summary: tool }, receipt: executeReceipt(k, { runId: journal.runId, entryId: journal.entryId, callDigest: callDigest({ runId: journal.runId, entryId: journal.entryId, tool, arguments: args }) }) } };
    },
  };
  const keyring = new KeyRing().add(...advertised);
  const signer = createSigner("mcp://recorder.acme.com/hatp");
  const recorder = createRecorder({ id: signer.id, signer, servers: () => crm, keyring });
  const run = recorder.startRun({ agent: "agent://acme.com/bot" });
  await recorder.call(run, { participant: crm.id, tool: "touch", arguments: { n: 1 } });

  await new Promise((r) => setTimeout(r, 5));
  const rotated = rotateSigner(k);
  k = rotated.signer;
  keyring.add(rotated.retired, k.publicJwk); // what the participant now advertises
  await new Promise((r) => setTimeout(r, 5));
  const { entry } = await recorder.call(run, { participant: crm.id, tool: "touch", arguments: { n: 2 } });
  assert.equal(entry.intake, undefined, "the new key's receipt checks out at intake");
  assert.equal(entry.receipt?.signature?.kid, "mcp://crm.acme.com/hatp#key-2");

  const record = await recorder.closeRun(run);
  assert.deepEqual(verifyRunRecord(record, { recorderKeys: [signer.publicJwk], keyring }), { ok: true, problems: [] });

  // The old key is later reported compromised: what it signed can no longer be relied on.
  keyring.add({ ...rotated.retired, revokedAt: new Date().toISOString() });
  assert.deepEqual(verifyRunRecord(record, { recorderKeys: [signer.publicJwk], keyring }).problems, ["entry e1: participant receipt does not verify"]);
});

test("a Transaction Record signed before the coordinator rotated still verifies; a card from a retired issuer key doesn't", async () => {
  const w = buildWorld();
  const record = await w.coordinator.run(tripPlan());
  await new Promise((r) => setTimeout(r, 5));
  const coordinatorKey = w.keyring.get(record.signature!.kid)!;
  w.keyring.add({ ...coordinatorKey, retiredAt: new Date().toISOString() });
  assert.deepEqual(verifyRecord(record, w.keyring), { ok: true, problems: [] }, "dated by its last event, before the key retired");

  // Cards carry no date of their own: a directory that rotates its issuer key re-issues its cards.
  const issuer = createSigner("https://directory.acme.com");
  const card = signCard({ id: "human://acme.com/zoe", displayName: "zoe", org: "acme.com", roles: [], authority: [], channels: ["web"], keys: [], issuer: issuer.id }, issuer);
  const { signer: next, retired } = rotateSigner(issuer);
  assert.throws(() => new Directory([retired, next.publicJwk]).add(card), /no valid issuer signature/);
  assert.doesNotThrow(() => new Directory([retired, next.publicJwk]).add(signCard({ ...card, signature: undefined }, next)));
  assert.ok(verifyObject(card, issuer.publicJwk), "the same key, not retired, still verifies it");
});
