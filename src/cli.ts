import type { CliDocSpec, PluginCliHost, PluginRunInvocation } from "@windline/sdk";
import type { Transport } from "./photon";
import { setup } from "./setup";

export interface PhotonBindingRow {
  sessionId: string;
  userId: string;
  spaceId: string;
  receiverId: string;
}

export interface PhotonCliDeps {
  recent: Transport["recent"];
  bindings(): PhotonBindingRow[] | undefined;
}

const usage = `Usage
  windline plugin photon setup
  windline plugin photon recent [--json]
  windline plugin photon bindings [--json]`;

export const photonCliDoc: CliDocSpec = {
  title: "Windline Photon",
  command: "windline plugin photon",
  sections: [
    {
      title: "Configure",
      commands: [
        { name: "setup", hint: "Configure credentials, add routes and enable the listener",
          tip: "Run in a terminal. Changes apply after a plugin reload or runtime start." },
      ],
    },
    {
      title: "Inspect",
      commands: [
        { name: "recent", hint: "List recent messages from the configured Photon project", args: "[--json]" },
        { name: "bindings", hint: "List active Photon chat-to-session bindings (enabled only)", args: "[--json]" },
      ],
    },
  ],
};

function out(cli: PluginCliHost | undefined, line: string): void {
  if (cli) cli.io.out(line);
  else console.log(line);
}

function err(cli: PluginCliHost | undefined, line: string): void {
  if (cli) cli.io.err(line);
  else console.error(line);
}

export async function runPhotonCli(invocation: PluginRunInvocation, deps: PhotonCliDeps): Promise<number> {
  const cli = invocation.cli;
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
    if (command === "setup") {
      if (!cli) {
        err(cli, "An interactive Windline Core CLI is required for Photon setup.");
        return 2;
      }
      if (rest.length || !cli.interactive) {
        return cli.printUsageError("Run windline plugin photon setup without arguments in an interactive terminal.",
          photonCliDoc, ["setup"]);
      }
      return await setup(invocation, cli);
    }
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
      if (!data.length) {
        out(cli, cli.emptyHint("No recent Photon messages."));
      } else {
        out(cli, cli.table(["Platform", "Kind", "Space", "Sender", "Receiver"],
          data.map(row => [row.platform, row.kind, row.spaceId, row.senderId, row.receiverId ?? "-"])));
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
