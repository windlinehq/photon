import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPluginCliHost, startCore } from "@windline/core";
import type { CliPrompts, ConfigRecord, PutSecretInput } from "@windline/sdk";
import { plugin } from "../src";
import manifest from "../windline.json";

const project = "pho_prj_fixture";
const key = "fixture-key-that-must-stay-private";
const name = manifest.name;
const projectConfig = `[${name}]\nprojectId = "${project}"\n`;

async function fixture(home: string, options: {
  initial?: string;
  writableSecret?: boolean;
  secretName?: string;
  afterPut?: (path: string) => Promise<void>;
} = {}) {
  const secretName = options.secretName ?? "fixture-secret";
  const paths = {
    config: join(home, "config.toml"),
    db: join(home, "data", name, "photon.sqlite"),
    agent: join(home, "plugins", "fixture-agent"),
    secret: join(home, "plugins", secretName),
    photon: join(home, "plugins", name),
  };
  for (const path of [paths.agent, paths.secret, paths.photon]) await mkdir(path, { recursive: true });
  if (options.initial !== undefined) await writeFile(paths.config, options.initial);

  const put: PutSecretInput[] = [];
  async function load(path: string, spec: object, definition: object) {
    await writeFile(join(path, "windline.json"), JSON.stringify({ ...spec, entry: "index.js" }));
    const entry = join(path, "index.js");
    await writeFile(entry, "export default {};");
    Object.assign((await import(entry)).default, definition);
  }

  await load(paths.agent, { name: "fixture-agent", provides: ["agent@1"] },
    { init() {}, scopes: { "agent@1": {} } });
  await load(paths.secret, { name: secretName, provides: ["secret@1"] }, {
    init() {},
    scopes: { "secret@1": {
      describe() { return { id: secretName, label: "Fixture secret", readOnly: !options.writableSecret }; },
      async put({ caller }: { caller: string }, input: PutSecretInput) {
        expect(caller).toBe("plugin:" + name);
        put.push(input);
        await options.afterPut?.(paths.config);
        return { id: "fixture-key-id" };
      },
    } },
  });
  let transports = 0;
  await load(paths.photon, manifest, plugin(() => {
    transports++;
    throw new Error("Setup must not open a Photon transport.");
  }));

  const core = await startCore({ home, cliInvocation: true, log() {} });
  const service = core.permissions.createUser("fixture-service");
  core.permissions.attachPrincipal("plugin:" + name, service.id);
  for (const node of [`config.plugins.${name}.read`, `config.plugins.${name}.write`, `secret.plugin.${name}.write`])
    core.permissions.grantUserPermission(service.id, node);

  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const plain = createPluginCliHost({ interactive: false, io });
  const cancellation = new Error("Cancelled.");
  const interactive = (prompts: CliPrompts) => {
    const host = createPluginCliHost({ interactive: true, io, prompts });
    return { ...host, isCancelled: (error: unknown) => error === cancellation,
      printError: (error: unknown) => error === cancellation ? 130 as const : host.printError(error) };
  };

  return {
    core, paths, put, out, err, cancellation,
    run: (args: string[], prompts?: CliPrompts) => core.runPlugin(name, args, prompts ? interactive(prompts) : plain),
    async values() {
      const config = Bun.TOML.parse(await readFile(paths.config, "utf8")) as Record<string, ConfigRecord>;
      return config[name]!;
    },
    transports: () => transports,
  };
}

type Answer = string | boolean | Error | (() => Promise<boolean>);
function script(...answers: Answer[]): CliPrompts {
  function take(message: string) {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new Error("Unexpected prompt " + message);
    return answer;
  }
  return {
    async select(message, options) {
      const answer = take(message);
      expect(options.map(option => option.value)).toContain(answer as never);
      return answer as never;
    },
    async text(message, options) {
      const answer = take(message) as string;
      expect(typeof answer).toBe("string");
      expect(options?.validate?.(answer)).toBeUndefined();
      return answer;
    },
    async password(message, options) {
      expect(message).toBe("Photon API key");
      const answer = take(message) as string;
      expect(options?.validate?.(answer)).toBeUndefined();
      return answer;
    },
    async confirm(message, initialValue) {
      expect(initialValue).toBe(false);
      const answer = take(message);
      if (typeof answer === "function") return answer();
      expect(typeof answer).toBe("boolean");
      if (message === "Save Photon setup?") expect(answers).toEqual([]);
      return answer as boolean;
    },
    async multiselect() { throw new Error("Unexpected multiselect prompt"); },
  };
}

test("setup from the menu stores a masked key and enables multiple routes in a fresh home", async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), "photon-setup-"));
  const old = process.env.PHOTON_PROJECT_ID;
  delete process.env.PHOTON_PROJECT_ID;
  try {
    const f = await fixture(home.path, { writableSecret: true, secretName: "windline-localsecret" });
    try {
      expect(f.core.rejected).toEqual([]);
      const prompts = script(
        "setup", project, "store", key,
        true, "pho_usr_first", "space", "pho_spc_first", "session", "sess_first", "reply",
        true, "pho_usr_second", "sender", "project_second", "inbound",
        false, true, true,
      );
      expect(await f.run([], { ...prompts, password(message, options) {
        expect(f.out.join("\n")).toContain("Local Secrets defaults to plaintext SQLite");
        expect(f.out.join("\n")).toContain("windline plugin localsecret status");
        return prompts.password(message, options);
      } })).toBe(0);
      expect(await f.values()).toEqual({
        projectId: project, apiKeySecret: "secret:fixture-key-id:windline-localsecret", enabled: true,
        routes: [
          { senderId: "pho_usr_first", spaceId: "pho_spc_first", sessionId: "sess_first", mode: "reply" },
          { senderId: "pho_usr_second", projectId: "project_second", mode: "inbound" },
        ],
      });
      expect(f.put).toEqual([{
        name: expect.stringMatching(/^photon-api-key-/), scope: { kind: "plugin", plugin: name }, value: key, ifNotExists: true,
      }]);
      expect(f.out.join("\n")).toContain("windline principal attach plugin:windline-photon:pho_usr_first USER_ID");
      expect(f.out.join("\n")).toContain("agent.sessions.sess_first.write");
      expect(f.out.join("\n")).toContain("windline plugin reload photon");
      expect(f.out.join("\n")).not.toContain(key);
      expect(f.err).toEqual([]);
      expect(f.transports()).toBe(0);
      expect(existsSync(f.paths.db)).toBe(false);
    } finally {
      await f.core.stop();
    }
  } finally {
    if (old !== undefined) process.env.PHOTON_PROJECT_ID = old;
  }
});

test("setup can repair missing credentials without changing an enabled listener, trusted route or XML mode", async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), "photon-setup-"));
  const initial = projectConfig + `enabled = true
xmlMode = true
apiKeySecret = "secret:old:unavailable"

[[windline-photon.routes]]
senderId = "pho_usr_legacy"
spaceId = "pho_spc_fixture"
userId = "legacy-user"
sessionId = "sess_fixture"
mode = "subscribe"
trusted = true
interactions = true
toolUpdates = true
`;
  const f = await fixture(home.path, { initial });
  try {
    expect(f.core.rejected).toEqual([]);
    const before = await f.values();
    const answers = script(
      "reference", "secret:existing:fixture-secret",
      true, "pho_usr_new", "space", "pho_spc_fixture", false, true,
    );
    const text = answers.text;
    answers.text = async (message, options) => {
      if (message === "Existing secret reference")
        expect(options?.validate?.("secret:existing:mistyped-provider")).toContain("provider");
      return text(message, options);
    };
    expect(await f.run(["setup"], answers)).toBe(0);
    expect(await f.values()).toEqual({
      ...before, apiKeySecret: "secret:existing:fixture-secret",
      routes: [...before.routes as readonly ConfigRecord[], {
        senderId: "pho_usr_new", spaceId: "pho_spc_fixture", sessionId: "sess_fixture", mode: "subscribe",
      }],
    });
    expect(f.put).toEqual([]);
    expect(f.err).toEqual([]);
    expect(f.transports()).toBe(0);
    expect(existsSync(f.paths.db)).toBe(false);
  } finally {
    await f.core.stop();
  }
});

test("setup rejects noninteractive and JSON use, and cancellation leaves config and keys alone", async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), "photon-setup-"));
  const f = await fixture(home.path, { initial: projectConfig, writableSecret: true });
  try {
    expect(await f.run(["setup"])).toBe(2);
    expect(await f.run(["setup", "--json"], script())).toBe(2);
    expect(await f.run(["setup"], script("store", key, false, f.cancellation))).toBe(130);
    expect(await f.run(["setup"], script("store", key, false, false))).toBe(0);
    expect(f.put).toEqual([]);
    expect(await readFile(f.paths.config, "utf8")).toBe(projectConfig);
    expect(existsSync(f.paths.db)).toBe(false);
  } finally {
    await f.core.stop();
  }
});

test("setup rejects stale config writes and reports the saved reference after a credential-write race", async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), "photon-setup-"));
  const concurrent = projectConfig + "xmlMode = true\n";
  const f = await fixture(home.path, {
    initial: projectConfig, writableSecret: true,
    afterPut: path => writeFile(path, concurrent),
  });
  try {
    expect(await f.run(["setup"], script("store", key, false, true))).toBe(1);
    expect(f.err.join("\n")).toContain("secret:fixture-key-id:fixture-secret");
    expect(f.err.join("\n")).toContain("Config revision is stale");
    expect(f.err.join("\n")).not.toContain(key);
    expect(await readFile(f.paths.config, "utf8")).toBe(concurrent);
  } finally {
    await f.core.stop();
  }
});

test("setup checks the config on disk before writing a new key", async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), "photon-setup-"));
  const concurrent = projectConfig + "xmlMode = true\n";
  const f = await fixture(home.path, { initial: projectConfig, writableSecret: true });
  try {
    expect(await f.run(["setup"], script("store", key, false, async () => {
      await writeFile(f.paths.config, concurrent);
      return true;
    }))).toBe(1);
    expect(f.err.join("\n")).toContain("Config revision is stale");
    expect(f.put).toEqual([]);
    expect(await readFile(f.paths.config, "utf8")).toBe(concurrent);
  } finally {
    await f.core.stop();
  }
});

test("setup accepts the runtime environment fallback and removes an existing reference", async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), "photon-setup-"));
  const initial = projectConfig + 'apiKeySecret = "secret:previous:fixture-secret"\n';
  const f = await fixture(home.path, { initial });
  try {
    expect(await f.run(["setup"], script("env", false, true))).toBe(0);
    expect(await f.values()).toEqual({ projectId: project });
    expect(f.out.join("\n")).toContain("Set PHOTON_API_KEY in the runtime environment.");
    expect(f.put).toEqual([]);
  } finally {
    await f.core.stop();
  }
});
