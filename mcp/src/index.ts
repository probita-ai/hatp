// MCP binding for HATP (spec §9): serve a Participant from an MCP server, and give the
// coordinator a Participant backed by an MCP client session.
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CALL_METHODS, HatpError, signRequest } from "hatp-protocol";
import type { CallService, CoordinatorService, HatpRequester, Signer, TrustGuard, Jwk, KeyRing, LateDecision, LockService, Participant, PrepareRequest, RequestContext, ResolveRequest, ResolveResult, Tier, UndoDeclaration } from "hatp-protocol";
import { z } from "zod";
import { advertiseExtension, extensionOf, listenLate, pushLate, request, toMcpError } from "./wire.ts";
import type { Extra, LateSource } from "./wire.ts";

export { HATP_ERROR, LATE_NOTIFICATION } from "./wire.ts";
export * from "./gateway.ts";
export * from "./journal.ts";
export * from "./proxy.ts";

/**
 * What a server advertises in `capabilities.extensions["ai.probita/human-gateway"].hatp` (spec §9). A server with
 * the `journal` or `recorder` role says `0.3` and still accepts 0.1 Plans (J§1.3).
 */
export interface HatpCapability {
  version: "0.1" | "0.3";
  roles: ("participant" | "human-gateway" | "directory" | "locks" | "journal" | "recorder" | "coordinator" | "calls")[];
  /** `tier` describes the operation inside a transaction; `undo` and `amountFrom` describe direct calls (J§4). */
  operations?: Record<string, { tier?: Tier; maxLeaseSeconds?: number; maxHoldSeconds?: number; undo?: UndoDeclaration; amountFrom?: string; preview?: boolean }>;
  /** Each kid MUST start with the participant's URI followed by "#". */
  keys: Jwk[];
}

/**
 * The HATP capability a connected server advertised: under the extension, or, from servers built with
 * hatp-mcp 0.2.0 or earlier, under `capabilities.experimental.hatp`.
 */
export function hatpCapabilityOf(client: Client): HatpCapability | undefined {
  return (extensionOf(client)?.hatp ?? client.getServerCapabilities()?.experimental?.hatp) as HatpCapability | undefined;
}

const METHODS = {
  prepare: "hatp/txn/prepare",
  preview: "hatp/txn/preview",
  quote: "hatp/txn/quote",
  commit: "hatp/txn/commit",
  abort: "hatp/txn/abort",
  compensate: "hatp/txn/compensate",
  renew: "hatp/txn/renew",
  estimate: "hatp/txn/estimate",
  tighten: "hatp/txn/tighten",
  status: "hatp/txn/status",
} as const;
type Method = keyof typeof METHODS;
const RESOLVE = "hatp/directory/resolve";
const LOCKS = { acquire: "hatp/lock/acquire", renew: "hatp/lock/renew", release: "hatp/lock/release" } as const;

/** What a Directory answers over MCP (spec §4.4). `Directory` from hatp-protocol fits. */
export interface Resolver {
  resolve(req: ResolveRequest): ResolveResult | Promise<ResolveResult>;
}

/** The parameters a remote agent may send; the server's clock, not the caller's, decides deadlines. */
export type RemoteResolveRequest = Omit<ResolveRequest, "now">;

export interface ServeHatpOptions {
  /** Answers hatp/directory/resolve when `capability.roles` includes "directory". Without it, resolve is NOT_SUPPORTED. */
  directory?: Resolver;
  /** Answers hatp/lock/* when `capability.roles` includes "locks" (spec §7.6). `createLockManager()` from hatp-protocol fits. */
  locks?: LockService;
  /**
   * Who is calling, from what the transport authenticated. A preview is bound to it (spec §5.6). Default:
   * `extra.authInfo.clientId`.
   */
  caller?(extra: Extra): string | undefined;
  /**
   * Accept requests only from agents this guard admits (spec §4.6): for a server other organisations reach. Every
   * method served here then needs a caller proof, and the verified agent is the caller. `trust.self` is this
   * server's participant URI. It doesn't cover `hatp/ask/*`, `hatp/journal/*` or `tools/call`.
   */
  trust?: TrustGuard;
  /** Lets agents submit plans with hatp/txn/begin (spec §7.8). `createCoordinatorService()` fits. Needs `trust` or `caller`. */
  coordinator?: CoordinatorService;
  /** Serves hatp/call/* (spec/hatp-calls.md). `createCallService()` fits. Needs `trust` or `caller`. */
  calls?: Pick<CallService, "handle">;
}

/** Where a caller proof travels in a request's `_meta` (spec §4.6). */
export const CALLER_META = "hatp/caller";

/**
 * Makes an MCP server an HATP participant, Human Gateway or Directory: advertises the capability,
 * handles hatp/txn/* by delegating to `participant`, and hatp/directory/resolve by delegating to
 * `options.directory`. Call before connecting the server. Existing tools are untouched and stay
 * callable outside any transaction.
 *
 * Results go out as the Directory returns them. A Directory serving agents outside its
 * organisation coarsens what it returns itself (spec §4.2); the binding doesn't know who is asking.
 */
export function serveHatp(server: Server | McpServer, participant: Participant | undefined, capability: HatpCapability, options: ServeHatpOptions = {}): void {
  const s = "server" in server ? server.server : server;
  const handle = (method: string, fn: (req: Record<string, unknown>, ctx: RequestContext) => Promise<object>) =>
    s.setRequestHandler(z.object({ method: z.literal(method), params: z.record(z.string(), z.unknown()) }), async ({ params }, extra) => {
      const { _meta, ...req } = params;
      try {
        return { ...(await fn(req, options.trust
          ? await options.trust.admit(method, req, (_meta as Record<string, unknown> | undefined)?.[CALLER_META])
          : { caller: callerOf(extra as Extra) })) };
      } catch (e) {
        if (e instanceof HatpError) throw toMcpError(e);
        throw e;
      }
    });

  if ((options.coordinator || options.calls) && !options.trust && !options.caller) throw new Error("hatp-mcp: coordinator and calls need to know who is calling: give trust or caller");
  const callerOf = options.caller ?? ((extra: Extra) => extra.authInfo?.clientId);
  // A Human Gateway pushes a late decision on a vote to the coordinator session that asked for it (hatp-asks.md §8.1).
  const prepared = new Set<string>();
  if (capability.roles.includes("human-gateway")) pushLate(s, participant as LateSource | undefined, (sub) => sub.kind === "vote" && prepared.has(sub.txnId));
  advertiseExtension(s, { hatp: { ...capability } });
  // Also at the old location for now, so clients built with hatp-mcp 0.2.0 still find this server (spec §9).
  s.registerCapabilities({ experimental: { hatp: { ...capability } } });
  for (const [name, method] of Object.entries(METHODS) as [Method, string][]) {
    const fn = participant?.[name] as ((req: unknown, ctx: RequestContext) => Promise<object>) | undefined;
    if (!fn) continue; // the client gets MethodNotFound, which it reports as NOT_SUPPORTED
    if (name === "status" && options.coordinator) continue; // both share the method: handled below
    handle(method, (req, ctx) => {
      if (name === "prepare" && typeof req.txnId === "string") prepared.add(req.txnId);
      return fn.call(participant, req, ctx);
    });
  }
  if (options.coordinator) {
    const coordinator = options.coordinator;
    handle("hatp/txn/begin", (req, ctx) => coordinator.begin(req as unknown as Parameters<CoordinatorService["begin"]>[0], ctx));
    handle(METHODS.status, async (req, ctx) => {
      if (req.branchId === undefined) return coordinator.status(req as { txnId: string }, ctx);
      if (!participant?.status) throw new HatpError("NOT_SUPPORTED", "status of a branch");
      return participant.status(req as unknown as Parameters<NonNullable<Participant["status"]>>[0]);
    });
  }
  if (options.calls) {
    const calls = options.calls;
    for (const m of CALL_METHODS) handle(`hatp/call/${m}`, (req, ctx) => calls.handle(`hatp/call/${m}`, req, ctx));
  }
  if (options.locks && capability.roles.includes("locks")) {
    const locks = options.locks;
    handle(LOCKS.acquire, async (req) => {
      if (typeof req.resource !== "string") throw new HatpError("PLAN_INVALID", "resource required");
      return locks.acquire(req as unknown as Parameters<LockService["acquire"]>[0]);
    });
    handle(LOCKS.renew, async (req) => locks.renew(req as unknown as Parameters<LockService["renew"]>[0]));
    handle(LOCKS.release, async (req) => locks.release(req as unknown as Parameters<LockService["release"]>[0]));
  }
  if (options.directory && capability.roles.includes("directory")) {
    const directory = options.directory;
    handle(RESOLVE, async (req) => {
      if (typeof req.address !== "string") throw new HatpError("PLAN_INVALID", "address required");
      const { address, requirement, exclude, deadline, assurance } = req as RemoteResolveRequest;
      return directory.resolve({ address, requirement, exclude, deadline, assurance });
    });
  }
}

export interface McpParticipantOptions {
  /** Receives the keys the server advertises, so the coordinator can verify its receipts. */
  keyring?: KeyRing;
  /** Signs every request, for a server that checks who calls (`ServeHatpOptions.trust`). `signer.id` is this agent's id. */
  signer?: Signer;
  /**
   * The server's keys as its organisation's discovery document gives them (`gateway.keys`, spec §4.6). Used in place
   * of the ones it advertises about itself. SHOULD be given for a server of another organisation.
   */
  keys?: Jwk[];
  /** Timeout for requests other than prepare. Default: the MCP SDK's (60 s). */
  requestTimeoutMs?: number;
  /** Added to the time left until the plan deadline to get prepare's timeout. Default 30 s. */
  prepareGraceMs?: number;
  /**
   * For a Human Gateway: called with each decision that reaches it after its vote on one of this coordinator's
   * transactions closed, once its signature checks (hatp-asks.md §8.1). It changes nothing: the vote stands.
   * Asking again means a new transaction with a new plan, and is yours to decide.
   */
  onLateDecision?: (record: LateDecision) => void;
}

/**
 * A Participant that sends hatp/txn/* over an MCP client session, for use with createCoordinator.
 * `id` is the participant URI used in plans. The client must already be connected.
 */
export function mcpParticipant(id: string, client: Client, opts: McpParticipantOptions = {}): Participant {
  const cap = hatpCapabilityOf(client);
  if (!cap) throw new HatpError("NOT_SUPPORTED", `${id} does not advertise the hatp capability`);
  if (cap.version !== "0.1" && cap.version !== "0.3") throw new HatpError("NOT_SUPPORTED", `${id} speaks hatp ${cap.version}`);
  // Keys are self-asserted, so a server may only vouch for kids in its own namespace;
  // otherwise it could replace another participant's key in a shared keyring.
  const foreign = (cap.keys ?? []).find((k) => !k.kid.startsWith(`${id}#`));
  if (foreign) throw new HatpError("INVALID_STATE", `${id} advertises key ${foreign.kid} outside its namespace`);
  opts.keyring?.add(...(opts.keys ?? cap.keys ?? []));
  if (opts.onLateDecision) listenLate(client, id, opts.keys ?? cap.keys ?? [], opts.onLateDecision);

  const call = <T>(name: Method, params: object, timeout = opts.requestTimeoutMs): Promise<T> => request<T>(client, id, METHODS[name], opts.signer ? proven(opts.signer, id, METHODS[name], params) : params, timeout);
  // Prepare can take as long as the plan allows: a Human Gateway answers when the human decides.
  const prepareTimeout = (req: PrepareRequest) => Math.max(opts.requestTimeoutMs ?? 60_000, Date.parse(req.plan.deadline) - Date.now() + (opts.prepareGraceMs ?? 30_000));

  const p: Participant = {
    id,
    prepare: (req) => call("prepare", req, prepareTimeout(req)),
    commit: (req) => call("commit", req),
    abort: (req) => call("abort", req),
    // A branch that voted pending is asked again with status (spec §7.7). Servers that never vote pending needn't serve it.
    status: (req) => call("status", req),
  };
  if (cap.roles.includes("participant")) {
    p.preview = (req) => call("preview", req);
    p.quote = (req) => call("quote", req);
    p.renew = (req) => call("renew", req);
    p.compensate = (req) => call("compensate", req);
  }
  if (cap.roles.includes("human-gateway")) {
    p.estimate = (req) => call("estimate", req);
    p.tighten = (req) => call("tighten", req);
  }
  return p;
}

/** `params` as they will be sent, with a caller proof over exactly them. JSON drops undefined fields, so they are dropped first. */
function proven(signer: Signer, audience: string, method: string, params: object): object {
  const sent = JSON.parse(JSON.stringify(params)) as object;
  return { ...sent, _meta: { [CALLER_META]: signRequest(signer, { method, params: sent, audience }) } };
}

/**
 * Sends any hatp/* request as `signer`'s agent, for `createCallClient` or to submit plans (`hatp/txn/begin`). `id`
 * is the server's participant URI.
 */
export function mcpRequester(id: string, client: Client, opts: { signer?: Signer; requestTimeoutMs?: number } = {}): HatpRequester {
  return (method, params, timeoutMs = opts.requestTimeoutMs) => request(client, id, method, opts.signer ? proven(opts.signer, id, method, params) : params, timeoutMs);
}

/**
 * A Directory reached over an MCP client session (spec §4.4), so an agent can look up candidate
 * humans before it builds a plan. The server must advertise the "directory" role.
 */
export function mcpDirectory(id: string, client: Client, opts: { requestTimeoutMs?: number; signer?: Signer } = {}): { id: string; resolve(req: RemoteResolveRequest): Promise<ResolveResult> } {
  const cap = hatpCapabilityOf(client);
  if (!cap?.roles.includes("directory")) throw new HatpError("NOT_SUPPORTED", `${id} does not advertise the hatp directory role`);
  return {
    id,
    resolve: ({ address, requirement, exclude, deadline, assurance }) => mcpRequester(id, client, opts)<ResolveResult>(RESOLVE, { address, requirement, exclude, deadline, assurance }),
  };
}

/** A lock service reached over an MCP client session (spec §7.6). The server must advertise the "locks" role. */
export function mcpLocks(id: string, client: Client, opts: { requestTimeoutMs?: number; signer?: Signer } = {}): LockService & { id: string } {
  const cap = hatpCapabilityOf(client);
  if (!cap?.roles.includes("locks")) throw new HatpError("NOT_SUPPORTED", `${id} does not advertise the hatp locks role`);
  const send = mcpRequester(id, client, opts);
  return {
    id,
    acquire: (req) => send(LOCKS.acquire, req),
    renew: (req) => send(LOCKS.renew, req),
    release: (req) => send(LOCKS.release, req),
  };
}
