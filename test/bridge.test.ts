import { expect, test } from "bun:test";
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
  const outputs: { to: Address; content: SendContent; key: string }[] = [];
  const principals = new Map<string, string>();
  const senders: string[] = [];
  let failInput = false;
  let failOutput = false;
  const ctx = {
    name: "windline-photon", dataDir: dir, log() {},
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
        case "getRun": return {kind:"turn", outcome:"completed", sessionId:"existing", messageId:"input"};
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
    async send(to: Address, content: SendContent, key: string) {
      outputs.push({to,content,key});
      if (failOutput) throw new Error("timeout");
    }
    async upload() { return "uploaded"; }
  }
  function open() {
    const controller = new AbortController();
    return new Bridge(ctx, [rule], new Fake(projectId, "test", controller.signal), controller);
  }
  return { open, principals, senders, messages, answers, outputs, failSend: (b:boolean) => failOutput=b, failReceive: (b:boolean) => failInput=b };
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
