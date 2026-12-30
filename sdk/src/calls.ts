// Live sessions (spec/hatp-calls.md): any human:// or agent:// party can dial another. This is the signalling: who is
// on the line, in which media, held, transferred or gone. Voice and video flow outside HATP, over what the parties'
// media descriptions set up; data between agents goes through the service. Nothing said on a call is an Approval.
import { randomUUID } from "node:crypto";
import { canonicalize, hashObject, signObject } from "./crypto.ts";
import type { KeyRing, Signer } from "./crypto.ts";
import type { Directory } from "./directory.ts";
import { parseHumanAddress } from "./directory.ts";
import { escalationOrder } from "./human-gateway.ts";
import { setLongTimeout } from "./timers.ts";
import type { LongTimer } from "./timers.ts";
import { checkInitiator } from "./trust.ts";
import { HatpError } from "./types.ts";
import type { HumanCard, Plan, RequestContext, Signature, TransactionRecord } from "./types.ts";

export type MediaKind = "voice" | "video" | "data";

/** One way a party can talk. */
export interface Media {
  kind: MediaKind;
  /** How voice or video is carried, e.g. "webrtc" or "sip". Opaque to HATP. */
  protocol?: string;
  /** Session description for that protocol, e.g. an SDP offer or answer. Passed on to the other side, never recorded. */
  description?: unknown;
}

export type LegState = "ringing" | "active" | "held" | "unanswered" | "left";

/** One party's place in a call. */
export interface CallLeg {
  leg: string;
  /** What was dialled. For a role or pool, who answered is in `party`; who was tried and didn't is never shown. */
  address: string;
  party?: string;
  state: LegState;
  media: MediaKind[];
}

export interface CallEvent {
  seq: number;
  at: string;
  type: "started" | "invited" | "answered" | "unanswered" | "held" | "resumed" | "transferred" | "left" | "message" | "upgraded" | "upgrade-ended" | "ended";
  data: Record<string, unknown>;
  prevHash: string;
}

/** The service's signed account of a call. It holds no audio, no video and no message content, only digests. */
export interface CallRecord {
  type: "hatp.call";
  callId: string;
  events: CallEvent[];
  issuedAt: string;
  issuer: string;
  signature?: Signature;
}

export interface CallMessage {
  seq: number;
  from: string;
  data: unknown;
}

/** A call as one of its parties sees it. */
export interface CallView {
  callId: string;
  state: "ringing" | "active" | "ended";
  /** The viewer's own leg. */
  leg: string;
  legs: CallLeg[];
  /** For each pair on the line, the media both can use, best first (spec/hatp-calls.md §4). */
  pairs: { a: string; b: string; media: MediaKind[] }[];
  /** Media descriptions of the other parties, for setting up voice or video with them. */
  descriptions: Record<string, Media[]>;
  /** Data sent to the viewer after `after`. Empty while on hold. */
  messages: CallMessage[];
  /** Transactions this call was upgraded to, and how they ended. */
  transactions: { txnId: string; state?: string }[];
  endedBecause?: string;
}

/** An incoming call, as the party being dialled sees it. */
export interface CallInvite {
  callId: string;
  leg: string;
  /** The verified party that dials. */
  from: string;
  /** Written by the caller. Channels MUST label it so. */
  purpose?: string;
  offer: Media[];
  expiresAt: string;
}

export interface CallAnswer {
  accept: boolean;
  /** The media taken, from those offered. Default: all offered kinds. */
  media?: Media[];
}

export interface CallServiceOptions {
  id: string;
  signer: Signer;
  /** Resolves human:// addresses. Without it, only agents can be dialled. */
  directory?: Directory;
  /** Rings one human on a voice, web or push channel, and resolves when they pick up or decline. Must stop ringing when `signal` aborts. */
  ring?(invite: CallInvite, human: HumanCard, signal: AbortSignal): Promise<CallAnswer>;
  /** Runs the plan a call is upgraded to. `createCoordinator()` fits. */
  coordinator?: { run(plan: Plan): Promise<TransactionRecord> };
  /** Longest one party rings. Default 45. */
  ringSeconds?: number;
  /** How long an agent that asked `listen` counts as reachable. Default 60. */
  listenSeconds?: number;
  /** Longest a call may last. Default 14 400. */
  maxSeconds?: number;
  /** Most parties on one call, ringing ones included. Default 10. */
  maxParties?: number;
  /** Most calls one party may have open as their caller. Default 5: a human's phone is not a queue. */
  maxCallsPerCaller?: number;
  /** How long an ended call can still be read. Default 86 400. */
  retainSeconds?: number;
  /** Every event of every call, e.g. to tell a human's app that the other side hung up. */
  onEvent?(callId: string, e: CallEvent): void;
  now?: () => number;
}

const KINDS: MediaKind[] = ["voice", "video", "data"];
const MAX_MESSAGE_BYTES = 65_536;
const isAgent = (id: string | undefined) => !!id?.startsWith("agent://");

/** The media two parties share, best first: data between two agents, otherwise the order `a` has them in. */
export function sharedMedia(a: { party?: string; media: MediaKind[] }, b: { party?: string; media: MediaKind[] }): MediaKind[] {
  const both = a.media.filter((k) => b.media.includes(k));
  return isAgent(a.party) && isAgent(b.party) && both.includes("data") ? ["data", ...both.filter((k) => k !== "data")] : both;
}

/** Every leg's state, from the events alone. The service and `verifyCallRecord` both use it, so neither can disagree with the record. */
export function callLegs(events: Pick<CallEvent, "type" | "data">[]): { legs: CallLeg[]; endedBecause?: string; problem?: string } {
  const legs = new Map<string, CallLeg>();
  let endedBecause: string | undefined;
  for (const [i, e] of events.entries()) {
    const bad = (m: string) => ({ legs: [...legs.values()], endedBecause, problem: `event ${i} (${e.type}): ${m}` });
    const d = e.data as { leg?: string; party?: string; address?: string; media?: MediaKind[]; reason?: string };
    if ((e.type === "started") !== (i === 0)) return bad("a call starts exactly once");
    if (endedBecause !== undefined && e.type !== "upgrade-ended") return bad("the call had ended");
    if (e.type === "upgraded" || e.type === "upgrade-ended") continue;
    if (e.type === "ended") { endedBecause = String(d.reason); continue; }
    const leg = legs.get(d.leg!);
    const from = (...states: LegState[]) => !!leg && states.includes(leg.state);
    switch (e.type) {
      case "started": legs.set(d.leg!, { leg: d.leg!, address: d.party!, party: d.party, state: "active", media: d.media! }); break;
      case "invited":
        if (leg) return bad(`${d.leg} is taken`);
        legs.set(d.leg!, { leg: d.leg!, address: d.address!, state: "ringing", media: [] });
        break;
      case "answered":
        if (!from("ringing")) return bad(`${d.leg} was not ringing`);
        Object.assign(leg!, { party: d.party, media: d.media, state: "active" });
        break;
      case "unanswered": if (!from("ringing")) return bad(`${d.leg} was not ringing`); leg!.state = "unanswered"; break;
      case "held": if (!from("active")) return bad(`${d.leg} was not active`); leg!.state = "held"; break;
      case "resumed": if (!from("held")) return bad(`${d.leg} was not held`); leg!.state = "active"; break;
      case "left": if (!from("active", "held")) return bad(`${d.leg} was not on the line`); leg!.state = "left"; break;
      case "transferred": case "message": if (!from("active")) return bad(`${d.leg} was not active`); break;
      default: return bad("unknown event");
    }
  }
  return { legs: [...legs.values()], endedBecause };
}

/** Offline check of a Call Record: its signature, an unbroken gap-free chain, and that each event could follow the ones before. */
export function verifyCallRecord(record: CallRecord, keyring: KeyRing): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (record.type !== "hatp.call") problems.push("not a Call Record");
  if (!record.signature?.kid.startsWith(`${record.issuer}#`) || !keyring.verify(record)) problems.push("record signature invalid");
  let prev = "sha256:genesis";
  record.events.forEach((e, i) => {
    if (e.seq !== i) problems.push(`event ${i}: seq ${e.seq}`);
    if (e.prevHash !== prev) problems.push(`event ${i} breaks the hash chain`);
    prev = hashObject(e);
  });
  const { problem } = callLegs(record.events);
  if (problem) problems.push(problem);
  return { ok: problems.length === 0, problems };
}

interface Call {
  callId: string;
  purpose?: string;
  events: CallEvent[];
  offers: Map<string, Media[]>;
  inbox: Map<string, CallMessage[]>;
  ringing: Map<string, AbortController>;
  messages: number;
  limit: LongTimer;
  endedAt?: number;
}

type Waiting = { invite: CallInvite; settle(a: CallAnswer): void };

export type CallService = ReturnType<typeof createCallService>;

/**
 * Hosts calls. Each method acts for `ctx.party`, whom the binding authenticated; `handle` maps wire requests to them.
 * State is in memory: a call doesn't outlive the process, as a phone call doesn't outlive the exchange.
 */
export function createCallService(opts: CallServiceOptions) {
  const now = opts.now ?? Date.now;
  const iso = (t = now()) => new Date(t).toISOString();
  const calls = new Map<string, Call>();
  const listening = new Map<string, number>(); // agent → reachable until
  const waiting = new Map<string, Map<string, Waiting>>(); // agent → its ringing legs
  const invalid = (m: string) => new HatpError("PLAN_INVALID", m);

  const emit = (c: Call, type: CallEvent["type"], data: Record<string, unknown>) => {
    const last = c.events.at(-1);
    const e: CallEvent = { seq: c.events.length, at: iso(), type, data: JSON.parse(JSON.stringify(data)) as Record<string, unknown>, prevHash: last ? hashObject(last) : "sha256:genesis" };
    c.events.push(e);
    try { opts.onEvent?.(c.callId, structuredClone(e)); } catch { /* a listener can't break the call */ }
  };
  const legsOf = (c: Call) => callLegs(c.events).legs;
  const onLine = (l: CallLeg) => l.state === "active" || l.state === "held";
  const ended = (c: Call) => c.endedAt !== undefined;

  function end(c: Call, reason: string) {
    if (ended(c)) return;
    for (const l of legsOf(c)) {
      if (l.state === "ringing") { emit(c, "unanswered", { leg: l.leg, reason: "cancelled" }); c.ringing.get(l.leg)?.abort(); }
      else if (onLine(l)) emit(c, "left", { leg: l.leg, reason });
    }
    emit(c, "ended", { reason });
    c.endedAt = now();
    c.limit.clear();
    c.inbox.clear();
  }

  /** Ends a call nobody can talk on any more: fewer than two parties on the line, and nobody ringing who could join. */
  function settle(c: Call, reason: string) {
    const legs = legsOf(c);
    const on = legs.filter(onLine).length;
    if (on === 0 || (on === 1 && !legs.some((l) => l.state === "ringing"))) end(c, reason);
  }

  function checkMedia(media: unknown, what: string): Media[] {
    if (!Array.isArray(media) || !media.length || media.length > 8) throw invalid(`${what}: at least one medium needed`);
    for (const m of media as Media[]) if (!KINDS.includes(m?.kind)) throw invalid(`${what}: unknown media kind ${String(m?.kind)}`);
    if (Buffer.byteLength(canonicalize(media)) > MAX_MESSAGE_BYTES) throw invalid(`${what}: media descriptions are too large`);
    return structuredClone(media) as Media[];
  }
  const kinds = (media: Media[]) => [...new Set(media.map((m) => m.kind))];

  /** The call and the acting party's leg. A stranger learns nothing, not even that the call exists. */
  function mine(callId: unknown, party: string, ...states: LegState[]): { c: Call; leg: CallLeg } {
    const c = calls.get(String(callId));
    const leg = c && legsOf(c).filter((l) => l.party === party).at(-1);
    if (!c || !leg) throw new HatpError("CALL_UNKNOWN", String(callId));
    if (states.length && (ended(c) || !states.includes(leg.state))) throw new HatpError("INVALID_STATE", ended(c) ? "the call has ended" : `you are ${leg.state} on this call`);
    return { c, leg };
  }

  // ---- ringing ----

  /** Rings one party until they answer, decline, or time out. */
  async function ringOne(ring: (signal: AbortSignal) => Promise<CallAnswer>, signal: AbortSignal, seconds: number): Promise<CallAnswer | "no-answer" | "unreachable"> {
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    signal.addEventListener("abort", stop, { once: true });
    let timer: LongTimer | undefined;
    const silence = new Promise<"no-answer">((resolve) => {
      timer = setLongTimeout(() => resolve("no-answer"), seconds * 1000);
      ctl.signal.addEventListener("abort", () => resolve("no-answer"), { once: true });
    });
    try {
      return await Promise.race([ring(ctl.signal), silence]);
    } catch {
      return "unreachable";
    } finally {
      timer?.clear();
      ctl.abort();
      signal.removeEventListener("abort", stop);
    }
  }

  async function ringLeg(c: Call, leg: string, to: string, by: CallLeg, offer: Media[], signal: AbortSignal): Promise<{ party: string; media: Media[] } | { reason: string }> {
    const seconds = opts.ringSeconds ?? 45;
    const invite = (): CallInvite => ({ callId: c.callId, leg, from: by.party!, ...(c.purpose !== undefined ? { purpose: c.purpose } : {}), offer, expiresAt: iso(now() + seconds * 1000) });
    const taken = (party: string, a: CallAnswer): { party: string; media: Media[] } | { reason: string } => {
      const media = a.media ? checkMedia(a.media, "answer") : offer;
      const extra = kinds(media).find((k) => !offer.some((o) => o.kind === k));
      return extra ? { reason: "incompatible-media" } : { party, media };
    };
    const busy = new Set(legsOf(c).filter((l) => onLine(l)).map((l) => l.party));

    if (isAgent(to)) {
      if ((listening.get(to) ?? 0) <= now()) return { reason: "unreachable" };
      const answer = await ringOne((s) => new Promise<CallAnswer>((resolve) => {
        const mine = waiting.get(to) ?? new Map<string, Waiting>();
        waiting.set(to, mine);
        mine.set(`${c.callId} ${leg}`, { invite: invite(), settle: resolve });
        s.addEventListener("abort", () => { mine.delete(`${c.callId} ${leg}`); if (!mine.size) waiting.delete(to); }, { once: true });
      }), signal, seconds);
      return typeof answer === "string" ? { reason: answer } : answer.accept ? taken(to, answer) : { reason: "declined" };
    }

    // A human: the best-placed one the address matches, then whoever covers for them, as for an ask (spec §6.3).
    const found = opts.directory!.evaluate({ address: to, exclude: [...busy].filter((p): p is string => !!p), now: now() });
    const callable = found.candidates.map((x) => x.id).filter((id) => opts.directory!.get(id)?.channels.some((ch) => ch === "voice" || ch === "web" || ch === "push"));
    const next = escalationOrder(opts.directory!, callable);
    let reason = "unreachable";
    for (let human = next(); human && !signal.aborted; human = next(human)) {
      const answer = await ringOne((s) => opts.ring!(invite(), opts.directory!.get(human!)!, s), signal, seconds);
      if (typeof answer === "string") { reason = answer; continue; }
      if (answer.accept) return taken(human, answer);
      reason = "declined";
    }
    return { reason };
  }

  /** Adds a ringing leg and rings it in the background. */
  function dial(c: Call, by: CallLeg, to: string, offer: Media[], onAnswer?: (leg: string) => void): string {
    if (isAgent(to) ? !/^agent:\/\/[^/]+\/[^/?]+$/.test(to) : !to.startsWith("human://")) throw invalid(`can't dial ${to}`);
    if (!isAgent(to)) {
      parseHumanAddress(to);
      if (!opts.directory || !opts.ring) throw new HatpError("NOT_SUPPORTED", "this service can't ring humans");
    }
    const legs = legsOf(c);
    if (legs.some((l) => onLine(l) && l.party === to)) throw new HatpError("INVALID_STATE", `${to} is already on the call`);
    if (legs.filter((l) => onLine(l) || l.state === "ringing").length >= (opts.maxParties ?? 10)) throw new HatpError("INVALID_STATE", "the call is full");
    const leg = `L${legs.length + 1}`;
    emit(c, "invited", { leg, address: to, by: by.leg });
    const ctl = new AbortController();
    c.ringing.set(leg, ctl);
    void ringLeg(c, leg, to, by, offer, ctl.signal).catch(() => ({ reason: "unreachable" })).then((r) => {
      c.ringing.delete(leg);
      if (ctl.signal.aborted) return; // cancelled: recorded by whoever cancelled it
      if ("reason" in r) {
        emit(c, "unanswered", { leg, reason: r.reason });
        return settle(c, r.reason);
      }
      c.offers.set(leg, r.media);
      emit(c, "answered", { leg, party: r.party, media: kinds(r.media) });
      onAnswer?.(leg);
    });
    return leg;
  }

  function view(c: Call, own: CallLeg, after = -1): CallView {
    const { legs, endedBecause } = callLegs(c.events);
    const line = legs.filter(onLine);
    const active = own.state === "active";
    return {
      callId: c.callId, state: ended(c) ? "ended" : line.length > 1 ? "active" : "ringing", leg: own.leg, legs,
      pairs: line.flatMap((a, i) => line.slice(i + 1).map((b) => ({ a: a.leg, b: b.leg, media: sharedMedia(a, b) }))),
      descriptions: onLine(own) ? Object.fromEntries(line.filter((l) => l.leg !== own.leg).map((l) => [l.leg, structuredClone(c.offers.get(l.leg) ?? [])])) : {},
      messages: active ? structuredClone((c.inbox.get(own.leg) ?? []).filter((m) => m.seq > after)) : [],
      transactions: c.events.filter((e) => e.type === "upgraded").map((e) => {
        const done = c.events.find((x) => x.type === "upgrade-ended" && x.data.txnId === e.data.txnId);
        return { txnId: e.data.txnId as string, ...(done ? { state: done.data.state as string } : {}) };
      }),
      ...(endedBecause !== undefined ? { endedBecause } : {}),
    };
  }

  const service = {
    id: opts.id,

    /** Dials `to`. Answers at once; follow it with `status`. */
    async invite(req: { to: string; offer: Media[]; purpose?: string }, ctx: { party: string }): Promise<CallView> {
      for (const [k, c] of calls) if (c.endedAt !== undefined && c.endedAt + (opts.retainSeconds ?? 86_400) * 1000 < now()) calls.delete(k);
      if (typeof req?.to !== "string") throw invalid("to required");
      if (req.purpose !== undefined && (typeof req.purpose !== "string" || req.purpose.length > 500)) throw invalid("purpose must be a string of at most 500 characters");
      const offer = checkMedia(req.offer, "offer");
      if (req.to === ctx.party) throw invalid("a party can't dial itself");
      const open = [...calls.values()].filter((c) => !ended(c) && c.events[0].data.party === ctx.party).length;
      if (open >= (opts.maxCallsPerCaller ?? 5)) throw new HatpError("INVALID_STATE", "too many open calls");
      const c: Call = {
        callId: `call_${randomUUID()}`, ...(req.purpose !== undefined ? { purpose: req.purpose } : {}), events: [], offers: new Map([["L1", offer]]), inbox: new Map(), ringing: new Map(), messages: 0,
        limit: setLongTimeout(() => end(c, "time-limit"), (opts.maxSeconds ?? 14_400) * 1000, { unref: true }),
      };
      emit(c, "started", { leg: "L1", party: ctx.party, media: kinds(offer) });
      try {
        dial(c, legsOf(c)[0], req.to, offer);
      } catch (e) {
        c.limit.clear();
        throw e;
      }
      calls.set(c.callId, c);
      return view(c, legsOf(c)[0]);
    },

    /** For an agent: says it can be reached for `listenSeconds`, and returns the calls ringing it now. */
    async listen(_req: object, ctx: { party: string }): Promise<{ invites: CallInvite[] }> {
      if (!isAgent(ctx.party)) throw invalid("humans are rung through their channel");
      for (const [k, until] of listening) if (until <= now()) listening.delete(k);
      listening.set(ctx.party, now() + (opts.listenSeconds ?? 60) * 1000);
      return { invites: structuredClone([...(waiting.get(ctx.party)?.values() ?? [])].map((w) => w.invite)) };
    },

    /** For an agent: picks up or declines a call `listen` returned. */
    async answer(req: { callId: string; leg: string; accept: boolean; media?: Media[] }, ctx: { party: string }): Promise<CallView | { declined: true }> {
      const w = waiting.get(ctx.party)?.get(`${req?.callId} ${req?.leg}`);
      if (!w) throw new HatpError("CALL_UNKNOWN", `${req?.callId} is not ringing you`);
      if (typeof req.accept !== "boolean") throw invalid("accept must be true or false");
      const media = req.media && checkMedia(req.media, "answer");
      if (media?.some((m) => !w.invite.offer.some((o) => o.kind === m.kind))) throw new HatpError("MEDIA_INCOMPATIBLE", "answer with media the caller offered");
      w.settle({ accept: req.accept, media });
      await new Promise((r) => setImmediate(r)); // let the answer reach the call
      if (!req.accept) return { declined: true };
      const { c, leg } = mine(req.callId, ctx.party);
      return view(c, leg);
    },

    async status(req: { callId: string; after?: number }, ctx: { party: string }): Promise<CallView> {
      const { c, leg } = mine(req?.callId, ctx.party);
      return view(c, leg, req.after);
    },

    async hold(req: { callId: string }, ctx: { party: string }): Promise<CallView> {
      const { c, leg } = mine(req?.callId, ctx.party, "active");
      emit(c, "held", { leg: leg.leg });
      return view(c, mine(c.callId, ctx.party).leg);
    },

    async resume(req: { callId: string }, ctx: { party: string }): Promise<CallView> {
      const { c, leg } = mine(req?.callId, ctx.party, "held");
      emit(c, "resumed", { leg: leg.leg });
      return view(c, mine(c.callId, ctx.party).leg);
    },

    /** Conference: rings another party into the call. `offer` defaults to the adding party's own media. */
    async add(req: { callId: string; to: string; offer?: Media[] }, ctx: { party: string }): Promise<CallView> {
      const { c, leg } = mine(req?.callId, ctx.party, "active");
      if (typeof req.to !== "string") throw invalid("to required");
      dial(c, leg, req.to, req.offer ? checkMedia(req.offer, "offer") : c.offers.get(leg.leg)!);
      return view(c, leg);
    },

    /** Rings `to`, and leaves the call once they have answered. If they don't, the transferring party stays on. */
    async transfer(req: { callId: string; to: string; offer?: Media[] }, ctx: { party: string }): Promise<CallView> {
      const { c, leg } = mine(req?.callId, ctx.party, "active");
      if (typeof req.to !== "string") throw invalid("to required");
      dial(c, leg, req.to, req.offer ? checkMedia(req.offer, "offer") : c.offers.get(leg.leg)!, (to) => {
        const still = legsOf(c).find((l) => l.leg === leg.leg)!;
        if (!onLine(still)) return;
        if (still.state === "held") emit(c, "resumed", { leg: leg.leg }); // it went on hold while the other party rang
        emit(c, "transferred", { leg: leg.leg, to });
        emit(c, "left", { leg: leg.leg, reason: "transferred" });
        settle(c, "hung-up");
      });
      return view(c, leg);
    },

    /** Data channel: sends to every other party that takes data. Parties on hold get it when they resume. */
    async send(req: { callId: string; data: unknown }, ctx: { party: string }): Promise<{ seq: number; to: string[] }> {
      const { c, leg } = mine(req?.callId, ctx.party, "active");
      if (req.data === undefined) throw invalid("data required");
      if (Buffer.byteLength(canonicalize(req.data)) > MAX_MESSAGE_BYTES) throw invalid(`data is larger than ${MAX_MESSAGE_BYTES} bytes`);
      const to = legsOf(c).filter((l) => l.leg !== leg.leg && onLine(l) && sharedMedia(leg, l).includes("data"));
      if (!to.length) throw new HatpError("MEDIA_INCOMPATIBLE", "nobody else on the call takes data");
      const seq = c.messages++;
      for (const l of to) {
        const box = c.inbox.get(l.leg) ?? [];
        box.push({ seq, from: leg.leg, data: structuredClone(req.data) });
        if (box.length > 1000) box.shift(); // a party that never polls can't fill memory
        c.inbox.set(l.leg, box);
      }
      emit(c, "message", { leg: leg.leg, seq, digest: hashObject(req.data), to: to.map((l) => l.leg) });
      return { seq, to: to.map((l) => l.leg) };
    },

    async bye(req: { callId: string }, ctx: { party: string }): Promise<CallView> {
      const { c, leg } = mine(req?.callId, ctx.party);
      if (!ended(c) && onLine(leg)) { // hanging up twice is harmless
        emit(c, "left", { leg: leg.leg, reason: "hung-up" });
        settle(c, "hung-up");
      }
      return view(c, mine(c.callId, ctx.party).leg);
    },

    /**
     * Turns what was agreed on the line into a transaction (spec/hatp-calls.md §6). What was said counts for nothing:
     * the plan must ask a human on this call for a `human-signed` approval, and the Human Gateway asks them as for
     * any plan. The plan names the call (`fromCall`), so its digest, and the approval, tie the two together.
     */
    async upgrade(req: { callId: string; plan: Plan }, ctx: { party: string }): Promise<{ txnId: string }> {
      const { c, leg } = mine(req?.callId, ctx.party, "active");
      if (!opts.coordinator) throw new HatpError("NOT_SUPPORTED", "this service has no coordinator");
      const plan = req.plan && typeof req.plan === "object" ? structuredClone(req.plan) : undefined;
      if (!plan || typeof plan.txnId !== "string" || !Array.isArray(plan.branches)) throw invalid("plan required");
      checkInitiator(plan, ctx.party);
      if (plan.fromCall !== undefined && plan.fromCall !== c.callId) throw invalid("the plan names another call");
      if (c.events.some((e) => e.type === "upgraded" && e.data.txnId === plan.txnId)) return { txnId: plan.txnId };
      const humans = legsOf(c).filter((l) => l.state === "active" && l.party?.startsWith("human://")).map((l) => l.party!);
      const asked = (plan.approvals ?? []).filter((g) => g.assurance === "human-signed" && humans.includes(g.address?.split("?")[0]));
      if (!asked.length) throw invalid("the plan needs an approval group addressed to a human on this call, with assurance human-signed");
      plan.fromCall = c.callId;
      emit(c, "upgraded", { leg: leg.leg, txnId: plan.txnId, approvers: asked.map((g) => g.address.split("?")[0]) });
      // The call may end first; its record still says how the transaction did.
      void Promise.resolve().then(() => opts.coordinator!.run(plan)).then(
        (r) => emit(c, "upgrade-ended", { txnId: plan.txnId, state: r.state, planDigest: r.planDigest }),
        (e) => emit(c, "upgrade-ended", { txnId: plan.txnId, state: "FAILED", message: (e as Error)?.message ?? String(e) }),
      );
      return { txnId: plan.txnId };
    },

    /** The call so far, signed. Any party that was on it may have it. */
    async record(req: { callId: string }, ctx: { party: string }): Promise<CallRecord> {
      const { c } = mine(req?.callId, ctx.party);
      return signObject<CallRecord>({ type: "hatp.call", callId: c.callId, events: structuredClone(c.events), issuedAt: iso(), issuer: opts.id }, opts.signer);
    },

    /** One `hatp/call/*` request from a binding. The caller is who the binding verified, never what the request says. */
    async handle(method: string, params: Record<string, unknown>, ctx: RequestContext): Promise<object> {
      if (!ctx.caller) throw new HatpError("CALLER_UNTRUSTED", "calls need an authenticated caller");
      const name = CALL_METHODS.find((m) => `hatp/call/${m}` === method);
      if (!name) throw new HatpError("NOT_SUPPORTED", method);
      return (service[name] as (req: unknown, ctx: { party: string }) => Promise<object>)(params, { party: ctx.caller });
    },
  };
  return service;
}

/** The methods of `hatp/call/*`, by name. */
export const CALL_METHODS = ["invite", "listen", "answer", "status", "hold", "resume", "add", "transfer", "send", "bye", "upgrade", "record"] as const;
type CallMethod = (typeof CALL_METHODS)[number];
export type CallClient = { [M in CallMethod]: (req: Parameters<CallService[M]>[0]) => ReturnType<CallService[M]> };

/** `hatp/call/*` over any binding, as whoever that binding authenticates. `request` is an `A2APeer`'s, or hatp-mcp's `mcpRequester`. */
export function createCallClient(request: (method: string, params: Record<string, unknown>) => Promise<unknown>): CallClient {
  return Object.fromEntries(CALL_METHODS.map((m) => [m, (req?: Record<string, unknown>) => request(`hatp/call/${m}`, req ?? {})])) as unknown as CallClient;
}
