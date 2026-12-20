import { expect, test } from "bun:test";
import { createPluginCliHost } from "@windline/core";
import type { CliPrompts, PluginContext, PluginRunInvocation } from "@windline/sdk";
import { runPhotonCli } from "../src/cli";

test("photon CLI supports Core-style interactive menu, help, bindings and recent output", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const deps = {
    async recent() {
      return [{ platform: "imessage" as const, kind: "direct" as const, spaceId: "pho_spc_1", senderId: "alice", receiverId: "pho_usr_2" }];
    },
    bindings() {
      return [{ sessionId: "sess_1", userId: "alice", spaceId: "pho_spc_1", receiverId: "pho_usr_2" }];
    },
  };

  const plain = createPluginCliHost({ interactive: false, io });
  const invoke = (args: string[], cli = plain): PluginRunInvocation => ({
    args, userId: "root", token: "tok", context: { name: "windline-photon" } as PluginContext, cli,
  });

  // Non-TTY empty exits 2; recent and bindings print JSON
  expect(await runPhotonCli(invoke([]), deps)).toBe(2);
  expect(await runPhotonCli(invoke(["recent"]), deps)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toEqual(await deps.recent());
  const terminal = { ...plain, ui: { ...plain.ui, color: true } };
  expect(await runPhotonCli(invoke(["recent"], terminal), deps)).toBe(0);
  expect(out.at(-1)).toMatch(/imessage +direct +pho_spc_1 +alice +pho_usr_2/);
  expect(await runPhotonCli(invoke(["bindings"]), deps)).toBe(0);
  expect(JSON.parse(out.at(-1)!)[0].sessionId).toBe("sess_1");

  // Interactive menu & help
  const answers = ["bindings"];
  const prompts: CliPrompts = {
    async select(_message, options) {
      const next = answers.shift()!;
      expect(options.map((o) => String(o.value))).toContain(next);
      return next as never;
    },
    async multiselect() { return []; },
    async text() { return ""; },
    async password() { return ""; },
    async confirm() { return false; },
  };
  const interactive = createPluginCliHost({ interactive: true, io, prompts });
  expect(await runPhotonCli(invoke(["--help"], interactive), deps)).toBe(0);
  expect(out.at(-1)).toContain("Windline Photon  windline plugin photon <command> [options]");
  expect(await runPhotonCli(invoke([], interactive), deps)).toBe(0);
  expect(out.at(-1)).toContain("sess_1");
  expect(answers).toHaveLength(0);

  // Disabled bindings gives actionable error
  expect(await runPhotonCli(invoke(["bindings"], interactive), { ...deps, bindings: () => undefined })).toBe(1);
  expect(err.at(-1)).toContain("enabled = true");
});
