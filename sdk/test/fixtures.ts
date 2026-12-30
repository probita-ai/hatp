// A small in-process world: three tool servers, one payments server, a human directory, and a scripted human channel.
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import {
  createCoordinator,
  createFencingGuard,
  createHumanGateway,
  createResourceParticipant,
  createSigner,
  Directory,
  KeyRing,
  MemoryLog,
  newTxnId,
  plannedAmount,
  signCard,
  webauthnKeyFromSpki,
} from "../src/index.ts";
import { answerChallenge } from "../src/index.ts";
import type { ActionAsk, Ask, GatewayLog, AnswerValue, HumanAnswer, QuestionAsk, CoordinatorOptions, HumanCard, HumanChannel, HumanDecision, Money, Participant, Plan, WebAuthnAssertion, WebAuthnKey } from "../src/index.ts";

const ajv = new Ajv2020.default({ allErrors: true, strict: false });
addFormats.default(ajv);
const schema = JSON.parse(readFileSync(new URL("../../spec/schemas/hatp.schema.json", import.meta.url), "utf8"));
ajv.addSchema(schema);
/** Why `value` doesn't fit a type of spec/schemas/hatp.schema.json, or undefined. */
export function schemaProblem(def: string, value: unknown): string | undefined {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${def}`)!;
  return validate(JSON.parse(JSON.stringify(value))) ? undefined : ajv.errorsText(validate.errors);
}

/** How a scripted human signs: with their passkey, or one of the ways an assertion can be wrong. */
export type PasskeyMode = "sign" | "wrong-challenge" | "no-uv" | "wrong-origin" | "wrong-key";

export type Script = Record<string, {
  decision: HumanDecision["decision"]; afterMs?: number; passkey?: PasskeyMode; claimHumanSigned?: boolean;
  /** For questions: the answer the human gives, and (to test tampering) a different one the channel sends after signing. */
  answer?: AnswerValue; answerSent?: AnswerValue;
} | "ignore">;

/** A software authenticator: what a browser and platform passkey produce for navigator.credentials.get. */
export class FakeAuthenticator {
  readonly key: WebAuthnKey;
  private privateKey: KeyObject;
  readonly rpId: string;
  private counter = 0;
  constructor(kid: string, rpId = "acme.com", alg: "ES256" | "EdDSA" = "ES256") {
    this.rpId = rpId;
    const pair = alg === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
    this.privateKey = pair.privateKey;
    const spki = pair.publicKey.export({ format: "der", type: "spki" });
    this.key = webauthnKeyFromSpki(spki, { kid, credentialId: randomBytes(16).toString("base64url"), rpId });
  }
  assert(challenge: string, o: { origin?: string; userVerified?: boolean } = {}): WebAuthnAssertion {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: o.origin ?? `https://gateway.${this.rpId}`, crossOrigin: false }));
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++this.counter);
    const flags = 0x01 | (o.userVerified === false ? 0 : 0x04);
    const authenticatorData = Buffer.concat([createHash("sha256").update(this.rpId).digest(), Buffer.from([flags]), counter]);
    const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
    const signature = this.key.kty === "EC" ? sign("sha256", signed, { key: this.privateKey, dsaEncoding: "der" }) : sign(null, signed, this.privateKey);
    const b = (x: Buffer) => x.toString("base64url");
    return { kid: this.key.kid, credentialId: this.key.credentialId, authenticatorData: b(authenticatorData), clientDataJSON: b(clientDataJSON), signature: b(signature) };
  }
}

export interface WorldOptions {
  script?: Script;
  hotelAvailable?: boolean;
  paymentsFail?: boolean;
  airlineQuote?: number;
  airlineHoldPrice?: number;
  hotelHoldPrice?: number;
  leaseSeconds?: number;
  airlineMaxHoldSeconds?: number;
  airlineMaxLeaseSeconds?: number;
  /** Milliseconds per SLA second in the gateway. Default 10, so 5 s SLAs time out in 50 ms. */
  gatewayMsPerSecond?: number;
  /** Passed to the gateway: how long a withdrawn ask can still be recorded late. */
  lateWindowSeconds?: number;
  /** Passed to the gateway: its durable state log. */
  stateLog?: GatewayLog;
  coordinator?: Partial<CoordinatorOptions>;
  /**
   * Versions the calendar and payments dry runs observe (spec §7.1): the first is read at prepare,
   * the next just before commit. Unset: they report no preconditions.
   */
  calendarVersions?: { version: string; scope?: string }[];
  paymentsVersions?: { version: string; scope?: string }[];
  /** What charge_card really charges. Default: what the plan says it should. */
  chargeAmount?: Money;
  /** The calendar write is fenced on calendar://dana, and the calendar keeps a fencing guard (spec §7.6). */
  calendarFencing?: boolean;
  /** Passed to the gateway: vote pending when humans take longer than this (spec §7.1). */
  gatewayPending?: { afterMs?: number; pollAfterSeconds?: number };
  /** Passed to the gateway: how humans who were not asked appear in its routing. */
  pseudonym?: (id: string) => string;
  /** Humans (local names) who have a passkey on their card. */
  passkeys?: string[];
  /** Passed to the gateway: how long action approvals stay valid. */
  actionApprovalTtlSeconds?: number;
  /** The email server's send_confirmation (a second final step, spec §5.3) is refused at commit. */
  emailFail?: boolean;
}

export function buildWorld(o: WorldOptions = {}) {
  const asked: string[] = [];
  const effects: string[] = [];
  const keyring = new KeyRing();
  const signer = (id: string) => {
    const s = createSigner(id);
    keyring.add(s.publicJwk);
    return s;
  };

  // ---- directory ----
  const issuer = signer("https://directory.acme.com");
  const directory = new Directory([issuer.publicJwk]);
  const authenticators = new Map<string, FakeAuthenticator>();
  for (const local of o.passkeys ?? []) authenticators.set(`human://acme.com/${local}`, new FakeAuthenticator(`human://acme.com/${local}#passkey-1`));
  const stranger = new FakeAuthenticator("human://acme.com/mallory#passkey-1");
  const card = (local: string, extra: Partial<HumanCard>): HumanCard =>
    signCard(
      {
        id: `human://acme.com/${local}`, displayName: local, org: "acme.com", roles: ["finance-approver"],
        authority: [{ action: "approve.spend", maxAmount: { value: 10000, currency: "USD" } }],
        channels: ["web"], availability: { status: "available" }, sla: { decideSeconds: 5 }, capacity: { maxOpen: 10, open: 0 },
        keys: authenticators.has(`human://acme.com/${local}`) ? [authenticators.get(`human://acme.com/${local}`)!.key] : [], issuer: issuer.id, ...extra,
      },
      issuer,
    );
  directory
    .add(card("alice", { capacity: { maxOpen: 10, open: 0 }, delegates: ["human://acme.com/carol"] }))
    .add(card("bob", { capacity: { maxOpen: 10, open: 3 } }))
    .add(card("carol", { capacity: { maxOpen: 10, open: 6 } }))
    .add(card("dana", { capacity: { maxOpen: 10, open: 0 } })) // the requester; also holds the role
    .add(card("erin", { authority: [{ action: "approve.spend", maxAmount: { value: 500, currency: "USD" } }] }));

  const script: Script = o.script ?? { "human://acme.com/alice": { decision: "approve" } };
  const actionAsks: ActionAsk[] = [];
  const respond = (ask: { challenges: { approve: string; reject: string } }, human: HumanCard, signal: AbortSignal): Promise<HumanDecision> => {
      asked.push(human.id);
      const s = script[human.id];
      return new Promise((resolve, reject) => {
        if (!s || s === "ignore") {
          signal.addEventListener("abort", () => reject(new Error("withdrawn")), { once: true });
          return;
        }
        const decide = (): HumanDecision => {
          const auth = authenticators.get(human.id);
          if (!s.passkey || !auth) return { decision: s.decision, method: "test", assurance: s.claimHumanSigned ? "human-signed" : undefined };
          const challenge = s.passkey === "wrong-challenge" ? ask.challenges[s.decision === "approve" ? "reject" : "approve"] : ask.challenges[s.decision];
          const signer = s.passkey === "wrong-key" ? stranger : auth;
          const webauthn = signer.assert(challenge, { userVerified: s.passkey !== "no-uv", origin: s.passkey === "wrong-origin" ? "https://evil.example" : undefined });
          return { decision: s.decision, method: "test", webauthn: s.passkey === "wrong-key" ? { ...webauthn, kid: auth.key.kid, credentialId: auth.key.credentialId } : webauthn };
        };
        const t = setTimeout(() => resolve(decide()), s.afterMs ?? 1);
        signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("withdrawn")); }, { once: true });
      });
  };
  const questionAsks: QuestionAsk[] = [];
  const voteAsks: Ask[] = [];
  const channel: HumanChannel = {
    deliver(ask, human, signal) {
      voteAsks.push(ask);
      return respond(ask, human, signal);
    },
    deliverAction(ask, human, signal) {
      actionAsks.push(ask);
      return respond(ask, human, signal);
    },
    // For questions, a scripted "reject" declines, and `answer` is what the human answers (default: the first option).
    deliverQuestion(ask, human, signal) {
      asked.push(human.id);
      questionAsks.push(ask);
      const s = script[human.id];
      return new Promise<HumanAnswer>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("withdrawn")), { once: true });
        if (!s || s === "ignore") return;
        const q = ask.question;
        const answer = s.answer ?? (q.kind === "choose" ? { choices: [q.options[0].id] } : q.kind === "text" ? { text: "yes" } : { values: {} });
        const auth = authenticators.get(human.id);
        const t = setTimeout(() => {
          if (s.decision === "reject") return resolve({ status: "declined", method: "test" });
          const webauthn = s.passkey === "sign" && auth ? auth.assert(answerChallenge({ questionDigest: ask.questionDigest, answer, responder: human.id, nonce: ask.nonce, audience: ask.audience })) : undefined;
          resolve({ status: "answered", answer: s.answerSent ?? answer, method: "test", webauthn });
        }, s.afterMs ?? 1);
        signal.addEventListener("abort", () => clearTimeout(t), { once: true });
      });
    },
  };
  const gatewaySigner = signer("mcp://gateway.acme.com/hatp");
  const gateway = createHumanGateway({ id: "mcp://gateway.acme.com/hatp", signer: gatewaySigner, directory, channel, msPerSecond: o.gatewayMsPerSecond ?? 10, pseudonym: o.pseudonym, pending: o.gatewayPending, actionApprovalTtlSeconds: o.actionApprovalTtlSeconds, lateWindowSeconds: o.lateWindowSeconds, stateLog: o.stateLog });

  // ---- resource participants ----
  const reads = (seq?: { version: string; scope?: string }[]) => {
    let i = 0;
    return (resource: string) => {
      const v = seq![Math.min(i++, seq!.length - 1)];
      return { resource, version: v.version, scope: v.scope };
    };
  };
  const calendarRead = o.calendarVersions && reads(o.calendarVersions);
  const paymentsRead = o.paymentsVersions && reads(o.paymentsVersions);
  let seq = 0;
  const airline = createResourceParticipant({
    id: "mcp://airline.example/hatp",
    signer: signer("mcp://airline.example/hatp"),
    maxHoldSeconds: o.airlineMaxHoldSeconds,
    maxLeaseSeconds: o.airlineMaxLeaseSeconds,
    operations: {
      book_seat: {
        tier: "hold",
        async quote() { return { amount: { value: o.airlineQuote ?? 412, currency: "USD" } }; },
        async prepare() { return { ok: true, holdRef: `HLD-${++seq}`, amount: { value: o.airlineHoldPrice ?? 412, currency: "USD" } }; },
        async commit(args) { effects.push(`airline:ticketed:${args.seat}`); return { detail: { ticket: "TKT-1" } }; },
        async abort(_a, ctx) { effects.push(`airline:released:${ctx.holdRef}`); },
      },
    },
  });
  const hotel = createResourceParticipant({
    id: "mcp://hotels.example/hatp",
    signer: signer("mcp://hotels.example/hatp"),
    operations: {
      reserve_room: {
        tier: "hold",
        async prepare() {
          return o.hotelAvailable === false ? { ok: false, code: "UNAVAILABLE", message: "sold out" } : { ok: true, holdRef: "ROOM-9", amount: { value: o.hotelHoldPrice ?? 588, currency: "USD" } };
        },
        async commit() { effects.push("hotel:booked"); return {}; },
        async abort() { effects.push("hotel:released"); },
      },
    },
  });
  const calendarGuard = o.calendarFencing ? createFencingGuard() : undefined;
  const calendar = createResourceParticipant({
    id: "mcp://calendar.acme.com/hatp",
    signer: signer("mcp://calendar.acme.com/hatp"),
    fencing: calendarGuard,
    operations: {
      create_event: {
        tier: "compensate",
        fenced: o.calendarFencing ? () => "calendar://dana" : undefined,
        async prepare() { return { ok: true, preconditions: calendarRead ? [calendarRead("calendar://dana")] : undefined }; },
        observe: calendarRead ? async (resources) => resources.map(calendarRead) : undefined,
        async commit() { effects.push("calendar:created"); return { compensationToken: "EVT-1" }; },
        async compensate(token) { effects.push(`calendar:deleted:${token}`); },
      },
    },
  });
  const payments = createResourceParticipant({
    id: "mcp://payments.acme.com/hatp",
    signer: signer("mcp://payments.acme.com/hatp"),
    operations: {
      charge_card: {
        tier: "final",
        async prepare(_args, ctx) { return { ok: true, amount: o.chargeAmount ?? plannedAmount(ctx.plan, ctx.branch), preconditions: paymentsRead ? [paymentsRead("card://corp-dana")] : undefined }; },
        observe: paymentsRead ? async (resources) => resources.map(paymentsRead) : undefined,
        async commit() {
          if (o.paymentsFail) throw new Error("card declined");
          effects.push("payments:charged");
          return {};
        },
      },
    },
  });

  // A second irreversible step, for plans that accept more than one (allowMultipleFinal, spec §5.3).
  const email = createResourceParticipant({
    id: "mcp://email.acme.com/hatp",
    signer: signer("mcp://email.acme.com/hatp"),
    operations: {
      send_confirmation: {
        tier: "final",
        async prepare() { return { ok: true }; },
        async commit() {
          if (o.emailFail) throw new Error("mailbox rejected the message");
          effects.push("email:sent");
          return {};
        },
      },
    },
  });
  const all: Participant[] = [airline, hotel, calendar, payments, email, gateway];
  const coordinatorSigner = signer("agent://acme.com/coordinator");
  const log = new MemoryLog();
  const coordinator = createCoordinator({
    id: "agent://acme.com/coordinator",
    signer: coordinatorSigner,
    participants: (id) => all.find((p) => p.id === id),
    gateways: { "acme.com": gateway.id },
    keyring,
    log,
    leaseSeconds: o.leaseSeconds,
    ...o.coordinator,
  });

  return { coordinator, gateway, gatewaySigner, keyring, directory, authenticators, airline, hotel, calendar, payments, email, asked, voteAsks, actionAsks, questionAsks, effects, log, issuer, calendarGuard };
}

export function tripPlan(overrides: Partial<Plan> = {}, approvalOverrides: Partial<NonNullable<Plan["approvals"]>[number]> = {}): Plan {
  const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
  return {
    hatp: "0.1",
    txnId: newTxnId(),
    initiator: "agent://acme.com/travel-bot",
    onBehalfOf: "human://acme.com/dana",
    purpose: "Customer visit, Boston",
    deadline: inMs(60_000),
    branches: [
      { branchId: "flight", participant: "mcp://airline.example/hatp", tier: "hold", operation: { tool: "book_seat", arguments: { flight: "UA 1520", seat: "14C" } }, amount: { value: 412, currency: "USD" } },
      { branchId: "hotel", participant: "mcp://hotels.example/hatp", tier: "hold", operation: { tool: "reserve_room", arguments: { hotel: "HBOS-22", nights: 2 } }, amount: { value: 588, currency: "USD" } },
      { branchId: "calendar", participant: "mcp://calendar.acme.com/hatp", tier: "compensate", operation: { tool: "create_event", arguments: { title: "Boston trip" } } },
      { branchId: "charge", participant: "mcp://payments.acme.com/hatp", tier: "final", operation: { tool: "charge_card", arguments: { card: "corp-dana" } }, settles: ["flight", "hotel"] },
    ],
    approvals: [
      {
        groupId: "finance",
        address: "human://acme.com/role/finance-approver",
        quorum: { required: 1 },
        requirement: { action: "approve.spend", amount: { value: 1000, currency: "USD" } },
        decideBy: inMs(30_000),
        ...approvalOverrides,
      },
    ],
    ...overrides,
  };
}
