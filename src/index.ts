import { TOOLS_EDITABLE_FIELDS, type AgentInteractionEvent, type AgentRunEndedEvent, type AgentSessionDeleteEvent,
  type AgentToolRunEvent, type MessageDecoratorInput, type PluginContext, type PluginDefinition,
  type ToolResult, type ToolRunRecord, type ToolSpec, type ToolsScopeProvider } from "@windline/sdk";
import { Bridge } from "./bridge";
import { credentials, routes } from "./config";
import { Transport } from "./photon";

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
  const runs = new Map<string, ToolRunRecord>();
  const active = new Map<string, AbortController>();
  const agent = () => "plugin:" + ctx.scopes.providers("agent@1")[0];
  const tools: ToolsScopeProvider = {
    listTools(_, f) {
      if (!bridge || f?.tags?.length || (f?.prefix && !spec.name.startsWith(f.prefix)) ||
          (f?.names && !f.names.includes(spec.name))) return [];
      return [structuredClone(spec)];
    },
    getTool(_, name) { return bridge && name === spec.name ? structuredClone(spec) : null; },
    async invokeTool({ caller }, request) {
      const { sessionId, runId, ownerUserId, name, input, callId, signal, timeoutMs } = request;
      if (name !== spec.name) return error("TOOL_NOT_FOUND", "Unknown tool.");
      if (!bridge || caller !== agent() || !sessionId || !runId || !ownerUserId || request.untrusted ||
          request.ownerInitiated !== true || request.delegation !== undefined ||
          !ctx.permissions.check({ userId: ownerUserId, caller: "plugin:" + ctx.name, permission: "photon.react" }).allowed)
        return error("TOOL_PERMISSION_DENIED", "Requires an authorized owner turn in a trusted Photon chat.");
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
        await bridge.react(runId, sessionId, ownerUserId, callId, emoji, cancel);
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
      "agent@1:RunEnded": { end({ envelope }) {
        if (bridge && envelope.emitter === agent()) bridge.ended(envelope.data as AgentRunEndedEvent);
      } },
      "agent@1:ToolRun": { pre(envelope) {
        if (bridge && envelope.emitter === agent()) bridge.tool(envelope.data as AgentToolRunEvent);
      } },
      "agent@1:AgentInteraction": { end({ envelope }) {
        if (bridge && envelope.emitter === agent()) bridge.interaction(envelope.data as AgentInteractionEvent);
      } },
      "agent@1:SessionDelete": { end({ envelope, result, cancelled, runError }) {
        if (bridge && !cancelled && !runError && envelope.emitter === agent() && (result as {deleted?: boolean})?.deleted)
          bridge.store.forget((envelope.data as AgentSessionDeleteEvent).sessionId);
      } },
    },
    async init(context) {
      ctx = context;
      const config = ctx.config.get();
      if (!config.enabled) return;
      const rules = routes(config);
      if (!rules.length) throw new Error("Configure at least one Photon route.");
      const { projectId, key } = await credentials(ctx);
      if (ctx.scopes.providers("context@1").length)
        await ctx.scope("context@1").call("addDecorator", decorator);
      const controller = new AbortController();
      bridge = new Bridge(ctx, rules, transport(projectId, key, controller.signal), controller);
      // The Core CLI starts every plugin even for one-shot commands in another plugin.
      if (process.argv[2] !== "plugin") bridge.start();
    },
    async run({ args }) {
      if (args.length === 1 && args[0] === "recent") {
        const { projectId, key } = await credentials(ctx);
        const api = transport(projectId, key, AbortSignal.timeout(20000));
        try { console.log(JSON.stringify(await api.recent(), null, 2)); }
        catch { throw new Error("Cannot list Photon messages. Check the project ID and project:read access."); }
        return;
      }
      if (args.length === 1 && args[0] === "bindings" && bridge) {
        console.log(JSON.stringify(bridge.store.list().map(({ session, user, address }) => ({
          sessionId: session, userId: user, spaceId: address.space, receiverId: address.receiver,
        })), null, 2));
        return;
      }
      throw new Error("Usage: windline plugin photon recent | bindings (enabled only)");
    },
    async unload() {
      const current = bridge;
      bridge = undefined;
      for (const controller of active.values()) controller.abort();
      await current?.close();
      runs.clear();
    },
  } satisfies PluginDefinition;
}

export default plugin();
