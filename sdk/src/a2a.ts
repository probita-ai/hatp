// A2A binding (spec/hatp-a2a-v1.md): hatp/* requests between organisations as A2A 1.0 messages, JSON-RPC over HTTPS.
// Every request carries a caller proof the server's trust guard checks (spec §4.6). No dependency on an A2A SDK.
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { KeyRing, Signer } from "./crypto.ts";
import type { ResolveRequest, ResolveResult } from "./directory.ts";
import type { OrgEndpoint } from "./discovery.ts";
import type { CoordinatorService, TxnProgress } from "./remote.ts";
import { signRequest } from "./trust.ts";
import type { AdmittedCaller, TrustGuard } from "./trust.ts";
import { HatpError } from "./types.ts";
import type { HatpCode, Jwk, Participant, Plan, RequestContext } from "./types.ts";

/** The A2A extension. A breaking change gets a new URI (A2A §4.6.3). */
export const A2A_EXTENSION = "https://github.com/probita-ai/hatp/blob/main/spec/hatp-a2a-v1.md";
export const A2A_VERSION = "1.0";
/** Carries the caller proof of A2A's own task methods, which have no room for one in their parameters. */
export const A2A_PROOF_HEADER = "hatp-caller-proof";
const AGENT_CARD_PATH = "/.well-known/agent-card.json";
const MAX_BODY = 1024 * 1024;

export type A2ARole = "participant" | "human-gateway" | "directory" | "coordinator" | "calls";

/** `params` of the extension's entry in the Agent Card. */
export interface A2AExtensionParams {
  /** The participant URI or agent id this endpoint answers as: what plans name, and the audience proofs must name. */
  id: string;
  version: "0.1";
  roles: A2ARole[];
  /** Each kid starts with `id` and "#". */
  keys: Jwk[];
}

/** The parts of an A2A 1.0 Agent Card this binding writes and reads. */
export interface A2AAgentCard {
  name: string;
  description: string;
  version: string;
  supportedInterfaces: { url: string; protocolBinding: string; protocolVersion: string; tenant?: string }[];
  capabilities: { streaming?: boolean; pushNotifications?: boolean; extensions?: { uri: string; description?: string; required?: boolean; params?: Record<string, unknown> }[] };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: { id: string; name: string; description: string; tags: string[] }[];
}

/** One hatp/* request to a peer: what a client needs from any binding. */
export type HatpRequester = <T>(method: string, params: object, timeoutMs?: number) => Promise<T>;

const TXN = { preview: "hatp/txn/preview", quote: "hatp/txn/quote", estimate: "hatp/txn/estimate", tighten: "hatp/txn/tighten", prepare: "hatp/txn/prepare", commit: "hatp/txn/commit", abort: "hatp/txn/abort", compensate: "hatp/txn/compensate", renew: "hatp/txn/renew" } as const;

export interface A2AServiceOptions {
  /** The participant URI or agent id this endpoint answers as. Must equal `trust.self`. */
  id: string;
  /** The public https URL that receives requests. */
  url: string;
  name?: string;
  description?: string;
  /** This agent's own version, for its card. */
  version?: string;
  /** Its public keys, retired and revoked ones included (spec §8.2). */
  keys: Jwk[];
  /** Who may call. Required: this endpoint faces other organisations. */
  trust: TrustGuard;
  /** A resource participant or Human Gateway. A gateway MUST be set to vote `pending`: HTTP won't wait for a human. */
  participant?: Participant;
  /** What `participant` is. Default `participant`. */
  participantRole?: "participant" | "human-gateway";
  directory?: { resolve(req: ResolveRequest): ResolveResult | Promise<ResolveResult> };
  /** Lets remote initiators submit plans (`createCoordinatorService`). */
  coordinator?: CoordinatorService;
  /** Live sessions (`createCallService`). */
  calls?: { handle(method: string, params: Record<string, unknown>, ctx: RequestContext): Promise<object> };
}

export interface A2AService {
  card(): A2AAgentCard;
  /** Web-standard handler: the Agent Card on GET, A2A JSON-RPC on POST. */
  fetch(req: Request): Promise<Response>;
}

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
type HatpEnvelope = { method?: unknown; params?: unknown; proof?: unknown };

const TASK_STATE: Record<string, string> = { COMMITTED: "TASK_STATE_COMPLETED", ABORTED: "TASK_STATE_FAILED", NEEDS_ATTENTION: "TASK_STATE_FAILED" };

/** Serves HATP to other organisations as an A2A agent. Mount `fetch` in your server, or use `a2aListener` with node:http. */
export function createA2AService(opts: A2AServiceOptions): A2AService {
  if (opts.trust.self !== opts.id) throw new Error(`hatp: the trust guard is for ${opts.trust.self}, this service is ${opts.id}`);
  requireHttps(opts.url);
  const foreign = opts.keys.find((k) => !k.kid.startsWith(`${opts.id}#`));
  if (foreign || !opts.keys.length) throw new Error(`hatp: ${opts.id} needs keys, each with a kid in its own namespace`);
  const roles: A2ARole[] = [...(opts.participant ? [opts.participantRole ?? "participant" as const] : []), ...(opts.directory ? ["directory" as const] : []), ...(opts.coordinator ? ["coordinator" as const] : []), ...(opts.calls ? ["calls" as const] : [])];
  const tasks = new Map<string, { txnId: string; contextId: string }>(); // taskId → the transaction it follows
  const taskOf = new Map<string, string>();

  const card = (): A2AAgentCard => ({
    name: opts.name ?? opts.id, description: opts.description ?? "Takes part in HATP transactions across organisations.", version: opts.version ?? "1.0.0",
    supportedInterfaces: [{ url: opts.url, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
    capabilities: {
      streaming: false, pushNotifications: false,
      extensions: [{ uri: A2A_EXTENSION, description: "HATP requests, each signed by the calling agent", required: true, params: { id: opts.id, version: "0.1", roles, keys: opts.keys } }],
    },
    defaultInputModes: ["application/json"], defaultOutputModes: ["application/json"],
    skills: roles.map((r) => ({ id: `hatp-${r}`, name: `HATP ${r}`, description: `Answers hatp/* requests as a ${r}. Needs the HATP extension.`, tags: ["hatp"] })),
  });

  async function dispatch(method: string, params: Record<string, unknown>, who: AdmittedCaller): Promise<object> {
    const ctx: RequestContext = { caller: who.caller };
    const unsupported = () => new HatpError("NOT_SUPPORTED", `${opts.id}: ${method}`);
    if (method.startsWith("hatp/call/")) {
      if (!opts.calls) throw unsupported();
      return opts.calls.handle(method, params, ctx);
    }
    if (method === "hatp/directory/resolve") {
      if (!opts.directory) throw unsupported();
      if (typeof params.address !== "string") throw new HatpError("PLAN_INVALID", "address required");
      const { address, requirement, exclude, deadline, assurance } = params as unknown as ResolveRequest;
      return opts.directory.resolve({ address, requirement, exclude, deadline, assurance }); // the server's clock decides deadlines
    }
    if (method === "hatp/txn/begin" || (method === "hatp/txn/status" && params.branchId === undefined)) {
      if (!opts.coordinator) throw unsupported();
      return method === "hatp/txn/begin" ? opts.coordinator.begin(params as unknown as { plan: Plan }, ctx) : opts.coordinator.status(params as unknown as { txnId: string }, ctx);
    }
    const name = method === "hatp/txn/status" ? "status" : (Object.keys(TXN) as (keyof typeof TXN)[]).find((k) => TXN[k] === method);
    const fn = name && (opts.participant?.[name] as ((req: unknown, ctx: RequestContext) => Promise<object>) | undefined);
    if (!fn) throw unsupported();
    return fn.call(opts.participant, params, ctx);
  }

  const task = (taskId: string, p: TxnProgress) => ({
    id: taskId, contextId: tasks.get(taskId)!.contextId,
    status: { state: p.error ? "TASK_STATE_FAILED" : TASK_STATE[p.state] ?? "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
    ...(p.record ? { artifacts: [{ artifactId: "record", name: "Transaction Record", extensions: [A2A_EXTENSION], parts: [{ data: p.record, mediaType: "application/json" }] }] } : {}),
    metadata: { [A2A_EXTENSION]: { txnId: p.txnId, planDigest: p.planDigest, state: p.state, ...(p.error ? { error: p.error } : {}) } },
  });

  async function rpc(req: Request, body: Rpc): Promise<{ result: object } | { error: { code: number; message: string } }> {
    const fail = (code: number, message: string) => ({ error: { code, message } });
    if (body?.jsonrpc !== "2.0" || typeof body.method !== "string") return fail(-32600, "not a JSON-RPC 2.0 request");
    if (req.headers.get("a2a-version") !== A2A_VERSION) return fail(-32009, `this agent speaks A2A ${A2A_VERSION}`);
    if (!(req.headers.get("a2a-extensions") ?? "").split(",").some((u) => u.trim() === A2A_EXTENSION)) return fail(-32008, `this agent requires ${A2A_EXTENSION}`);
    const params = body.params ?? {};

    if (body.method === "GetTask") {
      const notFound = fail(-32001, "Task not found"); // whether it doesn't exist or isn't the caller's (A2A §13.1)
      const t = tasks.get(String(params.id));
      if (!t || !opts.coordinator) return notFound;
      try {
        const proof = JSON.parse(Buffer.from(req.headers.get(A2A_PROOF_HEADER) ?? "", "base64url").toString("utf8")) as unknown;
        const who = await opts.trust.admit("GetTask", params, proof);
        return { result: task(String(params.id), await opts.coordinator.status({ txnId: t.txnId }, { caller: who.caller })) };
      } catch {
        return notFound;
      }
    }
    if (body.method === "CancelTask") return fail(-32002, "a transaction can't be cancelled from outside; it ends by its deadline");
    if (body.method !== "SendMessage") return ["SendStreamingMessage", "ListTasks", "SubscribeToTask"].includes(body.method) ? fail(-32004, `${body.method} is not supported`) : fail(-32601, "Method not found");

    const message = params.message as { parts?: { data?: { hatp?: HatpEnvelope } }[]; contextId?: unknown } | undefined;
    const envelope = Array.isArray(message?.parts) && message.parts.length === 1 ? message.parts[0]?.data?.hatp : undefined;
    if (!envelope || typeof envelope.method !== "string" || !envelope.params || typeof envelope.params !== "object" || Array.isArray(envelope.params)) return fail(-32602, "the message needs exactly one data part: { hatp: { method, params, proof } }");

    let answer: object;
    try {
      const hatpParams = envelope.params as Record<string, unknown>;
      const who = await opts.trust.admit(envelope.method, hatpParams, envelope.proof);
      const result = await dispatch(envelope.method, hatpParams, who);
      if (envelope.method === "hatp/txn/begin") {
        const p = result as TxnProgress;
        let id = taskOf.get(p.txnId);
        if (!id) {
          id = `task_${randomUUID()}`;
          taskOf.set(p.txnId, id);
          tasks.set(id, { txnId: p.txnId, contextId: typeof message?.contextId === "string" ? message.contextId : randomUUID() });
          if (tasks.size > 10_000) { // the coordinator service forgets ended transactions; so do their tasks, oldest first
            const [oldest, t] = tasks.entries().next().value!;
            tasks.delete(oldest);
            taskOf.delete(t.txnId);
          }
        }
        return { result: { task: task(id, p) } };
      }
      answer = { result };
    } catch (e) {
      if (!(e instanceof HatpError)) return fail(-32603, "Internal error"); // no answer about the effect: the caller must not read it as "not done"
      answer = { error: { code: e.code, message: e.message.replace(/^[A-Z_]+: /, "") } };
    }
    return { result: { message: { messageId: randomUUID(), role: "ROLE_AGENT", extensions: [A2A_EXTENSION], parts: [{ data: { hatp: answer }, mediaType: "application/json" }] } } };
  }

  return {
    card,
    async fetch(req) {
      const json = (value: object, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", "a2a-extensions": A2A_EXTENSION, ...(req.method === "GET" ? { "cache-control": "max-age=300" } : { "cache-control": "no-store" }) } });
      if (req.method === "GET" && new URL(req.url).pathname === AGENT_CARD_PATH) return json(card());
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      let body: Rpc;
      try {
        body = JSON.parse(await readLimited(req)) as Rpc;
      } catch (e) {
        if (e instanceof RangeError) return new Response(null, { status: 413 });
        return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON payload" } });
      }
      return json({ jsonrpc: "2.0", id: (body?.id as string | number | null) ?? null, ...(await rpc(req, body)) });
    },
  };
}

async function readLimited(req: Request): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of (req.body ?? []) as AsyncIterable<Uint8Array>) {
    size += c.byteLength;
    if (size > MAX_BODY) throw new RangeError("request too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** An A2A service as a node:http request listener. Terminate TLS here or in front of it. */
export function a2aListener(service: A2AService): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(",") : v);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const out = await service.fetch(new Request(new URL(req.url ?? "/", "http://a2a.invalid"), { method: req.method, headers, ...(hasBody ? { body: req as unknown as ReadableStream, duplex: "half" } : {}) } as RequestInit));
      res.writeHead(out.status, Object.fromEntries(out.headers)).end(Buffer.from(await out.arrayBuffer()));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  };
}

// ---------------------------------------------------------------------------------------------
// Client side

function requireHttps(url: string): URL {
  const u = new URL(url);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) throw new HatpError("NOT_SUPPORTED", `${url}: A2A endpoints must use https`);
  return u;
}

export interface A2APeerOptions {
  /** This agent's key: every request is signed with it. `signer.id` is the `agent://` id its organisation lists (spec §4.6). */
  signer: Signer;
  /**
   * The peer's keys as its organisation's discovery document gives them (`gateway.keys`). Used in place of the keys
   * the card states about itself. SHOULD be given whenever the peer belongs to another organisation.
   */
  keys?: Jwk[];
  /** Receives the peer's keys, so its receipts can be verified. */
  keyring?: KeyRing;
  fetch?: typeof fetch;
  /** Default 60 000. */
  requestTimeoutMs?: number;
}

/** An organisation's A2A endpoint, connected: its card read, its id checked. */
export interface A2APeer {
  id: string;
  roles: A2ARole[];
  request: HatpRequester;
}

/**
 * Reads a peer's Agent Card and returns a way to send it signed hatp/* requests. `cardUrl` comes from the
 * organisation's discovery document (`gateway.a2a`), `id` is what plans call it.
 */
export async function connectA2A(id: string, cardUrl: string, opts: A2APeerOptions): Promise<A2APeer> {
  const doFetch = opts.fetch ?? fetch;
  const timeout = opts.requestTimeoutMs ?? 60_000;
  const res = await doFetch(requireHttps(cardUrl), { headers: { accept: "application/json", "a2a-version": A2A_VERSION }, redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${cardUrl}: HTTP ${res.status}`);
  const card = (await res.json()) as A2AAgentCard;
  const p = card?.capabilities?.extensions?.find((e) => e.uri === A2A_EXTENSION)?.params as A2AExtensionParams | undefined;
  if (!p) throw new HatpError("NOT_SUPPORTED", `${cardUrl} does not declare the HATP extension`);
  if (p.version !== "0.1") throw new HatpError("NOT_SUPPORTED", `${id} speaks hatp ${String(p.version)}`);
  if (p.id !== id) throw new HatpError("INVALID_STATE", `${cardUrl} answers as ${String(p.id)}, not ${id}`);
  const keys = opts.keys ?? p.keys ?? [];
  const foreign = keys.find((k) => typeof k?.kid !== "string" || !k.kid.startsWith(`${id}#`));
  if (foreign) throw new HatpError("INVALID_STATE", `${id} has key ${String(foreign.kid)} outside its namespace`);
  opts.keyring?.add(...keys);
  const iface = card.supportedInterfaces?.find((i) => i.protocolBinding === "JSONRPC" && i.protocolVersion === A2A_VERSION);
  if (!iface) throw new HatpError("NOT_SUPPORTED", `${cardUrl} offers no A2A ${A2A_VERSION} JSON-RPC interface`);
  const endpoint = requireHttps(iface.url);

  const request: HatpRequester = async <T>(method: string, input: object, timeoutMs = timeout): Promise<T> => {
    // What is signed is exactly what is sent: JSON drops undefined fields, so drop them first.
    const params = JSON.parse(JSON.stringify(input)) as object;
    const proof = signRequest(opts.signer, { method, params, audience: id });
    const message = { messageId: randomUUID(), role: "ROLE_USER", extensions: [A2A_EXTENSION], parts: [{ data: { hatp: { method, params, proof } }, mediaType: "application/json" }] };
    const r = await doFetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", accept: "application/json", "a2a-version": A2A_VERSION, "a2a-extensions": A2A_EXTENSION },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "SendMessage", params: { ...(iface.tenant !== undefined ? { tenant: iface.tenant } : {}), message } }),
    });
    // Only an HATP answer says anything about the effect. Everything below is a plain Error: no answer (spec §5.3).
    if (!r.ok) throw new Error(`${id}: HTTP ${r.status}`);
    const body = (await r.json()) as { result?: { task?: { metadata?: Record<string, unknown>; artifacts?: { artifactId: string; parts?: { data?: unknown }[] }[] }; message?: { parts?: { data?: { hatp?: { result?: unknown; error?: { code: HatpCode; message: string } } } }[] } }; error?: { code: number; message: string } };
    if (body.error) throw new Error(`${id}: A2A error ${body.error.code}: ${body.error.message}`);
    const t = body.result?.task;
    if (t) {
      const record = t.artifacts?.find((a) => a.artifactId === "record")?.parts?.[0]?.data;
      return { ...(t.metadata?.[A2A_EXTENSION] as object), ...(record ? { record } : {}) } as T;
    }
    const hatp = body.result?.message?.parts?.[0]?.data?.hatp;
    if (typeof hatp?.error?.code === "string") throw new HatpError(hatp.error.code, String(hatp.error.message));
    if (!hatp?.result || typeof hatp.result !== "object") throw new Error(`${id}: the answer carries no HATP result`);
    return hatp.result as T;
  };
  return { id, roles: Array.isArray(p.roles) ? p.roles : [], request };
}

/** `connectA2A` for an endpoint of a discovery document: the domain says where the peer is and which keys are its own. */
export async function connectOrg(endpoint: OrgEndpoint | undefined, opts: A2APeerOptions): Promise<A2APeer> {
  if (!endpoint?.a2a) throw new HatpError("NOT_SUPPORTED", `${endpoint?.participant ?? "this organisation"} publishes no A2A endpoint`);
  return connectA2A(endpoint.participant, endpoint.a2a, { ...opts, ...(endpoint.keys ? { keys: endpoint.keys } : {}) });
}

/** A Participant in another organisation, for `createCoordinator`'s `participants` and `gateways`. */
export function a2aParticipant(peer: A2APeer): Participant {
  const isGateway = peer.roles.includes("human-gateway");
  if (!isGateway && !peer.roles.includes("participant")) throw new HatpError("NOT_SUPPORTED", `${peer.id} is not a participant`);
  const send = peer.request;
  return {
    id: peer.id,
    prepare: (req) => send(TXN.prepare, req),
    commit: (req) => send(TXN.commit, req),
    abort: (req) => send(TXN.abort, req),
    status: (req) => send("hatp/txn/status", req),
    ...(isGateway
      ? { estimate: (req) => send(TXN.estimate, req), tighten: (req) => send(TXN.tighten, req) }
      : { preview: (req) => send(TXN.preview, req), quote: (req) => send(TXN.quote, req), renew: (req) => send(TXN.renew, req), compensate: (req) => send(TXN.compensate, req) }),
  };
}

/**
 * A coordinator in another organisation, for an initiator. `run` submits a plan and polls until it has ended. Verify
 * the record yourself (`verifyRecord`) with keys you trust: it is the coordinator's account of what happened.
 */
export function a2aCoordinator(peer: A2APeer) {
  if (!peer.roles.includes("coordinator")) throw new HatpError("NOT_SUPPORTED", `${peer.id} is not a coordinator`);
  const begin = (plan: Plan) => peer.request<TxnProgress>("hatp/txn/begin", { plan });
  const status = (txnId: string) => peer.request<TxnProgress>("hatp/txn/status", { txnId });
  return {
    id: peer.id,
    begin,
    status,
    async run(plan: Plan, o: { pollMs?: number; signal?: AbortSignal } = {}): Promise<TxnProgress> {
      let p = await begin(plan);
      while (!p.record && !p.error) {
        await new Promise((r) => setTimeout(r, o.pollMs ?? 5000));
        o.signal?.throwIfAborted();
        try {
          p = await status(plan.txnId);
        } catch (e) {
          if (e instanceof HatpError) throw e; // an answer; anything else is a blip, and the next poll asks again
        }
      }
      return p;
    },
  };
}
