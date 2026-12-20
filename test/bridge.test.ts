import { expect, spyOn, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentInteractionEvent, AgentRunEndedEvent, AgentToolRunEvent, PluginContext, SendMessageInput } from "@windline/sdk";
import type { EventStreamItem, SendContent } from "@photon-ai/api/2026-07-01";
import { Bridge } from "../src/bridge";
import { routes, type Route } from "../src/config";
import { Transport, textChunks, type Address } from "../src/photon";

const route = { userId: "owner", senderId: "person", spaceId: "space", sessionId: "existing" };
const projectId = "project";
function delivery(seq: number, text = "hi", changes = {}): EventStreamItem {
  return { kind: "delivery", seq, event: { unknown: false, type: "message.received", data: { projectId, object: {
    id: "m" + seq, projectId, status: "received", platform: "imessage", timestamps: {receivedAt:"now"},
    sentBy: { kind: "human", id: "person" }, receivedBy: { kind: "agent", id: "bot" },
    space: { kind: "direct", id: "space" }, content: {type:"text", text}, ...changes,
  } } } } as unknown as EventStreamItem;
}

function fixture(dir: string, rule: Route = route) {
  const messages: SendMessageInput[] = [];
  const answers: unknown[][] = [];
  const outputs: { to: Address; content: SendContent; key: string; signal?: AbortSignal }[] = [];
  const logs: string[] = [];
  const principals = new Map<string, string>();
  const senders: string[] = [];
  let failInput = false;
  let failOutput = false;
  let runState: Record<string, unknown> = {kind:"turn", outcome:"completed", sessionId:"existing", messageId:"input"};
  let interactions: AgentInteractionEvent[] = [];
  let onSend: ((to: Address, content: SendContent, key: string, signal?: AbortSignal) => Promise<void> | void) | undefined;
  const ctx = {
    name: "windline-photon", dataDir: dir, log(line: string) { logs.push(line); },
    tokens: { mint: ({ userId }: {userId: string}) => ({token:userId}),
      signDelegation: ({ token }: {token:string}) => ({delegation:token, plugin:"agent", expiresAt:Infinity}) },
    scopes: { providers: () => ["agent"] },
    permissions: { resolvePrincipal: (principal: string) => principals.get(principal) ?? null },
    scope: () => ({
      as(sender: string) { senders.push(sender); return this; },
      async call(method: string, ...args: unknown[]) {
      switch (method) {
        case "getSession": return {id:"existing", status:"active", ownerUserId:"owner"};
        case "sendMessage":
          if (failInput) throw new Error("unavailable");
          messages.push(args[0] as SendMessageInput);
          return {runId:"run"};
        case "getRun": return runState;
        case "getSessionState": return {
          session: {id:"existing", status:"active", ownerUserId:"owner"},
          compacting: false,
          queuedInputs: [],
          ...(interactions.length ? { interactions } : {}),
        };
        case "getSessionMessages": return [
          {id:"input", role:"user", seq:1},
          {id:"draft", role:"assistant", runId:args[0] === "existing" ? "run" : "", parts:[{type:"text",text:"draft"}]},
          {id:"attachment",role:"assistant",runId:"run",parts:[{type:"file",blobId:"blob"}]},
          {id:"final", role:"assistant",runId:"run",parts:[{type:"reasoning",text:"private"},{type:"text",text:"final"}]},
          {id:"other",role:"assistant",runId:"other",parts:[{type:"text",text:"secret"}]},
        ];
        case "getMessageFile": return {name:"hello",mimeType:"text/plain",data:"aGk="};
        case "respondToInteraction": answers.push(args); return {accepted:true};
        default: throw new Error("Unexpected " + method);
      }
    }}),
  } as unknown as PluginContext;
  class Fake extends Transport {
    async send(to: Address, content: SendContent, key: string, signal?: AbortSignal) {
      outputs.push({to,content,key,signal});
      if (onSend) return onSend(to, content, key, signal);
      if (failOutput) throw new Error("timeout");
    }
    async upload() { return "uploaded"; }
  }
  function open() {
    const controller = new AbortController();
    return new Bridge(ctx, [rule], new Fake(projectId, "test", controller.signal), controller);
  }
  return {
    open, principals, senders, messages, answers, outputs, logs,
    failSend: (b:boolean) => failOutput=b,
    failReceive: (b:boolean) => failInput=b,
    setRun: (r: Record<string, unknown>) => runState = r,
    setInteractions: (list: AgentInteractionEvent[]) => interactions = list,
    setSend: (fn?: (to: Address, content: SendContent, key: string, signal?: AbortSignal) => Promise<void> | void) => onSend = fn,
  };
}

test("resumes pending replies after restart and suppresses duplicate events even with new sequence numbers", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path);
  const bridge = f.open();
  try {
    await bridge.process({kind:"started", startSeq: 4});
    f.failReceive(true);
    await expect(bridge.process(delivery(5))).rejects.toThrow("unavailable");
    expect(bridge.store.cursor()).toBe(4);
    f.failReceive(false);
    await bridge.process(delivery(5));
    expect(f.messages[0]).toMatchObject({sessionId:"existing", delegation:"owner", untrusted:true, headers:{channel:"photon"}});
  } finally { await bridge.close(); }
  const next = f.open();
  try {
    await next.flush();
    await next.process(delivery(6, "retry", {id:"m5"}));
    await next.flush();
    expect(f.messages).toHaveLength(1);
    expect(f.outputs.map(o=>o.content)).toEqual([{type:"text",format:"plain",text:"final"},{type:"attachment",attachmentId:"uploaded"}]);
    expect(next.store.cursor()).toBe(6);
    next.store.forget("existing");
    expect(next.store.list()).toEqual([]);
  } finally { await next.close(); }
});

test("unmapped people, agent echoes, other projects, signal messages and implicit groups are ignored", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {senderId:"person",userId:"owner",projectId:"windline"});
  const b = f.open();
  try {
    for (const [i, changes] of [{sentBy:{id:"other",kind:"human"}},{sentBy:{id:"person",kind:"agent"}},
      {projectId:"other"},{content:{type:"typing"}},{space:{id:"space",kind:"group"}},{receivedBy:null}].entries())
      await b.process(delivery(i+1, "", changes));
    expect(f.messages).toHaveLength(0);
    expect(b.store.cursor()).toBe(6);
  } finally { await b.close(); }
});

test("a space-only DM route checks the current nested principal before accepting and replying", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {spaceId:"space", sessionId:"existing", trusted:true, interactions:true});
  const b = f.open();
  const from = { sentBy: {kind:"human", id:"pho_usr_phone"} };
  const principal = "plugin:windline-photon:pho_usr_phone";
  try {
    await b.process(delivery(1, "unknown", from));
    f.principals.set(principal, "root");
    await b.process(delivery(2, "root", from));
    f.principals.set(principal, "owner");
    await b.process(delivery(3, "group", {...from, space:{id:"space", kind:"group"}}));
    await b.process(delivery(4, "hello", from));
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0]).toMatchObject({principalUserId:"owner", untrusted:false});
    expect(f.messages[0].delegation).toBeUndefined();
    expect(f.senders).toEqual(["pho_usr_phone", "pho_usr_phone"]);
    f.principals.set(principal, "other");
    await b.flush();
    expect(f.outputs).toHaveLength(0);
    await b.process(delivery(5, "shared writer", from));
    expect(f.messages[1]).toMatchObject({principalUserId:"other", untrusted:true});
    f.principals.delete(principal);
    await b.flush();
    expect(f.outputs).toHaveLength(0);
  } finally { await b.close(); }
});

test("a UI-only approval sends one status update without arguments or approval commands", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {...route, userId:"writer", toolUpdates:true});
  const b = f.open();
  try {
    await b.process(delivery(1));
    const common = {runId:"run",sessionId:"existing",ownerUserId:"owner"};
    b.tool({...common,toolName:"subagent",callId:"call"} as AgentToolRunEvent);
    const event = {...common,kind:"approval",prompt:"sensitive arguments",interactionId:"private-id",
      expiresAt:new Date(Date.now()+5000).toISOString()} as AgentInteractionEvent;
    b.interaction(event);
    b.interaction(event);
    await b.process(delivery(2,"/approve private-id"));
    expect(f.answers).toHaveLength(0);
    expect(f.outputs.map(o => o.content)).toEqual([
      {type:"text",format:"plain",text:"Using subagent"},
      {type:"text",format:"plain",text:"Waiting for approval in Windline."},
    ]);
  } finally { await b.close(); }
});

test("progress, reactions and explicit approval commands stay bound to the originating owner turn", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {...route, trusted:true, interactions:true, toolUpdates:true});
  const b = f.open();
  try {
    await b.process(delivery(1));
    const common = {runId:"run",sessionId:"existing",ownerUserId:"owner"};
    b.tool({...common,toolName:"lookup",callId:"call"} as AgentToolRunEvent);
    b.interaction({...common,kind:"approval",prompt:"Approve?",interactionId:"token",operationRef:{kind:"tool_call",id:"call"},
      expiresAt:new Date(Date.now()+5000).toISOString()} as AgentInteractionEvent);
    await b.process(delivery(2,"/approve token",{sentBy:{id:"other",kind:"human"}}));
    await b.process(delivery(3,"/approve wrong"));
    expect(f.answers).toHaveLength(0);
    await b.process(delivery(4,"/approve token"));
    await b.process(delivery(5,"/deny token"));
    expect(f.answers).toEqual([["token",{sessionId:"existing",runId:"run",operationRef:{kind:"tool_call",id:"call"},
      approved:true,delegation:"owner"}]]);
    expect(f.messages).toHaveLength(1);
    await b.react("run","existing","owner","call","test",new AbortController().signal);
    expect(f.outputs.map(o=>o.content.type)).toEqual(["text","text","reaction"]);
    expect(f.outputs.every(o=>o.to.message==="m1")).toBe(true);
    await expect(b.react("other","existing","owner","call","test",new AbortController().signal)).rejects.toThrow();
  } finally { await b.close(); }
});

test.each(["inbound","reply","subscribe"] as const)("delivery policy %s applies to other turns", async mode => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {...route, mode});
  const b = f.open();
  try {
    await b.process(delivery(1));
    await b.flush();
    expect(f.outputs.length).toBe(mode === "inbound" ? 0 : 2);
    b.ended({kind:"turn",sessionId:"existing",runId:"other",caller:"plugin:ui",ownerUserId:"owner"} as AgentRunEndedEvent);
  } finally { await b.close(); }
  expect(f.outputs.length).toBe(mode === "inbound" ? 0 : mode === "subscribe" ? 3 : 2);
});

test("a CLI turn queues a subscribed reply for the runtime without starting a sender", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, { ...route, mode: "subscribe" });
  const cli = f.open();
  try {
    await cli.process(delivery(1));
    await cli.flush();
    f.outputs.length = 0;
    cli.ended({
      kind: "turn", sessionId: "existing", runId: "other", caller: "plugin:windline-agent", ownerUserId: "owner",
    } as AgentRunEndedEvent, false);
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(0);
    expect(cli.store.pending("other")).toHaveLength(1);
  } finally { await cli.close(); }
  const runtime = f.open();
  try {
    await runtime.flush();
    await runtime.flush();
    expect(f.outputs).toHaveLength(1);
    expect(f.outputs[0]?.content).toMatchObject({ type: "text", text: "secret" });
  } finally { await runtime.close(); }
});

test("refuses ambiguous or privileged routes and keeps Unicode intact across chunks", () => {
  expect(() => routes({routes:[route,route]})).toThrow("Duplicate");
  expect(() => routes({routes:[{...route,userId:"root"}]})).toThrow("non-root");
  expect(() => routes({routes:[{...route,projectId:"p"}]})).toThrow("one Windline");
  expect(() => routes({routes:[{...route,spaceId:undefined}]})).toThrow("exact");
  expect(() => routes({routes:[{sessionId:"existing"}]})).toThrow("spaceId or senderId");
  expect(() => routes({routes:[{...route,senderId:undefined}]})).toThrow("requires a senderId");
  expect(() => routes({routes:[route,{spaceId:"space",sessionId:"existing"}]})).toThrow("mix");
  const text = "a".repeat(1399) + "\u{1D11E}abc";
  expect(textChunks(text,"sms")[0]).toBe(text.slice(0,-3));
});

test("a timed-out send retries with the same Photon idempotency key", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path);
  const b = f.open();
  try {
    await b.process(delivery(1));
    f.failSend(true);
    await b.flush();
    const pending = b.store.pending("run");
    expect(pending[0]?.attempts).toBe(1);
    f.failSend(false);
    await Bun.sleep(2050);
    await b.flush();
    expect(f.outputs[0]).toEqual(f.outputs[1]);
    expect(b.store.pending("run")).toEqual([]);
  } finally { await b.close(); }
});

test("SDK transfers multipart files and chooses the right parent for a send", async () => {
  const auth: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const uploads: string[] = [];
  const server = Bun.serve({
    hostname:"127.0.0.1", port:0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      auth.push(req.headers.get("authorization") ?? "");
      if (path.endsWith("/content")) return new Response("abc", {headers:{"Content-Type":"text/plain"}});
      if (path.endsWith("/messages")) {
        bodies.push(await req.json() as Record<string, unknown>);
        return Response.json({status:"dispatched"}, {status:202});
      }
      if (req.method === "POST") uploads.push(await req.text());
      return Response.json({id:"a", sizeBytes:3, contentType:"text/plain", filename:"a.txt", projectId,
        createdAt:"now", updatedAt:"now"});
    },
  });
  try {
    const client = new Transport(projectId,"test",new AbortController().signal,server.url.origin);
    const parts = await client.parts({type:"group",parts:[
      {type:"text",text:"hello"}, {type:"attachment",attachmentId:"a"}, {type:"reaction"},
    ]});
    expect(parts).toEqual([{type:"text",text:"hello"},{type:"file",name:"a.txt",data:"YWJj",mimeType:"text/plain"}]);
    const file = parts[1];
    if (file.type !== "file") throw new Error("Expected file.");
    expect(await client.upload(file, "upload")).toBe("a");
    expect(uploads[0]).toContain("a.txt");
    expect(uploads[0]).toContain("abc");
    for (const platform of ["email","sms","whatsapp"]) {
      await client.send({platform,message:"parent",direct:true,sender:"human",receiver:"agent",space:"room"},
        {type:"text",format:"plain",text:"hello"}, platform);
    }
    expect(bodies.map(x=>x.parentMessageId)).toEqual(["parent",undefined,undefined]);
    expect(auth.every(x=>x==="Bearer test")).toBe(true);
  } finally { await server.stop(true); }
});

test("failed UI-only approval and question waiting notices recover on getSessionState refresh without leaking details", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {...route, userId:"writer", toolUpdates:true});
  let now = 1_700_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const b = f.open();
  try {
    f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
    await b.process(delivery(1));
    const common = {runId:"run", sessionId:"existing", ownerUserId:"owner"};
    b.tool({...common, toolName:"Subagent", callId:"call"} as AgentToolRunEvent);
    const approval = {
      ...common, kind:"approval", prompt:"secret tool args", interactionId:"int-wait-1",
      expiresAt: new Date(now + 60_000).toISOString(),
    } as AgentInteractionEvent;
    const question = {
      ...common, kind:"question", prompt:"secret question", interactionId:"int-q-1",
      expiresAt: new Date(now + 60_000).toISOString(),
    } as AgentInteractionEvent;
    f.setInteractions([approval, question]);
    f.failSend(true);
    b.interaction(approval);
    b.interaction(question);
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(3);
    expect(f.outputs[0].content).toEqual({type:"text", format:"plain", text:"Using Subagent"});
    expect(f.outputs[1].content).toEqual({type:"text", format:"plain", text:"Waiting for approval in Windline."});
    expect(f.outputs[2].content).toEqual({type:"text", format:"plain", text:"Waiting for an answer in Windline."});

    // Does not retry before backoff elapses.
    f.failSend(false);
    now += 1_000;
    await b.flush();
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(3);

    // Retries after backoff with the same idempotency keys, then deduplicates.
    now += 2_000;
    await b.flush();
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(5);
    expect(f.outputs[3].content).toEqual({type:"text", format:"plain", text:"Waiting for approval in Windline."});
    expect(f.outputs[3].key).toBe(f.outputs[1].key);
    expect(f.outputs[4].content).toEqual({type:"text", format:"plain", text:"Waiting for an answer in Windline."});
    expect(f.outputs[4].key).toBe(f.outputs[2].key);

    now += 5_000;
    await b.flush();
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(5);

    // Still rejects Photon approval/answer commands (no trust expansion) and leaks no private data.
    await b.process(delivery(2, "/approve int-wait-1"));
    await b.process(delivery(3, "/answer int-q-1 yes"));
    expect(f.answers).toHaveLength(0);
    const leaked = JSON.stringify({ outputs: f.outputs, logs: f.logs });
    for (const secret of ["secret tool args", "secret question", "int-wait-1", "int-q-1"]) {
      expect(leaked).not.toContain(secret);
    }
  } finally {
    clock.mockRestore();
    await b.close();
  }
});

test("failed interactive approval prompt retries with same idempotency key and accepts command", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {...route, trusted:true, interactions:true});
  let now = 1_700_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const b = f.open();
  try {
    f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
    await b.process(delivery(1));
    const event = {
      runId:"run", sessionId:"existing", ownerUserId:"owner",
      kind:"approval", prompt:"Approve command?", interactionId:"int-prompt-1",
      operationRef:{kind:"tool_call", id:"call"},
      expiresAt: new Date(now + 60_000).toISOString(),
    } as AgentInteractionEvent;
    f.setInteractions([event]);
    f.failSend(true);
    b.interaction(event);
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(1);

    f.failSend(false);
    now += 2_000;
    await b.flush();
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(2);
    expect(f.outputs[1].content).toEqual(f.outputs[0].content);
    expect(f.outputs[1].key).toBe(f.outputs[0].key);

    // Subsequent poll does not duplicate.
    now += 2_000;
    await b.flush();
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(2);

    await b.process(delivery(2, "/approve int-prompt-1"));
    expect(f.answers).toHaveLength(1);
    expect(f.answers[0]?.[0]).toBe("int-prompt-1");
  } finally {
    clock.mockRestore();
    await b.close();
  }
});

test("in-flight interaction notice suppresses concurrent duplicates and retries once if it fails", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {...route, trusted:true, interactions:true});
  let now = 1_700_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const b = f.open();
  try {
    f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
    await b.process(delivery(1));
    const event = {
      runId:"run", sessionId:"existing", ownerUserId:"owner",
      kind:"approval", prompt:"Slow send?", interactionId:"int-inflight-1",
      expiresAt: new Date(now + 60_000).toISOString(),
    } as AgentInteractionEvent;
    f.setInteractions([event]);

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    f.setSend(() => {
      if (f.outputs.length === 1) return new Promise<void>((_, reject) => { rejectFirst = reject; });
      return new Promise<void>(resolve => { resolveSecond = resolve; });
    });

    b.interaction(event);
    b.interaction(event);
    await b.flush();
    now += 5_000;
    await b.flush();
    expect(f.outputs).toHaveLength(1);

    // First in-flight attempt fails -> respects backoff before retrying.
    rejectFirst(new Error("timeout"));
    await Bun.sleep(0);
    now += 1_999;
    await b.flush();
    expect(f.outputs).toHaveLength(1);

    // After backoff, starts second attempt; duplicate refresh while in flight is suppressed.
    now += 1;
    await b.flush();
    b.interaction(event);
    expect(f.outputs).toHaveLength(2);
    expect(f.outputs[1].key).toBe(f.outputs[0].key);

    resolveSecond();
    await Bun.sleep(0);
    now += 10_000;
    await b.flush();
    expect(f.outputs).toHaveLength(2);
  } finally {
    clock.mockRestore();
    await b.close();
  }
});

test("interaction notice retries follow exponential backoff and stop at the attempt limit", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "photon-"));
  const f = fixture(temp.path, {...route, userId:"writer"});
  let now = 1_700_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const b = f.open();
  try {
    f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
    await b.process(delivery(1));
    const event = {
      runId:"run", sessionId:"existing", ownerUserId:"owner",
      kind:"approval", prompt:"sensitive prompt", interactionId:"int-bound-1",
      expiresAt: new Date(now + 600_000).toISOString(),
    } as AgentInteractionEvent;
    f.setInteractions([event]);
    f.failSend(true);

    b.interaction(event);
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(1);

    for (const [index, waitMs] of [2_000, 4_000, 8_000, 16_000, 30_000].entries()) {
      now += waitMs - 1;
      await b.flush();
      await Bun.sleep(0);
      expect(f.outputs).toHaveLength(index + 1);

      // Delivery was deferred by 2s on the previous flush; step past both defer and backoff.
      now += 2_000;
      await b.flush();
      await Bun.sleep(0);
      expect(f.outputs).toHaveLength(index + 2);
    }

    // Attempt 6 failed -> further polls do not retry past the bound.
    now += 60_000;
    await b.flush();
    now += 60_000;
    await b.flush();
    await Bun.sleep(0);
    expect(f.outputs).toHaveLength(6);
    expect(new Set(f.outputs.map(o => o.key)).size).toBe(1);
    const logged = f.logs.join("\n");
    expect(logged).not.toContain("sensitive prompt");
    expect(logged).not.toContain("int-bound-1");
    expect(logged).not.toContain("timeout");
  } finally {
    clock.mockRestore();
    await b.close();
  }
});

test("stale interaction notices are cancelled or skipped once answered, expired, ended, or detached", async () => {
  let now = 1_700_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    // 1. Answered in Windline UI (both failed retry and in-flight abort).
    {
      await using sub = await mkdtempDisposable(join(tmpdir(), "photon-ui-"));
      const f = fixture(sub.path, {...route, trusted:true, interactions:true});
      const b = f.open();
      try {
        f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
        await b.process(delivery(1));
        const failed = {
          runId:"run", sessionId:"existing", ownerUserId:"owner",
          kind:"approval", prompt:"Approve A?", interactionId:"int-ui-1",
          expiresAt: new Date(now + 60_000).toISOString(),
        } as AgentInteractionEvent;
        const inflight = {
          runId:"run", sessionId:"existing", ownerUserId:"owner",
          kind:"approval", prompt:"Approve B?", interactionId:"int-ui-2",
          expiresAt: new Date(now + 60_000).toISOString(),
        } as AgentInteractionEvent;
        f.setInteractions([failed, inflight]);
        f.failSend(true);
        b.interaction(failed);
        await Bun.sleep(0);
        let inflightSignal: AbortSignal | undefined;
        f.setSend((_, __, ___, signal) => {
          inflightSignal = signal;
          return new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
        });
        b.interaction(inflight);
        expect(f.outputs).toHaveLength(2);
        const logCountBefore = f.logs.length;

        // Both answered in UI before retry/completion.
        f.setSend(undefined);
        f.failSend(false);
        f.setInteractions([]);
        now += 2_000;
        await b.flush();
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(2);
        expect(inflightSignal?.aborted).toBe(true);
        expect(f.logs).toHaveLength(logCountBefore);
        await b.process(delivery(2, "/approve int-ui-1"));
        expect(f.answers).toHaveLength(0);
      } finally { await b.close(); }
    }

    // 2. Answered via Photon command blocks stale getSessionState retry.
    {
      await using sub = await mkdtempDisposable(join(tmpdir(), "photon-cmd-"));
      const f = fixture(sub.path, {...route, trusted:true, interactions:true});
      const b = f.open();
      try {
        f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
        await b.process(delivery(1));
        const event = {
          runId:"run", sessionId:"existing", ownerUserId:"owner",
          kind:"approval", prompt:"Approve cmd?", interactionId:"int-cmd-1",
          expiresAt: new Date(now + 60_000).toISOString(),
        } as AgentInteractionEvent;
        f.setInteractions([event]);
        f.failSend(true);
        b.interaction(event);
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);

        await b.process(delivery(2, "/approve int-cmd-1"));
        expect(f.answers).toHaveLength(1);

        // Even if getSessionState still returns the stale interaction briefly, no retry is sent.
        f.failSend(false);
        now += 2_000;
        await b.flush();
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);
      } finally { await b.close(); }
    }

    // 3. Expired interaction is not retried.
    {
      await using sub = await mkdtempDisposable(join(tmpdir(), "photon-exp-"));
      const f = fixture(sub.path, {...route, userId:"writer"});
      const b = f.open();
      try {
        f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
        await b.process(delivery(1));
        const event = {
          runId:"run", sessionId:"existing", ownerUserId:"owner",
          kind:"approval", prompt:"Approve exp?", interactionId:"int-exp-1",
          expiresAt: new Date(now + 1_500).toISOString(),
        } as AgentInteractionEvent;
        f.setInteractions([event]);
        f.failSend(true);
        b.interaction(event);
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);

        f.failSend(false);
        now += 2_000;
        await b.flush();
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);
      } finally { await b.close(); }
    }

    // 4. Ended run blocks retries and late interaction events.
    {
      await using sub = await mkdtempDisposable(join(tmpdir(), "photon-end-"));
      const f = fixture(sub.path, {...route, userId:"writer"});
      const b = f.open();
      try {
        f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
        await b.process(delivery(1));
        const event = {
          runId:"run", sessionId:"existing", ownerUserId:"owner",
          kind:"approval", prompt:"Approve end?", interactionId:"int-end-1",
          expiresAt: new Date(now + 60_000).toISOString(),
        } as AgentInteractionEvent;
        f.setInteractions([event]);
        f.failSend(true);
        b.interaction(event);
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);

        f.failSend(false);
        b.ended({kind:"turn", sessionId:"existing", runId:"run", caller:"plugin:windline-photon", ownerUserId:"owner"} as AgentRunEndedEvent);
        now += 2_000;
        b.interaction(event);
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);
      } finally { await b.close(); }
    }

    // 5. Detached or reassigned nested principal stops retries.
    {
      await using sub = await mkdtempDisposable(join(tmpdir(), "photon-princ-"));
      const f = fixture(sub.path, {spaceId:"space", sessionId:"existing", trusted:true, interactions:true});
      const b = f.open();
      const from = { sentBy: {kind:"human", id:"pho_usr_phone"} };
      const principal = "plugin:windline-photon:pho_usr_phone";
      try {
        f.principals.set(principal, "owner");
        f.setRun({kind:"turn", status:"running", sessionId:"existing", messageId:"input"});
        await b.process(delivery(1, "hello", from));
        const event = {
          runId:"run", sessionId:"existing", ownerUserId:"owner",
          kind:"approval", prompt:"Approve principal?", interactionId:"int-princ-1",
          expiresAt: new Date(now + 60_000).toISOString(),
        } as AgentInteractionEvent;
        f.setInteractions([event]);
        f.failSend(true);
        b.interaction(event);
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);

        f.failSend(false);
        f.principals.set(principal, "other");
        now += 2_000;
        await b.flush();
        b.interaction(event);
        await Bun.sleep(0);
        expect(f.outputs).toHaveLength(1);
      } finally { await b.close(); }
    }
  } finally {
    clock.mockRestore();
  }
});
