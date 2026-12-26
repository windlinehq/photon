import { setTimeout as delay } from "node:timers/promises";
import { ApiError, EventDecodeError, EventStreamError } from "@photon-ai/api";
import type {
  AgentScope, AgentSessionAuth, AgentInteractionEvent, AgentRunEndedEvent, AgentToolRunEvent, MessagePart,
  PluginContext, Session, SignedDelegation,
} from "@windline/sdk";
import type { EventStreamItem } from "@photon-ai/api/2026-07-01";
import type { Route } from "./config";
import { incoming, key, textChunks, type Address, type Incoming, type Transport } from "./photon";
import { Store, type Binding, type Delivery } from "./store";

type FilePart = Extract<MessagePart, { type: "file" }>;
type Prompt = { interaction: AgentInteractionEvent; binding: Binding };
type InteractionNotice = {
  runId: string;
  status: "sending" | "sent" | "failed" | "done";
  attempts: number;
  nextAt: number;
  seq: number;
  controller?: AbortController;
};

const MAX_INTERACTION_ATTEMPTS = 6;
const INTERACTION_BASE_DELAY_MS = 2000;
const INTERACTION_MAX_DELAY_MS = 30000;

function target(rule: Route) {
  return rule.sessionId ? "session:" + rule.sessionId : "project:" + rule.projectId;
}

// Never include an upstream error body, message content or credentials in the runtime log.
function problem(error: unknown) {
  if (error instanceof ApiError) return "HTTP " + error.status;
  if (error instanceof EventStreamError || error instanceof EventDecodeError) return error.kind;
  return "check the route, credentials and user grants";
}

export class Bridge {
  readonly store: Store;
  private proofs = new Map<string, SignedDelegation>();
  private notified = new Map<string, InteractionNotice>();
  private prompts = new Map<string, Prompt>();
  private endedRuns = new Set<string>();
  private interactionSeq = 0;
  private listener?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private worker?: Promise<void>;
  private notices = new Set<Promise<void>>();

  constructor(private ctx: PluginContext, private rules: Route[], private api: Transport,
    private controller: AbortController, private xmlMode = false, store?: Store) {
    this.store = store ?? new Store(ctx.dataDir, api.projectId);
  }

  private sender(a: Address, rule: Route) {
    if (rule.userId) return rule.userId;
    if (!/^pho_usr_[A-Za-z0-9_-]+$/.test(a.sender)) return;
    const user = this.ctx.permissions.resolvePrincipal(`plugin:${this.ctx.name}:${a.sender}`);
    return user && user !== "root" ? user : undefined;
  }

  private agent(a: Address, user: string) {
    const rule = this.route(a);
    if (!rule || this.sender(a, rule) !== user) throw new Error("Photon identity changed.");
    const scope = this.ctx.scope("agent@1");
    const handle = rule.userId ? scope : scope.as(a.sender);
    const auth: AgentSessionAuth = rule.userId ? this.legacyAuth(user) : { principalUserId: user };
    function call<K extends keyof AgentScope>(method: K, ...args: Parameters<NonNullable<AgentScope[K]>>) {
      return handle.call(method, ...args) as ReturnType<NonNullable<AgentScope[K]>>;
    }
    return { call, auth };
  }

  private legacyAuth(userId: string) {
    const plugin = this.ctx.scopes.providers("agent@1")[0];
    let proof = this.proofs.get(userId);
    if (!proof || proof.expiresAt < Date.now() + 10000 || proof.plugin !== plugin) {
      const { token } = this.ctx.tokens.mint({ userId, ttlMs: 120000, label: "Photon" });
      proof = this.ctx.tokens.signDelegation({ token, plugin, ttlMs: 120000 });
      this.proofs.set(userId, proof);
    }
    return { delegation: proof.delegation };
  }

  private route(a: Address) {
    const exact = this.rules.find(r => r.spaceId === a.space && (r.senderId === a.sender || (!r.senderId && a.direct)));
    if (exact) return exact;
    if (a.direct && !this.rules.some(r => r.spaceId === a.space))
      return this.rules.find(r => r.senderId === a.sender && !r.spaceId);
  }

  private outbound(b: Binding) {
    const rule = this.route(b.address);
    if (!rule || rule.mode === "inbound" || this.sender(b.address, rule) !== b.user || target(rule) !== b.target) return;
    if (this.store.get(b.address)?.session !== b.session) return;
    return rule;
  }

  hasIMessageBinding(session: string) {
    return this.store.list(session).some(b => b.address.platform === "imessage" && this.outbound(b));
  }

  private async session(a: Address, rule: Route, user: string): Promise<Session | undefined> {
    const previous = this.store.get(a);
    const { call, auth } = this.agent(a, user);
    const id = rule.sessionId ?? (previous?.target === target(rule) ? previous.session : undefined);
    if (id) {
      const session = await call("getSession", id, auth);
      if (session && session.status === "active" && (!rule.projectId || rule.projectId === session.projectId)) return session;
      if (session || rule.sessionId) {
        this.ctx.log("Skipped a Photon message for a missing, moved or archived session.");
        return;
      }
    }
    return call("createSession", {
      projectId: rule.projectId!, title: "Photon · " + a.platform, approvalMode: "manual", ...auth,
    });
  }

  private async command(text: string, a: Address, rule: Route, user: string) {
    const match = /^\/(approve|deny|answer|choose)\b(?:\s+(\S+))?(?:\s+([\s\S]+))?$/i.exec(text.trim());
    if (!match) return false;
    const [, action, code, answer] = match;
    const prompt = this.prompts.get(code);
    if (!prompt || !rule.interactions || !rule.trusted || !a.direct || a.platform === "email") return true;
    const { binding: b, interaction: i } = prompt;
    if (a.space !== b.address.space || a.receiver !== b.address.receiver || a.sender !== b.address.sender ||
        b.user !== user || !this.outbound(b) || Date.parse(i.expiresAt) <= Date.now()) return true;
    const op = action.toLowerCase();
    const approval = op === "approve" || op === "deny";
    if (approval !== (i.kind === "approval") || (approval ? !!answer : !answer) ||
        (op === "choose" && !i.options?.some(o => o.id === answer))) return true;
    const { call, auth } = this.agent(a, user);
    await call("respondToInteraction", i.interactionId, {
      sessionId: b.session, runId: i.runId, operationRef: i.operationRef, ...auth,
      ...(approval ? { approved: op === "approve" } : op === "choose" ? { selectedOptionId: answer } : { text: answer }),
    });
    this.resolveInteraction(code, i.runId);
    return true;
  }

  private async receive(m: Incoming) {
    const rule = this.route(m);
    if (!rule) return;
    const user = this.sender(m, rule);
    if (!user) return;
    const { content, timestamp, handle, ...address } = m;
    const idempotencyKey = key(this.api.projectId, m.space, m.receiver, m.message);
    if (this.store.handled(idempotencyKey)) return;
    const parts = await this.api.parts(content);
    if (!parts.length) return;
    if (parts.length === 1 && parts[0].type === "text" && await this.command(parts[0].text, address, rule, user)) return;
    const session = await this.session(address, rule, user);
    if (!session) return;
    const owner = session.ownerUserId === user;
    if (rule.mode === "subscribe" && !owner) {
      this.ctx.log("Only the session owner can start Photon subscriptions.");
      return;
    }
    const { call, auth } = this.agent(address, user);
    const trusted = owner && m.direct && rule.trusted === true && m.platform !== "email";
    const binding = { address, session: session.id, user, target: target(rule), trusted };
    this.store.save(binding);
    const result = await call("sendMessage", {
      sessionId: session.id, ...auth, parts, delivery: "queue",
      untrusted: !trusted,
      idempotencyKey,
      headers: { channel: "photon", platform: m.platform, sender: handle, senderId: m.sender,
        spaceId: m.space, messageId: m.message, receivedAt: timestamp },
    });
    this.endedRuns.delete(result.runId);
    this.store.accept(idempotencyKey, binding, rule.mode === "inbound" ? undefined : result.runId);
  }

  async process(item: EventStreamItem) {
    if (item.kind === "started") {
      if (!this.store.cursor()) this.store.advance(item.startSeq);
      return;
    }
    if (item.seq <= this.store.cursor()) return;
    if (item.kind === "undecodable") throw item.error;
    const message = incoming(item, this.api.projectId);
    if (message) await this.receive(message);
    this.store.advance(item.seq);
  }

  private async listen() {
    const { signal } = this.controller;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        for await (const item of this.api.subscribe(this.store.cursor())) {
          if (signal.aborted) return;
          await this.process(item);
          if (item.kind === "delivery") backoff = 1000;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof EventStreamError && error.kind === "rejected") {
          if (!error.retryable) {
            this.ctx.log("Photon rejected the subscription. Check the project, API version, key and replay cursor before restarting.");
            return;
          }
          backoff = Math.max(backoff, error.retryAfterMs ?? 0);
        }
        this.ctx.log("Photon listener interrupted (" + problem(error) + "). Resuming from saved cursor.");
      }
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(60000, backoff * 2);
    }
  }

  private clearInteraction(code: string) {
    this.prompts.delete(code);
    const existing = this.notified.get(code);
    if (!existing) return;
    existing.controller?.abort();
    this.notified.delete(code);
  }

  private resolveInteraction(code: string, runId?: string) {
    this.prompts.delete(code);
    const existing = this.notified.get(code);
    if (existing) {
      existing.controller?.abort();
      existing.controller = undefined;
      existing.status = "done";
      existing.seq = ++this.interactionSeq;
    } else if (runId) {
      this.notified.set(code, { runId, status: "done", attempts: 0, nextAt: 0, seq: ++this.interactionSeq });
    }
  }

  private clearRun(runId: string) {
    for (const [code, p] of this.prompts) if (p.interaction.runId === runId) this.prompts.delete(code);
    for (const [code, n] of this.notified) {
      if (n.runId !== runId) continue;
      n.controller?.abort();
      this.notified.delete(code);
    }
  }

  private reconcileInteractions(runId: string, prompts: AgentInteractionEvent[], before: number) {
    const now = Date.now();
    const active = new Set(prompts
      .filter(p => !(Date.parse(p.expiresAt) <= now))
      .map(p => p.interactionId));
    for (const [code, n] of this.notified) {
      if (n.runId === runId && n.seq <= before && !active.has(code)) this.clearInteraction(code);
    }
    for (const [code, p] of this.prompts) {
      const n = this.notified.get(code);
      if (p.interaction.runId === runId && !active.has(code) && (!n || n.seq <= before)) this.prompts.delete(code);
    }
  }

  ended(event: AgentRunEndedEvent, wakeWorker = true) {
    if (event.kind !== "turn") return;
    this.endedRuns.add(event.runId);
    if (this.endedRuns.size > 256) this.endedRuns.delete(this.endedRuns.values().next().value!);
    this.clearRun(event.runId);
    const plugin = "plugin:" + this.ctx.name;
    if (event.caller !== plugin && !event.caller.startsWith(plugin + ":")) {
      for (const b of this.store.list(event.sessionId)) {
        if (this.outbound(b)?.mode === "subscribe" && event.ownerUserId === b.user)
          this.store.enqueue(event.runId, { ...b, address: { ...b.address, message: "" } });
      }
    }
    // CLI turns only emit this hook in the CLI process. Queue subscribed
    // replies there, but leave network delivery to the runtime.
    if (wakeWorker) this.wake();
  }

  private track(task: Promise<void>) {
    const tracked = task.finally(() => this.notices.delete(tracked));
    this.notices.add(tracked);
  }

  private notice(task: Promise<void>) {
    this.track(task.catch(() => this.ctx.log("Photon progress or interaction notification failed.")));
  }

  tool(event: AgentToolRunEvent) {
    for (const d of this.store.pending(event.runId)) {
      if (d.session === event.sessionId && this.outbound(d)?.toolUpdates) {
        this.notice(this.api.send(d.address, { type: "text", format: "plain", text: "Using " + event.toolName },
          key(d.run, event.callId, "progress")));
      }
    }
  }

  interaction(i: AgentInteractionEvent) {
    if (this.controller.signal.aborted || !i.runId || (i.kind !== "approval" && i.kind !== "question")) return;
    if (this.endedRuns.has(i.runId)) return;
    const code = i.interactionId;
    const now = Date.now();
    if (Date.parse(i.expiresAt) <= now) {
      this.clearInteraction(code);
      return;
    }
    let matched = false;
    for (const b of this.store.pending(i.runId)) {
      const rule = this.outbound(b);
      if (!rule || b.session !== i.sessionId || !b.address.message) continue;
      matched = true;
      let entry = this.notified.get(code);
      if (entry) {
        if (entry.status !== "failed" || entry.attempts >= MAX_INTERACTION_ATTEMPTS || now < entry.nextAt) continue;
      } else {
        entry = { runId: i.runId, status: "sending", attempts: 0, nextAt: 0, seq: ++this.interactionSeq };
        this.notified.set(code, entry);
      }
      const controller = new AbortController();
      entry.status = "sending";
      entry.controller = controller;
      let text: string;
      let idempotencyKey: string;
      if (!b.trusted || !rule.trusted || !rule.interactions || b.user !== i.ownerUserId ||
          !b.address.direct || b.address.platform === "email") {
        this.prompts.delete(code);
        text = i.kind === "approval" ? "Waiting for approval in Windline." : "Waiting for an answer in Windline.";
        idempotencyKey = key(code, "waiting");
      } else {
        this.prompts.set(code, { binding: b, interaction: i });
        const choices = i.options?.map(o => o.id + " " + o.label).join("\n") ?? "";
        const commands = i.kind === "approval" ? "/approve " + code + " or /deny " + code
          : "/answer " + code + " TEXT" + (choices ? "\n" + choices + "\n/choose " + code + " ID" : "");
        text = i.prompt + "\n" + commands;
        idempotencyKey = key(code, "prompt");
      }
      let send: Promise<void>;
      try {
        send = Promise.resolve(this.api.send(b.address, { type: "text", format: "plain", text }, idempotencyKey, controller.signal));
      } catch (error) {
        send = Promise.reject(error);
      }
      const current = entry;
      this.track(send.then(() => {
        if (this.notified.get(code) !== current || current.controller !== controller) return;
        current.status = "sent";
        current.controller = undefined;
      }, () => {
        if (this.notified.get(code) !== current || current.controller !== controller) return;
        current.controller = undefined;
        if (controller.signal.aborted || this.controller.signal.aborted) return;
        current.attempts += 1;
        current.status = "failed";
        const backoff = Math.min(INTERACTION_MAX_DELAY_MS, INTERACTION_BASE_DELAY_MS * 2 ** (current.attempts - 1));
        current.nextAt = Date.now() + backoff;
        this.ctx.log("Photon progress or interaction notification failed.");
      }));
    }
    if (!matched) this.clearInteraction(code);
  }

  async react(run: string, session: string, owner: string, callId: string, reaction: string, signal: AbortSignal) {
    const d = this.store.pending(run).find(b => b.session === session && b.user === owner && b.address.message);
    if (!d?.trusted || !this.outbound(d)?.trusted || !d.address.direct) throw new Error("No trusted Photon message.");
    await this.api.send(d.address, { type: "reaction", reaction, kind: "emoji" }, key(run, callId, "reaction"), signal);
  }

  // Walk backwards to the original input, keeping only the last assistant message and explicit files.
  private async response(d: Delivery, input?: string) {
    const { call, auth } = this.agent(d.address, d.user);
    let beforeSeq = Number.MAX_SAFE_INTEGER;
    let text: string | undefined;
    const files: { messageId: string; file: FilePart }[] = [];
    while (true) {
      const page = await call("getSessionMessages", d.session, { beforeSeq, limit: 100, ...auth });
      if (!page.length) break;
      beforeSeq = page[0].seq;
      for (const m of page.reverse()) {
        if (m.id === input) return { text, files: files.reverse() };
        if (m.runId !== d.run || m.role !== "assistant" || m.aborted || m.kind === "compaction") continue;
        text ??= m.parts.flatMap(p => p.type === "text" ? [p.text] : []).join("");
        for (const file of [...m.parts].reverse()) if (file.type === "file") files.push({ messageId: m.id, file });
      }
    }
    return { text: "", files: [] };
  }

  private async deliver(d: Delivery) {
    const rule = this.outbound(d);
    if (!rule || (!d.address.message && rule.mode !== "subscribe")) return;
    const { call, auth } = this.agent(d.address, d.user);
    const session = await call("getSession", d.session, auth);
    if (!session || session.status !== "active" || (rule.projectId && session.projectId !== rule.projectId)) return;
    const run = await call("getRun", d.run, auth);
    if (!run || run.sessionId !== d.session || run.kind !== "turn") return;
    if (!run.outcome) {
      if (d.address.message && run.status === "running") {
        const before = this.interactionSeq;
        const state = await call("getSessionState", d.session, auth);
        const prompts = (state.interactions ?? []).filter(
          prompt => prompt.runId === d.run && (prompt.kind === "approval" || prompt.kind === "question"),
        );
        this.reconcileInteractions(d.run, prompts, before);
        for (const prompt of prompts) this.interaction(prompt);
      }
      return "waiting";
    }
    this.clearRun(d.run);
    if (run.outcome !== "completed" && !d.address.message) return;
    const { text, files } = run.outcome === "completed" ? await this.response(d, run.messageId)
      : { text: run.outcome === "failed" ? "The Windline turn failed." : "The Windline turn was cancelled.", files: [] };
    const id = key(this.api.projectId, d.address.space, d.address.receiver, d.run);
    const chunks = textChunks(text ?? "", d.address.platform);
    const imessage = d.address.platform === "imessage" && run.outcome === "completed";
    for (const [index, chunk] of chunks.entries()) {
      if (!this.outbound(d)) return;
      let format: "plain" | "markdown" | "xml" = "plain";
      if (imessage && this.xmlMode) {
        // A chunk boundary can split a tag or entity, so send oversized replies literally.
        if (chunks.length === 1) format = "xml";
      } else if (imessage && /[*_]|~~/.test(chunk) && !/\]\(mention:/i.test(chunk)) {
        format = "markdown";
      }
      await this.api.send(d.address, { type: "text", format, text: chunk }, key(id, "text", String(index)));
    }
    for (const [index, {messageId, file}] of files.entries()) {
      const data = await call("getMessageFile", d.session, messageId, file.blobId, auth);
      if (!data) continue;
      if (!this.outbound(d)) return;
      const attachmentId = await this.api.upload(data, key(id, "upload", String(index)));
      if (!this.outbound(d)) return;
      await this.api.send(d.address, { type: "attachment", attachmentId }, key(id, "file", String(index)));
    }
  }

  async flush() {
    for (const d of this.store.pending()) {
      if (this.controller.signal.aborted) break;
      try {
        if (await this.deliver(d) === "waiting") this.store.defer(d, false);
        else {
          this.store.finish(d);
          if (!this.store.pending(d.run).length) this.clearRun(d.run);
        }
      } catch (error) {
        if (this.controller.signal.aborted) break;
        if (d.attempts >= 9) {
          this.ctx.log("Photon delivery exhausted 10 attempts for run " + d.run + ". Check session history.");
          this.store.finish(d);
          if (!this.store.pending(d.run).length) this.clearRun(d.run);
        } else {
          this.ctx.log("Photon delivery failed for run " + d.run + " (" + problem(error) + "). Retrying.");
          this.store.defer(d, true);
        }
      }
    }
  }

  private wake() {
    if (!this.worker && !this.controller.signal.aborted)
      this.worker = this.flush().catch(() => this.ctx.log("Could not process Photon deliveries."))
        .finally(() => { this.worker = undefined; });
  }

  start() {
    this.listener = this.listen();
    this.timer = setInterval(() => this.wake(), 1000);
    this.timer.unref();
  }

  async close() {
    this.controller.abort();
    clearInterval(this.timer);
    for (const n of this.notified.values()) n.controller?.abort();
    await Promise.allSettled([this.listener, this.worker, ...this.notices]);
    this.store.close();
  }
}
