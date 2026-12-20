import type { PluginRunInvocation } from "@windline/sdk";

interface PhotonCliDoc {
  readonly title: string;
  readonly command: string;
  readonly sections: readonly {
    readonly title: string;
    readonly commands: readonly {
      readonly name: string;
      readonly hint: string;
      readonly args?: string;
    }[];
  }[];
}

// Structural host interface so photon/src remains compatible with registry @windline/sdk 0.5.0.
export interface PhotonCliHost {
  readonly interactive: boolean;
  readonly ui: { readonly color: boolean; readonly pc: { red(t: string): string } };
  readonly io: { out(line: string): void; err(line: string): void };
  parseHelpTopic(args: readonly string[], doc: PhotonCliDoc): string[] | undefined;
  renderHelp(doc: PhotonCliDoc, topic?: readonly string[]): string | undefined;
  browseMenu(doc: PhotonCliDoc, initialCommand?: string): Promise<string[] | undefined>;
  table(headers: readonly string[], rows: readonly (readonly string[])[]): string;
  emptyHint(message: string, command?: string): string;
  isCancelled(error: unknown): boolean;
  printUsageError(message: string, doc?: PhotonCliDoc, topic?: readonly string[]): 2;
  printError(error: unknown): 1 | 130;
}

export interface PhotonBindingRow {
  sessionId: string;
  userId: string;
  spaceId: string;
  receiverId: string;
}

export interface PhotonCliDeps {
  recent(): Promise<unknown>;
  bindings(): PhotonBindingRow[] | undefined;
}

const usage = `Usage
  windline plugin photon recent [--json]
  windline plugin photon bindings [--json]`;

export const photonCliDoc: PhotonCliDoc = {
  title: "Windline Photon",
  command: "windline plugin photon",
  sections: [
    {
      title: "Inspect",
      commands: [
        { name: "recent", hint: "List recent messages from the configured Photon project", args: "[--json]" },
        { name: "bindings", hint: "List active Photon chat-to-session bindings (enabled only)", args: "[--json]" },
      ],
    },
  ],
};

function out(cli: PhotonCliHost | undefined, line: string): void {
  if (cli) cli.io.out(line);
  else console.log(line);
}

function err(cli: PhotonCliHost | undefined, line: string): void {
  if (cli) cli.io.err(line);
  else console.error(line);
}

function extractRecentRows(data: unknown): Array<[string, string, string, string]> | undefined {
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { data?: unknown }).data)
      ? (data as { data: unknown[] }).data
      : undefined;
  if (!list) return undefined;
  return list.map((item) => {
    const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const space = rec.space && typeof rec.space === "object" ? (rec.space as Record<string, unknown>).id : rec.spaceId;
    const sender = rec.sentBy && typeof rec.sentBy === "object"
      ? ((rec.sentBy as Record<string, unknown>).handle ?? (rec.sentBy as Record<string, unknown>).id)
      : rec.senderId;
    const content = rec.content && typeof rec.content === "object" ? (rec.content as Record<string, unknown>).text : "";
    const text = typeof content === "string" ? content.slice(0, 60) : "";
    return [String(rec.id ?? ""), String(space ?? ""), String(sender ?? ""), text];
  });
}

export async function runPhotonCli(invocation: PluginRunInvocation, deps: PhotonCliDeps): Promise<number> {
  const cli = (invocation as PluginRunInvocation & { cli?: PhotonCliHost }).cli;
  let args = [...invocation.args];

  const topic = cli
    ? cli.parseHelpTopic(args, photonCliDoc)
    : args[0] === "help"
      ? args.slice(1)
      : args.length === 1 && (args[0] === "--help" || args[0] === "-h")
        ? []
        : args.length === 2 && (args[1] === "--help" || args[1] === "-h")
          ? [args[0]!]
          : undefined;

  if (topic) {
    if (!topic.length && !cli?.interactive) {
      out(cli, usage);
      return 0;
    }
    if (cli) {
      const rendered = cli.renderHelp(photonCliDoc, topic);
      if (rendered) {
        out(cli, rendered);
        return 0;
      }
      err(cli, cli.ui.pc.red("Unknown help topic. Try windline plugin photon --help."));
      return 2;
    }
    out(cli, usage);
    return 0;
  }

  try {
    if (args.length === 0) {
      if (!cli?.interactive) {
        err(cli, usage);
        return 2;
      }
      const picked = await cli.browseMenu(photonCliDoc);
      if (!picked) return 0;
      args = picked;
    }

    const [command, ...rest] = args;
    const json = rest.length === 1 && rest[0] === "--json";
    if ((command !== "recent" && command !== "bindings") || (rest.length !== 0 && !json)) {
      if (cli?.interactive) {
        return cli.printUsageError(
          `Unknown or malformed Photon command "${args.join(" ")}".`,
          photonCliDoc,
          command === "recent" || command === "bindings" ? [command] : [],
        );
      }
      err(cli, usage);
      return 2;
    }

    if (command === "recent") {
      const data = await deps.recent();
      if (json || !cli?.ui.color) {
        out(cli, JSON.stringify(data, null, 2));
        return 0;
      }
      const rows = extractRecentRows(data);
      if (!rows) {
        out(cli, JSON.stringify(data, null, 2));
      } else if (!rows.length) {
        out(cli, cli.emptyHint("No recent Photon messages."));
      } else {
        out(cli, cli.table(["ID", "Space", "Sender", "Text"], rows));
      }
      return 0;
    }

    const rows = deps.bindings();
    if (!rows) {
      throw new Error("Photon is disabled. Set enabled = true in [windline-photon] to inspect bindings.");
    }
    if (json || !cli?.ui.color) {
      out(cli, JSON.stringify(rows, null, 2));
      return 0;
    }
    if (!rows.length) {
      out(cli, cli.emptyHint("No active Photon bindings."));
      return 0;
    }
    out(cli, cli.table(
      ["Session", "User", "Space", "Receiver"],
      rows.map((row) => [row.sessionId, row.userId, row.spaceId, row.receiverId]),
    ));
    return 0;
  } catch (error) {
    if (cli?.isCancelled(error)) return cli.printError(error);
    if (cli) return cli.printError(error);
    throw error;
  }
}
