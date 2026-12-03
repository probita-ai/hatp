// The Recorder as an MCP proxy (spec/hatp-journal.md J§3, J§12, #122): an MCP server an unmodified agent connects
// to, which offers the tools of the servers behind it and journals every call through `recorder.call()`.
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { HatpError } from "hatp-protocol";
import type { JournalEntry } from "hatp-protocol";
import { JOURNAL_META } from "./journal.ts";
import { lowLevel, toMcpError } from "./wire.ts";
import type { Extra } from "./wire.ts";

/** A tool server behind the proxy. */
export interface ProxyBackend {
  /** The participant URI the Recorder knows this server by: its `servers(id)` must return this server for it. */
  id: string;
  /** A connected client, used to list the server's tools. Calls go through the Recorder, never through this directly. */
  client: Client;
  /** Put before each of this server's tool names, for servers whose tool names would otherwise clash. */
  prefix?: string;
}

export interface RecorderProxyOptions {
  backends: ProxyBackend[];
  /**
   * The run this session's calls are recorded in, called once, at its first tool call. Usually
   * `recorder.startRun({ agent, onBehalfOf })`, with the agent and principal the session authenticated as: never
   * from anything the agent sends.
   */
  run(extra: Extra): string | Promise<string>;
  /** Close the run when the session closes. Default true. */
  closeOnExit?: boolean;
}

/** What the proxy needs from a Recorder (`createRecorder` returns one). */
export interface ProxiedRecorder {
  call(runId: string, c: { participant: string; tool: string; arguments: Record<string, unknown> }): Promise<{ result: unknown; entry: JournalEntry }>;
  closeRun?(runId: string): Promise<unknown>;
}

export interface RecorderProxy {
  /** The run this session's calls go into, once its first call has started one. */
  runId(): string | undefined;
  /** Lists the backends' tools again, and tells the agent the list changed. */
  refresh(): Promise<void>;
}

async function listAll(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

/**
 * Makes `server` the agent's way to its tool servers (J§3): `tools/list` offers every backend's tools, and each
 * `tools/call` is forwarded through `recorder.call()`, so it is journaled, gated by the autonomy policy, and its undo
 * kept by the Recorder. The agent gets the tool's own result. Compensation tokens never reach it: `_meta["hatp/journal"]`
 * carries only the run, the entry and its undo window.
 *
 * Use one server per agent session (one per connection, as the MCP SDK does), a low-level `Server` or an
 * `McpServer` with no tools of its own. Make the proxy the agent's only network path to the backends, and run it
 * outside the agent's control (J§12): an agent that can reach a backend directly can skip the journal.
 */
export function serveRecorderProxy(server: Server | McpServer, recorder: ProxiedRecorder, opts: RecorderProxyOptions): RecorderProxy {
  const s = lowLevel(server);
  s.registerCapabilities({ tools: { listChanged: true } });

  let catalog: Promise<Map<string, { backend: ProxyBackend; tool: Tool }>> | undefined;
  const build = async () => {
    const out = new Map<string, { backend: ProxyBackend; tool: Tool }>();
    for (const backend of opts.backends) {
      for (const tool of await listAll(backend.client)) {
        const name = `${backend.prefix ?? ""}${tool.name}`;
        const other = out.get(name);
        if (other) throw new Error(`hatp-mcp: tool ${name} is offered by both ${other.backend.id} and ${backend.id}; give one of them a prefix`);
        out.set(name, { backend, tool });
      }
    }
    return out;
  };
  const tools = () => {
    catalog ??= build();
    // A failed listing is tried again next time, not remembered.
    return catalog.catch((e) => { catalog = undefined; throw e; });
  };

  let runId: string | undefined;
  let starting: Promise<string> | undefined;
  const runFor = (extra: Extra) => {
    starting ??= Promise.resolve(opts.run(extra)).then((id) => (runId = id));
    return starting.catch((e) => { starting = undefined; throw e; });
  };

  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...(await tools())].map(([name, { tool }]) => ({ ...tool, name })),
  }));

  s.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const found = (await tools()).get(name);
    if (!found) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`);
    const run = await runFor(extra);
    let out: { result: unknown; entry: JournalEntry };
    try {
      out = await recorder.call(run, { participant: found.backend.id, tool: found.tool.name, arguments: args ?? {} });
    } catch (e) {
      const entry = (e as { entry?: JournalEntry }).entry;
      const where = entry ? { runId: run, entryId: entry.entryId } : { runId: run };
      // In doubt: the call may have run. Never "not performed", so the agent doesn't simply try again (J§5.4).
      if (entry?.outcome === "in-doubt") throw toMcpError(new HatpError("OUTCOME_UNKNOWN", `${name} got no answer, so whether it took effect is unknown`), where);
      if (e instanceof HatpError) throw toMcpError(e, where);
      throw e;
    }
    const result = (out.result ?? { content: [] }) as CallToolResult;
    const { [JOURNAL_META]: _theirs, ...meta } = (result._meta ?? {}) as Record<string, unknown>;
    const undo = out.entry.undo ? { kind: out.entry.undo.kind, ...(out.entry.undo.undoBy ? { undoBy: out.entry.undo.undoBy } : {}) } : undefined;
    return { ...result, _meta: { ...meta, [JOURNAL_META]: { runId: run, entryId: out.entry.entryId, ...(undo ? { undo } : {}) } } };
  });

  if (opts.closeOnExit !== false && recorder.closeRun) {
    const close = recorder.closeRun.bind(recorder);
    const prev = s.onclose;
    s.onclose = () => {
      prev?.();
      if (starting) starting.then((id) => close(id)).catch(() => {});
    };
  }

  return {
    runId: () => runId,
    async refresh() {
      catalog = undefined;
      await tools();
      await s.sendToolListChanged().catch(() => {});
    },
  };
}
