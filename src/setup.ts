import { agentPermissions, configPermissions, secretPermissions, SECRET_MAX_VALUE_BYTES,
  type CliChoice, type ConfigRecord, type ConfigValue, type PluginCliHost, type PluginContext,
  type PluginRunInvocation, type SecretMetadata, type SecretProviderInfo } from "@windline/sdk";
import { photonProjectId, routes, type Route } from "./config";

const projectPattern = /^pho_prj_[A-Za-z0-9_-]+$/;
const senderPattern = /^pho_usr_[A-Za-z0-9_-]+$/;
const spacePattern = /^pho_spc_[A-Za-z0-9_-]+$/;
const referencePattern = /^secret:[^:\s]+(?::[^:\s]+)?$/;
const windlineIdPattern = /^[A-Za-z0-9_-]+$/;

type KeyChoice =
  | { kind: "keep" | "env" }
  | { kind: "reference"; reference: string }
  | { kind: "store"; provider: string; value: string };

async function chooseKey(cli: PluginCliHost, context: PluginContext, values: ConfigRecord): Promise<KeyChoice> {
  const { prompts } = cli;
  const principal = "plugin:" + context.name;
  const write = secretPermissions.plugin(context.name, "write");
  const installed = context.scopes.providers("secret@1");
  const providers: CliChoice[] = [];
  if (context.permissions.check({ principal, permission: write }).allowed) {
    for (const provider of installed) {
      try {
        const info = await context.scopes.call("secret@1", provider, "describe") as SecretProviderInfo | undefined;
        if (info && !info.readOnly)
          providers.push({ value: provider, label: cli.terminalLine(info.label), hint: provider });
      } catch {
        // A backend without an available describe method can still be used by reference.
      }
    }
  }

  const choices: CliChoice<"keep" | "store" | "reference" | "env">[] = [];
  if (values.apiKeySecret || process.env.PHOTON_API_KEY?.trim())
    choices.push({ value: "keep", label: "Keep the current credential", hint: values.apiKeySecret ? "Saved secret reference" : "PHOTON_API_KEY" });
  if (providers.length)
    choices.push({ value: "store", label: "Enter an API key", hint: "Masked input, saved to a secret backend" });
  if (installed.length) choices.push({ value: "reference", label: "Use an existing secret reference" });
  choices.push({ value: "env", label: "Use PHOTON_API_KEY from the environment",
      hint: values.apiKeySecret ? "Replaces the saved reference" : "Set it in the runtime environment" });
  if (!providers.length) cli.io.out(`Masked storage requires a writable secret backend and ${write}.`);
  const choice = await prompts.select("How should Photon get the API key?", choices);
  if (choice === "store") {
    const provider = providers.length === 1 ? providers[0]!.value : await prompts.select("Which secret backend?", providers);
    if (provider === "windline-localsecret")
      cli.io.out("Local Secrets defaults to plaintext SQLite. Check the active backend with windline plugin localsecret status.");
    const value = (await prompts.password("Photon API key", { validate: input => {
      if (!input.trim()) return "Enter the Photon API key.";
      if (Buffer.byteLength(input.trim()) > SECRET_MAX_VALUE_BYTES) return "The API key is too long.";
    } })).trim();
    return { kind: "store", provider, value };
  }
  if (choice === "reference") {
    const reference = (await prompts.text("Existing secret reference", {
      placeholder: "secret:ID:PROVIDER",
      validate(input) {
        const ref = input.trim();
        if (!referencePattern.test(ref)) return "Enter secret:ID or secret:ID:PROVIDER.";
        const provider = ref.split(":")[2];
        if (provider && !installed.includes(provider)) return "Choose an installed provider: " + installed.join(", ") + ".";
        if (!provider && installed.length > 1) return "Specify the backend using secret:ID:PROVIDER.";
      },
    })).trim();
    return { kind: "reference", reference };
  }
  return { kind: choice };
}

function target(route: Route) {
  return route.sessionId ? `session ${route.sessionId}` : `project ${route.projectId}`;
}

function describeRoute(cli: PluginCliHost, route: Route) {
  const source = [route.senderId ?? "attached senders", route.spaceId ?? "any direct space"].join(" in ");
  const access = [route.mode ?? "reply", route.trusted ? "trusted" : "untrusted"];
  if (route.userId) access.push(`legacy user ${route.userId}`);
  if (route.interactions) access.push("interactions");
  if (route.toolUpdates) access.push("tool updates");
  return cli.terminalLine(`${source} → ${target(route)} (${access.join(", ")})`);
}

async function addRoute(cli: PluginCliHost, saved: Route[]): Promise<Route> {
  const { prompts, io } = cli;
  const senderId = (await prompts.text("Verified Photon sender ID", {
    placeholder: "pho_usr_…",
    validate: input => senderPattern.test(input.trim()) ? undefined : "Enter a pho_usr_ sender ID.",
  })).trim();
  const scope = await prompts.select("Which chats should this route accept from this sender?", [
    { value: "space", label: "One exact Photon space", hint: "Direct or group chat" },
    { value: "sender", label: "Any direct space from this sender", hint: "Applies where there is no exact space route" },
  ]);
  if (scope === "sender" && saved.some(r => r.senderId === senderId && !r.spaceId))
    throw new Error("This sender already has a sender-only route.");
  const spaceId = scope === "space" ? (await prompts.text("Photon space ID", {
    placeholder: "pho_spc_…",
    validate(input) {
      const id = input.trim();
      if (!spacePattern.test(id)) return "Enter a pho_spc_ space ID.";
      if (saved.some(r => r.spaceId === id && (r.senderId === senderId || !r.senderId)))
        return "This sender or space is already routed. Choose a different space or sender.";
    },
  })).trim() : undefined;

  const sameSpace = spaceId ? saved.find(r => r.spaceId === spaceId) : undefined;
  if (sameSpace) {
    io.out(`Routes for this space share ${cli.terminalLine(target(sameSpace))} and ${sameSpace.mode ?? "reply"} mode.`);
    io.out("A message from the new sender can become the active binding for this space.");
    return {
      senderId, spaceId, mode: sameSpace.mode ?? "reply",
      ...(sameSpace.sessionId ? { sessionId: sameSpace.sessionId } : { projectId: sameSpace.projectId! }),
    };
  }

  if (spaceId && saved.some(r => !r.spaceId))
    io.out("An exact space route takes precedence over all sender-only routes in that space.");
  const kind = spaceId ? await prompts.select("Where should messages go?", [
    { value: "project", label: "Windline project", hint: "Start a session for each new chat" },
    { value: "session", label: "Existing Windline session", hint: "Writers can influence work run as the session owner" },
  ]) : "project";
  const id = (await prompts.text(`Windline ${kind} ID`, {
    validate: input => windlineIdPattern.test(input.trim()) ? undefined : `Enter the Windline ${kind} ID.`,
  })).trim();

  const modes: CliChoice<NonNullable<Route["mode"]>>[] = [
    { value: "reply", label: "Reply to turns started in this chat" },
    { value: "inbound", label: "Inbound only", hint: "Accept messages without sending replies" },
  ];
  if (spaceId) modes.push({ value: "subscribe", label: "Subscribe to future turns",
    hint: "After the owner messages, also send results from UI and automation turns to this space" });
  const mode = await prompts.select("How should this route handle replies?", modes);
  return { senderId, ...(spaceId && { spaceId }), mode, ...(kind === "session" ? { sessionId: id } : { projectId: id }) };
}

function nextSteps(cli: PluginCliHost, name: string, planned: Route[], usesSecret: boolean, enabled: boolean) {
  const { io } = cli;
  io.out("If Photon has no service account, attach a limited Windline user.");
  io.out(`  windline principal attach plugin:${name} SERVICE_USER_ID`);
  if (planned.length) io.out("Check each sender in a known conversation and attach their non-root Windline user.");
  for (const route of planned) {
    io.out(`  windline principal attach plugin:${name}:${route.senderId} USER_ID`);
    if (route.sessionId) {
      const id = route.sessionId;
      const nodes = windlineIdPattern.test(id) ? ` (${agentPermissions.sessionRead(id)} and ${agentPermissions.sessionWrite(id)})` : "";
      io.out(`  Check session read and write grants for the service and sender${nodes}.`);
      if (route.mode === "subscribe") io.out("  The session owner must send a message to start the subscription.");
    } else {
      io.out("  Check agent.sessions.create for both the service and sender.");
    }
  }
  io.out("Check inference.run for the service and senders, and context.decorators.write for the service when using Context.");
  if (usesSecret) io.out(`Grant the service ${secretPermissions.plugin(name, "read")} for a plugin-scoped secret.`);
  else io.out("Set PHOTON_API_KEY in the runtime environment.");
  if (!enabled) io.out(planned.length ? "Run setup again when you are ready to enable the listener."
    : "Run windline plugin photon recent to find sender and space IDs, then run setup to add a route or enable the listener.");
  io.out("After checking credentials and grants, run windline plugin reload photon, or windline runtime if it is stopped.");
}

export async function setup({ context, token, userId }: PluginRunInvocation, cli: PluginCliHost): Promise<number> {
  if (userId !== "root") throw new Error("Run setup from the local Windline CLI.");
  const { config, name } = context;
  const { prompts, io } = cli;
  const current = await config.describe(token, name);
  if (!current.writable)
    throw new Error(`Grant the Photon service account ${configPermissions.write(name)} to use setup.`);

  const saved = routes(current.values);
  const existingProject = photonProjectId(current.values);
  const project = projectPattern.test(existingProject) ? existingProject : (await prompts.text("Photon project ID", {
    placeholder: "pho_prj_…",
    validate: input => projectPattern.test(input.trim()) ? undefined : "Enter a pho_prj_ project ID.",
  })).trim();
  io.out(`Photon project ${project}${current.values.projectId ? " (saved)" : ""}`);
  const key = await chooseKey(cli, context, current.values);
  const planned: Route[] = [];
  io.out("Use windline plugin photon recent for Photon IDs and the Agent project or session list for Windline IDs.");
  while (await prompts.confirm(planned.length ? "Add another route?" : "Add a Photon route?", false)) {
    const route = await addRoute(cli, [...saved, ...planned]);
    planned.push(route);
    io.out(describeRoute(cli, route));
  }

  const combined = [...saved, ...planned].map(route => ({ ...route }));
  routes({ routes: combined });
  const wasEnabled = current.values.enabled === true;
  const enabled = wasEnabled || (combined.length > 0 && await prompts.confirm("Enable the Photon listener after reload?", false));
  const patch: Record<string, ConfigValue> = {};
  if (project !== existingProject) patch.projectId = project;
  if (planned.length) patch.routes = combined;
  if (enabled && !wasEnabled) patch.enabled = true;
  if (key.kind === "reference" && key.reference !== current.values.apiKeySecret) patch.apiKeySecret = key.reference;
  if (key.kind === "env" && current.values.apiKeySecret) patch.apiKeySecret = null;
  const usesSecret = key.kind === "store" || key.kind === "reference" ||
    (key.kind === "keep" && Boolean(current.values.apiKeySecret));

  if (!Object.keys(patch).length && key.kind !== "store") {
    io.out("No setup changes to save.");
    nextSteps(cli, name, [], usesSecret, enabled);
    return 0;
  }
  io.out(`Photon project ${project} with ${combined.length} route(s). Listener ${enabled ? "enabled" : "disabled"} after reload.`);
  io.out(key.kind === "store" ? `Store a new key in ${key.provider}.`
    : key.kind === "reference" ? "Use the supplied secret reference."
    : key.kind === "env" ? "Use PHOTON_API_KEY from the runtime environment." : "Keep the current credential.");
  for (const route of !wasEnabled && enabled ? combined : planned) io.out(describeRoute(cli, route));

  if (!await prompts.confirm("Save Photon setup?", false)) return 0;
  if (key.kind === "store") {
    // A no-op patch checks permissions and the on-disk revision before writing to a second store.
    await config.patch(token, name, current.revision, {});
    let id: string;
    try {
      ({ id } = await context.scopes.call("secret@1", key.provider, "put", {
        name: "photon-api-key-" + crypto.randomUUID(),
        scope: { kind: "plugin", plugin: name },
        value: key.value,
        ifNotExists: true,
      }) as SecretMetadata);
    } catch {
      throw new Error(`Cannot store the Photon API key. Check ${key.provider} and ${secretPermissions.plugin(name, "write")}, or use a secret reference or PHOTON_API_KEY.`);
    }
    patch.apiKeySecret = `secret:${id}:${key.provider}`;
  }

  try {
    await config.patch(token, name, current.revision, patch);
  } catch (error) {
    if (key.kind === "store")
      io.err(`The secret backend saved ${cli.terminalLine(String(patch.apiKeySecret))}. Check the current configuration and reuse this reference if needed.`);
    throw error;
  }
  io.out("Saved Photon setup.");
  nextSteps(cli, name, !wasEnabled && enabled ? combined.filter(r => r.senderId && !r.userId) : planned, usesSecret, enabled);
  return 0;
}
