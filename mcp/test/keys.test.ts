// Key rotation over MCP (spec §8.2, #115): a journal participant keeps advertising its earlier keys, marked retired
// or revoked, so a Recorder still checks what they signed, or learns not to trust them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createSigner, KeyRing, rotateSigner } from "hatp-protocol";
import { z } from "zod";
import { hatpCapabilityOf, journalTools, mcpJournalServer } from "../src/index.ts";

function crm(previousKeys: Parameters<typeof journalTools>[1]["previousKeys"], signer = createSigner("mcp://crm.acme.com/hatp")) {
  const server = new McpServer({ name: "crm", version: "0.0.0" });
  server.registerTool("touch", { inputSchema: { n: z.number() } }, async () => ({ content: [{ type: "text", text: "ok" }] }));
  journalTools(server, { signer, previousKeys, tools: { touch: { undo: { kind: "none", reason: "Logged" }, effect: () => ({ summary: "touched" }) } } });
  return server;
}

test("earlier keys are advertised with their lifecycle, and a Recorder's keyring learns it", async () => {
  const k1 = createSigner("mcp://crm.acme.com/hatp");
  const { signer: k2, retired } = rotateSigner(k1);
  const server = crm([retired], k2);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "recorder", version: "0.0.0" });
  await client.connect(c);
  assert.deepEqual(hatpCapabilityOf(client)?.keys, [retired, k2.publicJwk]);
  const keyring = new KeyRing().add(k1.publicJwk); // what it knew before the rotation
  mcpJournalServer("mcp://crm.acme.com/hatp", client, { keyring });
  assert.equal(keyring.get(k1.kid)?.retiredAt, retired.retiredAt, "the retirement is learned");
  assert.deepEqual(keyring.get(k2.kid), k2.publicJwk);
});

test("journalTools refuses earlier keys outside its namespace, the current key, or ones not marked retired or revoked", () => {
  const k1 = createSigner("mcp://crm.acme.com/hatp");
  const { signer: k2, retired } = rotateSigner(k1);
  assert.throws(() => crm([{ ...createSigner("mcp://other.example/hatp").publicJwk, retiredAt: retired.retiredAt }], k2), /outside/);
  assert.throws(() => crm([{ ...k2.publicJwk, retiredAt: retired.retiredAt }], k2), /current key/);
  assert.throws(() => crm([k1.publicJwk], k2), /neither retiredAt nor revokedAt/);
});
