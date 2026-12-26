import type { ConfigRecord, PluginContext } from "@windline/sdk";

export interface Route {
  senderId?: string;
  spaceId?: string;
  /** Legacy routes only. New routes resolve the sender through Core. */
  userId?: string;
  sessionId?: string;
  projectId?: string;
  mode?: "reply" | "subscribe" | "inbound";
  trusted?: boolean;
  toolUpdates?: boolean;
  interactions?: boolean;
}

export function routes(config: ConfigRecord) {
  const rules = (config.routes ?? []) as unknown as Route[];
  const seen = new Set<string>();
  const spaces = new Map<string, Route>();
  for (const r of rules) {
    if (!!r.sessionId === !!r.projectId) throw new Error("Specify one Windline sessionId or projectId per Photon route.");
    if (!r.senderId && !r.spaceId) throw new Error("Specify a Photon spaceId or senderId.");
    if (r.userId && !r.senderId) throw new Error("A legacy userId requires a senderId.");
    if (r.userId === "root") throw new Error("Map Photon users to non-root Windline accounts.");
    if ((r.sessionId || r.mode === "subscribe" || r.trusted) && !r.spaceId)
      throw new Error("Existing sessions, subscriptions and trusted routes require an exact spaceId.");
    if (r.interactions && (!r.trusted || r.mode === "inbound"))
      throw new Error("Interactions require a trusted two-way route.");
    const key = JSON.stringify([r.senderId, r.spaceId]);
    if (seen.has(key)) throw new Error("Duplicate Photon route.");
    seen.add(key);
    if (!r.spaceId) continue;
    const other = spaces.get(r.spaceId);
    if (other && (!other.senderId || !r.senderId)) throw new Error("Do not mix a space-only route with sender rules.");
    if (other && (other.projectId !== r.projectId || other.sessionId !== r.sessionId ||
        (other.mode ?? "reply") !== (r.mode ?? "reply")))
      throw new Error("Routes for one space must agree on the session, project and mode.");
    spaces.set(r.spaceId, r);
  }
  return rules;
}

export function photonProjectId(config: ConfigRecord): string {
  return String(config.projectId ?? process.env.PHOTON_PROJECT_ID ?? "");
}

export async function credentials(ctx: PluginContext) {
  const config = ctx.config.get();
  const projectId = photonProjectId(config);
  if (!/^pho_prj_[\w-]+$/.test(projectId)) throw new Error("Set the Photon project ID.");
  let key: unknown = process.env.PHOTON_API_KEY;
  if (config.apiKeySecret) {
    const [, id, provider] = String(config.apiKeySecret).split(":");
    const providers = ctx.scopes.providers("secret@1");
    const name = provider ?? (providers.length === 1 ? providers[0] : undefined);
    if (!name || !providers.includes(name)) throw new Error("Select an installed secret provider for Photon.");
    const secret = await ctx.scopes.call("secret@1", name, "get", { id }) as { value?: unknown };
    key = secret?.value;
  }
  if (typeof key !== "string" || !key.trim()) throw new Error("Set PHOTON_API_KEY or apiKeySecret.");
  return { projectId, key: key.trim() };
}
