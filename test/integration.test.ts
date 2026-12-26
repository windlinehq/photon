import { expect, test } from "bun:test";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPluginCliHost, startCore } from "@windline/core";
import type { AgentScope, InferenceRunRequest, InferenceScopeProvider, PluginContext, PluginDefinition } from "@windline/sdk";
import { plugin } from "../src";
import { Transport } from "../src/photon";
import { Store } from "../src/store";
import manifest from "../windline.json";

const projectId = "pho_prj_" + "1".repeat(26);
const space = "pho_spc_" + "2".repeat(26);
const human = "pho_usr_" + "3".repeat(26);
const receiver = "pho_usr_" + "4".repeat(26);
const apiVersion = "2026-07-01";
function event(id: number, text: string, sender = human) {
  const base = { platform: "imessage", projectId, metadata: {}, details: {} };
  const timestamp = new Date().toISOString();
  return {
    id: "pho_evt_" + id, type: "message.received", apiVersion, source: "imessage.photon", timestamp,
    data: { projectId, object: {
      projectId, platform: "imessage", metadata: {}, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      id: "pho_msg_" + id, content: { type: "text", format: "plain", text }, status: "received",
      sentBy: { ...base, id: sender, handle: "Sender", kind: "human" },
      receivedBy: { ...base, id: receiver, handle: "Receiver", kind: "agent" },
      space: { ...base, id: space, kind: "direct", participantIds: [sender, receiver] },
      timestamps: { receivedAt: timestamp },
    } },
  };
}

test.each(["new", "retry", "existing"] as const)("nested Photon principal with %s session, reconnect and replay", async target => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-test-"));
  const home = temp.path;
  const plugins = join(home, "plugins");
  const fixture = join(plugins, "fixture");
  await mkdir(fixture, { recursive: true });
  for (const name of ["agent", "context"]) await symlink(resolve(import.meta.dir, "../../" + name), join(plugins, "windline-" + name));
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "fixture", entry: "index.js", provides: ["inference@1"], want: ["agent@1"],
  }));
  const xmlMode = target === "existing";
  const firstReply = xmlMode ? '<effect name="big"><b>Ready</b></effect>' : "**bold** *italic* ~~removed~~";
  const requests: InferenceRunRequest[] = [];
  const inference: InferenceScopeProvider = {
    getCapabilities: () => ({
      provider: "fixture", label: "Fixture", supportsTools: true, supportsStreaming: true,
      supportsStructuredOutput: false, supportsImages: false, canDisableNativeTools: true,
      nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false, exposesCompactionBoundary: false,
    }),
    listModels: () => [{ provider: "fixture", id: "model", label: "model", supportsTools: true }],
    async run(_, request, options) {
      requests.push(request);
      if (requests.length === 2) {
        const result = await options!.tools!.call("react", "tool_call", {
          name: "windline-photon/photon_react", arguments: {emoji:"\u{1F44D}"},
        }, options!.signal!);
        if (result.isError) throw new Error("Reaction failed");
      }
      options?.onEvent?.({ type: "reasoning_delta", text: "private" });
      return { reason: "stop", text: requests.length === 1 ? firstReply : "reply 2" };
    },
  };
  let ctx!: PluginContext;
  const entry = join(fixture, "index.js");
  await writeFile(entry, "export default {};");
  Object.assign((await import(entry)).default, {
    init(context) { ctx = context; }, scopes: { "inference@1": inference },
  } satisfies PluginDefinition);
  const logs: string[] = [];
  const start = () => startCore({ home, log: line => logs.push(line) });
  const bootstrap = await start();
  const call = <K extends keyof AgentScope>(method: K, ...args: Parameters<NonNullable<AgentScope[K]>>) =>
    ctx.scope("agent@1").call(method, ...args) as ReturnType<NonNullable<AgentScope[K]>>;
  let project: string;
  let sessionId: string | undefined;
  try {
    expect(bootstrap.rejected).toEqual([]);
    const p = bootstrap.permissions;
    p.attachPrincipal("plugin:windline-agent", "root");
    const owner = p.createUser("owner");
    const service = p.createUser("photon-service");
    p.attachPrincipal("plugin:windline-photon", service.id);
    for (const node of ["agent.projects.write", "agent.projects.read", "inference.run", "agent.sessions.create", "photon.react"]) {
      p.grantUserPermission(owner.id, node);
      if (node !== "agent.projects.write") p.grantUserPermission(service.id, node);
    }
    p.attachPrincipal("plugin:windline-photon:" + human, owner.id);
    expect(p.check({principal:"plugin:windline-photon", permission:p.mintTokenNode(owner.id)}).allowed).toBe(false);
    p.grantUserPermission(service.id, "context.decorators.write");
    if (xmlMode) p.grantUserPermission(service.id, "context.entries.write");
    const { token } = bootstrap.tokens.mint({ userId: owner.id });
    const { delegation } = ctx.tokens.signDelegation({ token, plugin: "windline-agent" });
    project = (await call("createProject", {
      name: "Test", workspaceDir: home, delegation, defaultModel: {provider:"fixture", model:"model"},
    })).id;
    if (target === "existing") {
      sessionId = (await call("createSession", {projectId: project, delegation, approvalMode: "bypass"})).id;
      p.grantUserPermission(service.id, `agent.sessions.${sessionId}.read`);
      p.grantUserPermission(service.id, `agent.sessions.${sessionId}.write`);
    }
  } finally { await bootstrap.stop(); }

  const starts: number[] = [];
  const auth: string[] = [];
  const messages: unknown[] = [];
  const keys: (string | null)[] = [];
  const failedApprovalKeys: (string | null)[] = [];
  let failApprovalOnce = target === "retry";
  let answer: (text: string) => void;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req, server) {
      auth.push(req.headers.get("authorization") ?? "");
      if (server.upgrade(req)) return;
      const body = await req.json() as {content:{text?:string}};
      const code = body.content.text?.match(/\/approve (\S+)/)?.[1];
      if (code && failApprovalOnce) {
        failApprovalOnce = false;
        failedApprovalKeys.push(req.headers.get("idempotency-key"));
        return Response.json({ ...event(5, "reply").data.object, status: "failed" }, { status: 202 });
      }
      messages.push(body);
      if (code) answer("/approve " + code);
      keys.push(req.headers.get("idempotency-key"));
      return Response.json({ ...event(5, "reply").data.object, status: "dispatched" }, {status: 202});
    },
    websocket: {
      open(ws) { ws.send('0{"pingInterval":25000,"pingTimeout":20000}'); },
      message(ws, raw) {
        const packet = String(raw);
        if (packet === "40") ws.send("40");
        if (!packet.startsWith("421[")) return;
        const [, {startSeq}] = JSON.parse(packet.slice(3));
        starts.push(startSeq);
        ws.send("431" + JSON.stringify([{ ok: true, startSeq: startSeq || 20, apiVersion }]));
        const deliver = (seq: number, e: unknown) => ws.send("42" + JSON.stringify(["delivery", e, { seq }]));
        answer = text => deliver(25, event(4, text));
        if (starts.length === 1) {
          deliver(21, event(1, "ignored", "pho_usr_unknown"));
          deliver(22, event(2, "first"));
          setTimeout(() => ws.close(), 350);
        } else {
          deliver(22, event(2, "first"));
          deliver(23, event(2, "first"));
          deliver(24, event(3, "second"));
        }
      },
    },
  });
  const dir = join(plugins, manifest.name);
  await mkdir(dir);
  await writeFile(join(dir, "windline.json"), JSON.stringify({ ...manifest, entry: "index.js" }));
  const file = join(dir, "index.js");
  await writeFile(file, "export default {};");
  Object.assign((await import(file)).default, plugin((id, _, signal) =>
    new Transport(id, "fixture-key", signal, server.url.origin)));
  await writeFile(join(home, "config.toml"), `[windline-photon]
enabled = true
xmlMode = ${xmlMode}
projectId = "${projectId}"
routes = [{ spaceId = "${space}", ${sessionId ? `sessionId = "${sessionId}"` : `projectId = "${project}"`}, trusted = true, interactions = true, toolUpdates = true }]
`);
  const old = process.env.PHOTON_API_KEY;
  process.env.PHOTON_API_KEY = "fixture-key";
  try {
    const core = await start();
    try {
      expect(core.rejected, logs.join("\n")).toEqual([]);
      const expected = sessionId ? 4 : 5;
      for (let i = 0; i < 250 && messages.length < expected; i++) await Bun.sleep(40);
      expect(starts, logs.join("\n")).toEqual([0, 22]);
      expect(auth.every(h => h === "Bearer fixture-key")).toBe(true);
      expect(requests, logs.join("\n")).toHaveLength(2);
      expect(requests[0].systemPrompt?.includes("iMessage XML fragment") ?? false).toBe(xmlMode);
      expect(requests[0].ownerUserId).toBe("owner");
      expect(requests[0].handoff?.sessionId).toBe(requests[1].handoff?.sessionId);
      expect(JSON.stringify(requests[0].handoff?.entries)).toContain("Photon message");
      const actualSession = requests[0].handoff!.sessionId;
      if (sessionId) expect(actualSession).toBe(sessionId);
      const token = core.tokens.mint({ userId: "owner" }).token;
      const { delegation } = ctx.tokens.signDelegation({ token, plugin: "windline-agent" });
      const entries = await call("getSessionMessages", actualSession, {delegation});
      expect(entries.filter(m => m.role === "user").map(m => [m.caller, !!m.untrusted])).toEqual([
        ["plugin:windline-photon:" + human, false], ["plugin:windline-photon:" + human, false],
      ]);
      expect(messages, logs.join("\n")).toHaveLength(expected);
      expect(messages.some(m => JSON.stringify(m).includes("/approve"))).toBe(!sessionId);
      expect(messages).toContainEqual({
        spaceId: space, senderId: receiver, parentMessageId: "pho_msg_3",
        content: {type:"reaction", kind:"emoji", reaction:"\u{1F44D}"},
      });
      expect(messages).toContainEqual({
        spaceId: space, senderId: receiver,
        content: {type:"text", format:xmlMode ? "xml" : "markdown", text:firstReply},
      });
      expect(messages).toContainEqual({spaceId: space, senderId: receiver,
        content: {type:"text",format:"plain",text:"Using photon_react"}});
      expect(messages).toContainEqual({spaceId: space, senderId: receiver,
        content: {type:"text",format:xmlMode ? "xml" : "plain",text:"reply 2"}});
      expect(JSON.stringify(messages)).not.toContain("private");
      expect(keys.every(Boolean)).toBe(true);
      expect(new Set(keys).size).toBe(expected);
      if (target === "retry") {
        expect(failedApprovalKeys).toHaveLength(1);
        expect(keys).toContain(failedApprovalKeys[0]);
        expect(logs.some(line => line.includes("Photon progress or interaction notification failed."))).toBe(true);
      }
    } finally { await core.stop(); }
  } finally {
    if (old === undefined) delete process.env.PHOTON_API_KEY;
    else process.env.PHOTON_API_KEY = old;
    await server.stop(true);
  }
}, 15000);

test("cliInvocation prevents Photon from subscribing even when argv[2] is not 'plugin', while preserving bindings, recent, session cleanup, and runtime listening", async () => {
  expect(process.argv[2]).not.toBe("plugin");
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-cli-lifecycle-"));
  const home = temp.path;
  const plugins = join(home, "plugins");
  const fixture = join(plugins, "fixture");
  await mkdir(fixture, { recursive: true });
  for (const name of ["agent", "context"]) await symlink(resolve(import.meta.dir, "../../" + name), join(plugins, "windline-" + name));
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "fixture", entry: "index.js", provides: ["inference@1"], want: ["agent@1", "tools@1"],
  }));
  const inference: InferenceScopeProvider = {
    getCapabilities: () => ({
      provider: "fixture", label: "Fixture", supportsTools: true, supportsStreaming: true,
      supportsStructuredOutput: false, supportsImages: false, canDisableNativeTools: true,
      nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false, exposesCompactionBoundary: false,
    }),
    listModels: () => [{ provider: "fixture", id: "model", label: "model", supportsTools: true }],
    async run() { return { reason: "stop", text: "ok" }; },
  };
  let ctx!: PluginContext;
  const entry = join(fixture, "index.js");
  await writeFile(entry, "export default {};");
  Object.assign((await import(entry)).default, {
    init(context) { ctx = context; }, scopes: { "inference@1": inference },
  } satisfies PluginDefinition);

  const wsStarts: number[] = [];
  let recentCalls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname.includes("/messages")) {
        recentCalls++;
        return Response.json({ items: [event(1, "hello").data.object], hasMore: false, nextCursor: null });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) { ws.send('0{"pingInterval":25000,"pingTimeout":20000}'); },
      message(ws, raw) {
        const packet = String(raw);
        if (packet === "40") ws.send("40");
        if (!packet.startsWith("421[")) return;
        const [, { startSeq }] = JSON.parse(packet.slice(3));
        wsStarts.push(startSeq);
        ws.send("431" + JSON.stringify([{ ok: true, startSeq: startSeq || 1, apiVersion }]));
      },
    },
  });

  const dir = join(plugins, manifest.name);
  await mkdir(dir);
  await writeFile(join(dir, "windline.json"), JSON.stringify({ ...manifest, entry: "index.js" }));
  const file = join(dir, "index.js");
  await writeFile(file, "export default {};");
  Object.assign((await import(file)).default, plugin((id, _, signal) =>
    new Transport(id, "fixture-key", signal, server.url.origin)));

  const call = <K extends keyof AgentScope>(method: K, ...args: Parameters<NonNullable<AgentScope[K]>>) =>
    ctx.scope("agent@1").call(method, ...args) as ReturnType<NonNullable<AgentScope[K]>>;
  const old = process.env.PHOTON_API_KEY;
  process.env.PHOTON_API_KEY = "fixture-key";
  try {
    // Bootstrap project, session, and a saved Photon binding.
    let sessionId!: string;
    let projectIdTarget!: string;
    const bootstrap = await startCore({ home, log() {}, cliInvocation: true });
    try {
      const p = bootstrap.permissions;
      p.attachPrincipal("plugin:windline-agent", "root");
      const service = p.createUser("photon-service");
      p.attachPrincipal("plugin:windline-photon", service.id);
      p.grantUserPermission(service.id, "context.decorators.write");
      const rootToken = bootstrap.getRootCliToken();
      const { delegation } = ctx.tokens.signDelegation({ token: rootToken, plugin: "windline-agent" });
      projectIdTarget = (await call("createProject", {
        name: "Test", workspaceDir: home, delegation, defaultModel: { provider: "fixture", model: "model" },
      })).id;
      sessionId = (await call("createSession", { projectId: projectIdTarget, delegation })).id;
    } finally {
      await bootstrap.stop();
    }

    const store = new Store(join(home, "data", manifest.name), projectId);
    try {
      store.save({
        address: { space, receiver, sender: human, platform: "imessage", direct: true, message: "pho_msg_1" },
        session: sessionId, user: "root", target: "session:" + sessionId, trusted: false,
      });
    } finally {
      store.close();
    }

    await writeFile(join(home, "config.toml"), `[windline-photon]
enabled = true
projectId = "${projectId}"
routes = [{ spaceId = "${space}", sessionId = "${sessionId}" }]
`);

    // 1. CLI invocation: must not subscribe even though process.argv[2] !== "plugin",
    //    while bindings, recent, and SessionDelete cleanup all work.
    const cliCore = await startCore({ home, log() {}, cliInvocation: true });
    try {
      expect(cliCore.rejected).toEqual([]);
      await Bun.sleep(250);
      expect(wsStarts).toEqual([]);

      const out: string[] = [];
      const err: string[] = [];
      const cli = createPluginCliHost({
        interactive: false,
        io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      });
      expect(await cliCore.runPlugin(manifest.name, ["bindings", "--json"], cli)).toBe(0);
      expect(JSON.parse(out.at(-1)!)).toEqual([
        { sessionId, userId: "root", spaceId: space, receiverId: receiver },
      ]);
      expect(await ctx.scopes.call("tools@1", manifest.name, "listTools"))
        .toEqual([expect.objectContaining({ name: "photon_react" })]);
      expect(await ctx.scopes.call("tools@1", manifest.name, "getTool", "photon_react"))
        .toEqual(expect.objectContaining({ name: "photon_react" }));
      expect(wsStarts).toEqual([]);
      expect(await cliCore.runPlugin(manifest.name, ["recent", "--json"], cli)).toBe(0);
      expect(recentCalls).toBe(1);
      expect(JSON.parse(out.at(-1)!)).toEqual([
        { platform: "imessage", spaceId: space, kind: "direct", senderId: human, receiverId: receiver },
      ]);

      const rootToken = cliCore.getRootCliToken();
      const { delegation } = ctx.tokens.signDelegation({ token: rootToken, plugin: "windline-agent" });
      await call("deleteSession", sessionId, { delegation });
      expect(await cliCore.runPlugin(manifest.name, ["bindings", "--json"], cli)).toBe(0);
      expect(JSON.parse(out.at(-1)!)).toEqual([]);
      expect(err).toEqual([]);
      expect(wsStarts).toEqual([]);
    } finally {
      await cliCore.stop();
    }

    // 2. Runtime start (without cliInvocation) connects and subscribes normally.
    const runtimeCore = await startCore({ home, log() {} });
    try {
      expect(runtimeCore.rejected).toEqual([]);
      for (let i = 0; i < 100 && wsStarts.length === 0; i++) await Bun.sleep(25);
      expect(wsStarts.length).toBeGreaterThanOrEqual(1);
    } finally {
      await runtimeCore.stop();
    }
  } finally {
    if (old === undefined) delete process.env.PHOTON_API_KEY;
    else process.env.PHOTON_API_KEY = old;
    await server.stop(true);
  }
}, 15000);
