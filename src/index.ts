import { TOOLS_EDITABLE_FIELDS, type AgentInteractionEvent, type AgentRunEndedEvent, type AgentSessionDeleteEvent,
  type AgentToolRunEvent, type ContextPullRequest, type MessageDecoratorInput, type PluginContext, type PluginDefinition,
  type ToolResult, type ToolRunRecord, type ToolSpec, type ToolsScopeProvider } from "@windline/sdk";
import { Bridge } from "./bridge";
import { runPhotonCli } from "./cli";
import { credentials, photonProjectId, routes } from "./config";
import { Transport } from "./photon";
import { Store } from "./store";

const imessageGuide = `For replies to Photon iMessage messages (platform: imessage), write the final answer as an iMessage XML fragment, not Markdown. Do not wrap it in a root element or code fence. Keep it within 3,500 characters.
Use ordinary text with optional <b>bold</b>, <i>italic</i>, <u>underline</u>, <s>strikethrough</s> or <effect name="big">animated text</effect>. Effects: big, bloom, explode, jitter, nod, ripple, shake, small. Never nest effects.
Mention only a known participant other than the sending line with <mention user="USER_ID">Name</mention> or <mention handle="PHONE_OR_EMAIL">Name</mention>. Never invent identifiers.
Use actual newlines, not <br>. Escape literal & as &amp; and < as &lt;. Close all tags innermost first. Do not use other tags. For other channels use their normal formatting.`;

const decorator: MessageDecoratorInput = {
  id: "windline-photon.sender", priority: 10, channels: ["photon"],
  decorate({ caller, meta, role }) {
    if (role !== "user" || !meta || (caller !== "plugin:windline-photon" &&
        caller !== "plugin:windline-photon:" + meta.senderId)) return null;
    return "[Photon message] " + JSON.stringify({
      platform: meta.platform, sender: meta.sender, senderId: meta.senderId, receivedAt: meta.receivedAt,
    });
  },
};

const spec: ToolSpec = {
  name: "photon_react", provider: "windline-photon", permission: "photon.react", deferred: true,
  description: "React with an emoji to the incoming Photon message for this trusted direct chat, if supported by the platform.",
  idempotency: "idempotent",
  inputSchema: { type: "object", additionalProperties: false, required: ["emoji"],
    properties: { emoji: { type: "string", minLength: 1, maxLength: 32 } } },
};

function error(errorCode: NonNullable<ToolResult["errorCode"]>, text: string): ToolResult {
  return { isError: true, errorCode, content: [{ type: "text", text }] };
}

export function plugin(transport = (project: string, token: string, signal: AbortSignal) => new Transport(project, token, signal)) {
  let bridge: Bridge | undefined;
  let ctx: PluginContext;
  let listening = false;
  let isCli = false;
  let cliBridge: Promise<Bridge | undefined> | undefined;
  const runs = new Map<string, ToolRunRecord>();
  const active = new Map<string, AbortController>();
  const agent = () => "plugin:" + ctx.scopes.providers("agent@1")[0];

  async function createBridge(store?: Store) {
    const config = ctx.config.get();
    const rules = routes(config);
    if (!rules.length) throw new Error("Configure at least one Photon route.");
    const { projectId, key } = await credentials(ctx);
    const controller = new AbortController();
    return new Bridge(ctx, rules, transport(projectId, key, controller.signal), controller, config.xmlMode === true, store);
  }

  function openCliBridge() {
    return cliBridge ??= (async () => {
      const config = ctx.config.get();
      if (!config.enabled) return;
      const store = Store.openExisting(ctx.dataDir, photonProjectId(config), "write");
      if (!store) return;
      try { return bridge = await createBridge(store); }
      catch {
        store.close();
        ctx.log("Cannot use saved Photon bindings for this CLI turn. Check the Photon configuration.");
      }
    })();
  }

  async function activeBridge() {
    return bridge ?? (isCli ? await openCliBridge() : undefined);
  }

  async function registerContext(xmlMode: boolean) {
    if (!ctx.scopes.providers("context@1").length) {
      if (xmlMode) throw new Error("Photon XML Mode requires Context.");
      return;
    }
    await ctx.scope("context@1").call("addDecorator", decorator);
    if (xmlMode) await ctx.scope("context@1").call("addEntry", {
      id: "windline-photon.imessage", priority: 50, cacheHint: "static",
      async render({ sessionId }: ContextPullRequest) {
        const current = await activeBridge();
        return current?.hasIMessageBinding(sessionId) ? imessageGuide : null;
      },
    });
  }

  const tools: ToolsScopeProvider = {
    async listTools(_, f) {
      if (f?.tags?.length || (f?.prefix && !spec.name.startsWith(f.prefix)) ||
          (f?.names && !f.names.includes(spec.name))) return [];
      return await activeBridge() ? [structuredClone(spec)] : [];
    },
    async getTool(_, name) { return name === spec.name && await activeBridge() ? structuredClone(spec) : null; },
    async invokeTool({ caller }, request) {
      const { sessionId, runId, ownerUserId, name, input, callId, signal, timeoutMs } = request;
      if (name !== spec.name) return error("TOOL_NOT_FOUND", "Unknown tool.");
      if (caller !== agent() || !sessionId || !runId || !ownerUserId || request.untrusted ||
          request.ownerInitiated !== true || request.delegation !== undefined ||
          !ctx.permissions.check({ userId: ownerUserId, caller: "plugin:" + ctx.name, permission: "photon.react" }).allowed)
        return error("TOOL_PERMISSION_DENIED", "Requires an authorized owner turn in a trusted Photon chat.");
      const current = await activeBridge();
      if (!current) return error("TOOL_PERMISSION_DENIED", "Requires an authorized owner turn in a trusted Photon chat.");
      const emoji = (input as {emoji?: unknown})?.emoji;
      if (typeof emoji !== "string" || !emoji.trim() || emoji.length > 32 || !callId || active.has(callId))
        return error("TOOL_INVALID_INPUT", "Expected an emoji and a distinct call ID.");
      const controller = new AbortController();
      active.set(callId, controller);
      const signals = [controller.signal, ...(signal ? [signal] : [])];
      if (timeoutMs && timeoutMs > 0 && timeoutMs <= 2147483647) signals.push(AbortSignal.timeout(timeoutMs));
      const cancel = AbortSignal.any(signals);
      const now = new Date().toISOString();
      const record: ToolRunRecord = { callId, sessionId, runId, caller, ownerUserId, provider: ctx.name, toolName: name,
        status: "running", startedAt: now, updatedAt: now, input: { emoji } };
      runs.set(callId, record);
      let result: ToolResult;
      try {
        await current.react(runId, sessionId, ownerUserId, callId, emoji, cancel);
        result = { content: [{ type: "text", text: "Reaction submitted." }] };
      } catch {
        result = cancel.aborted ? { ...error("TOOL_ABORTED", "Reaction cancelled."), cancelled: true }
          : error("TOOL_EXECUTION_ERROR", "Unable to react in this chat.");
      } finally { active.delete(callId); }
      record.status = result.cancelled ? "cancelled" : result.isError ? "failed" : "completed";
      record.updatedAt = record.finishedAt = new Date().toISOString();
      record.result = structuredClone(result);
      for (const [id, item] of runs) {
        if (runs.size <= 64) break;
        if (item.finishedAt) runs.delete(id);
      }
      return result;
    },
    cancelToolRun({caller}, id) {
      if (caller !== agent() || !active.has(id)) return false;
      active.get(id)!.abort();
      return true;
    },
    getToolRun({caller}, id) { return caller === agent() ? structuredClone(runs.get(id) ?? null) : null; },
    listToolRuns({caller}, f) {
      if (caller !== agent()) return [];
      return structuredClone([...runs.values()].reverse().filter(r =>
        (!f?.sessionId || r.sessionId === f.sessionId) && (!f?.runId || r.runId === f.runId) &&
        (!f?.toolName || r.toolName === f.toolName) && (!f?.status || r.status === f.status)
      ).slice(0, Math.max(0, f?.limit ?? 64)));
    },
  };

  return {
    config: { validate(config) { routes(config); } },
    scopes: { "tools@1": tools },
    editableFields: TOOLS_EDITABLE_FIELDS,
    hooks: {
      "agent@1:RunEnded": { async end({ envelope }) {
        if (envelope.emitter !== agent()) return;
        const event = envelope.data as AgentRunEndedEvent;
        if (event.kind === "turn") (await activeBridge())?.ended(event, listening);
      } },
      "agent@1:ToolRun": { pre(envelope) {
        if (bridge && listening && envelope.emitter === agent()) bridge.tool(envelope.data as AgentToolRunEvent);
      } },
      "agent@1:AgentInteraction": { end({ envelope }) {
        if (bridge && listening && envelope.emitter === agent()) bridge.interaction(envelope.data as AgentInteractionEvent);
      } },
      "agent@1:SessionDelete": { end({ envelope, result, cancelled, runError }) {
        if (cancelled || runError || envelope.emitter !== agent() || !(result as {deleted?: boolean})?.deleted) return;
        const { sessionId } = envelope.data as AgentSessionDeleteEvent;
        if (bridge) bridge.store.forget(sessionId);
        else if (isCli && ctx.config.get().enabled) {
          const store = Store.openExisting(ctx.dataDir, photonProjectId(ctx.config.get()), "write");
          try { store?.forget(sessionId); }
          finally { store?.close(); }
        }
      } },
    },
    async init(context) {
      ctx = context;
      listening = false;
      // CLI commands must remain available even when runtime credentials are missing.
      // Fall back to argv[2] on older Core hosts that do not set cliInvocation.
      isCli = context.cliInvocation ?? process.argv[2] === "plugin";
      const config = ctx.config.get();
      if (!config.enabled) return;
      if (isCli) {
        // Context registration is optional here so an invalid runtime setup can still be repaired.
        await registerContext(config.xmlMode === true).catch(() => {});
        return;
      }
      await registerContext(config.xmlMode === true);
      bridge = await createBridge();
      listening = true;
      bridge.start();
    },
    async run(invocation) {
      return runPhotonCli(invocation, {
        async recent() {
          const { projectId, key } = await credentials(ctx);
          const api = transport(projectId, key, AbortSignal.timeout(20000));
          try { return await api.recent(); }
          catch { throw new Error("Cannot list Photon messages. Check the project ID and project:read access."); }
        },
        bindings() {
          const config = ctx.config.get();
          if (!bridge && (!isCli || !config.enabled)) return undefined;
          const store = bridge ? undefined : Store.openExisting(ctx.dataDir, photonProjectId(config), "read");
          try {
            return (bridge?.store.list() ?? store?.list() ?? []).map(({ session, user, address }) => ({
              sessionId: session, userId: user, spaceId: address.space, receiverId: address.receiver,
            }));
          } finally { store?.close(); }
        },
      });
    },
    async unload() {
      const current = bridge;
      bridge = undefined;
      cliBridge = undefined;
      listening = false;
      for (const controller of active.values()) controller.abort();
      await current?.close();
      runs.clear();
    },
  } satisfies PluginDefinition;
}

export default plugin();
