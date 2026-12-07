import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-free-tiers-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const script of ["sync.mjs", "apply.mjs"]) {
    fs.copyFileSync(path.join(import.meta.dirname, script), path.join(dir, script));
  }
  fs.mkdirSync(path.join(dir, "omniroute/open-sse/config/providers/registry"), { recursive: true });
  return dir;
}
const read = (dir, file) => fs.readFileSync(path.join(dir, file), "utf8");
const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const row = (provider, modelId = "model", freeType = "recurring-daily", gates = []) =>
  `{ provider: ${JSON.stringify(provider)}, modelId: ${JSON.stringify(modelId)}, freeType: ${JSON.stringify(freeType)}, tos: "ok", gates: ${JSON.stringify(gates)} }`;
const catalog = (dir, rows) => write(dir, "omniroute/open-sse/config/freeModelCatalog.data.ts", `export const catalog = [\n${rows.join(",\n")}\n];\n`);
function registry(dir, id, extra = "", endpoint = `https://${id}.example/v1/chat/completions`) {
  const folder = path.join(dir, "omniroute/open-sse/config/providers/registry", id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "index.ts"), `export const provider = {\n  id: "${id}",\n  format: "openai",\n  authType: "apikey",\n  baseUrl: "${endpoint}",\n  ${extra}\n};\n`);
}
async function run(dir, script, args = [], success = true, env = {}) {
  const child = spawn(process.execPath, [path.join(dir, script), ...args], {
    cwd: dir, timeout: 15000,
    env: { ...process.env, NODE_OPTIONS: "", NODE_USE_ENV_PROXY: "0",
      OMNIROUTE_REPO: "fixture/OmniRoute", OMNIROUTE_BRANCH: "test", OMNIROUTE_COMMIT: "fixture", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, `${script} terminated: ${signal}\n${stderr}`);
  assert.equal(code === 0, success, `${script} exit ${code}\n${stdout}\n${stderr}`);
  return { code, stdout, stderr };
}
async function sync(dir) {
  await run(dir, "sync.mjs", [path.join(dir, "omniroute")]);
  return JSON.parse(read(dir, "snapshot.json"));
}
const provider = (id, models = ["model"], headers) => ({ baseUrl: `https://${id}.example/v1`, models, freeTypes: ["recurring-daily"], gates: [], ...(headers ? { headers } : {}) });
const snapshot = (dir, providers, retiredProviders = []) => write(dir, "snapshot.json", JSON.stringify({ providers, retiredProviders }));
const configured = (id, extra = {}) => ({ name: id, "base-url": `https://${id}.example/v1`, prefix: id, keys: [], models: [{ name: "model" }], ...extra });
const configuration = (entries) => ({ "api-keys": { "openai-compatibility": entries, gemini: [{ name: "user-gemini", keys: [{ "api-key": "user-gemini-key" }] }] }, routing: { strategy: "round-robin" } });

async function management(t, config) {
  const state = { config: structuredClone(config), requests: [], revision: 7, etag: '"fixture-revision-7"', status: 200 };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    state.requests.push({ method: req.method, url: req.url, headers: req.headers, body, etag: state.etag });
    res.setHeader("Content-Type", "application/json");
    if (req.url !== "/v8/management/config") { res.writeHead(404).end("{}"); return; }
    if (req.method === "GET") {
      res.setHeader("ETag", state.etag);
      const projected = structuredClone(state.config);
      for (const [i, entry] of (projected["api-keys"]?.["openai-compatibility"] || []).entries()) {
        if (entry.keys?.length) entry.keys.forEach((key, j) => { key.auth_index = `fixture-${i}-${j}`; });
        else entry.auth_index = `fixture-${i}`;
      }
      res.end(JSON.stringify(projected));
      return;
    }
    if (req.method !== "PATCH") { res.writeHead(405).end("{}"); return; }
    const entries = body?.["api-keys"]?.["openai-compatibility"];
    const status = req.headers["if-match"] !== state.etag ? 412
      : !Array.isArray(entries) || entries.some((entry) => !Array.isArray(entry.keys)) ? 422 : state.status;
    if (status !== 200) { res.writeHead(status).end(JSON.stringify({ error: `fixture rejection ${status}` })); return; }
    const stored = structuredClone(body);
    for (const entry of stored["api-keys"]["openai-compatibility"]) {
      delete entry.auth_index;
      for (const key of entry.keys) delete key.auth_index;
    }
    state.config = { ...state.config, ...stored, "api-keys": { ...state.config["api-keys"], ...stored["api-keys"] } };
    state.etag = `"fixture-revision-${++state.revision}"`;
    res.end(JSON.stringify({ status: "ok" }));
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.api = `http://127.0.0.1:${server.address().port}`;
  return state;
}
const apply = (dir, state, args = [], success = true) => run(dir, "apply.mjs", ["--api", state.api, "--key", "fixture-management-key", ...args], success);
function checkPatch(state, index = 1) {
  const request = state.requests[index];
  assert.equal(request.method, "PATCH");
  assert.equal(request.url, "/v8/management/config");
  assert.equal(request.headers["if-match"], state.requests[index - 1].etag);
  assert.equal(request.headers.authorization, "Bearer fixture-management-key");
  assert.deepEqual(Object.keys(request.body), ["api-keys"]);
  assert.deepEqual(Object.keys(request.body["api-keys"]), ["openai-compatibility"]);
  for (const entry of request.body["api-keys"]["openai-compatibility"]) assert.ok(Array.isArray(entry.keys), `${entry.name} needs a keys array`);
}

test("sync exports free metadata and static headers, never keys or unsupported endpoints/models", async (t) => {
  const dir = sandbox(t);
  const types = ["recurring-monthly", "one-time-initial", "recurring-uncapped", "recurring-daily", "recurring-credit", "recurring-monthly"];
  registry(dir, "alpha", 'headers: { "X-Mode": "static" },\n  extraHeaders: { "X-Required": "needed" },', "https://alpha.example/v1/chat/completions///");
  registry(dir, "guest", 'anonymousApiKey: "fixture-secret-do-not-export",');
  registry(dir, "navy");
  registry(dir, "free-ai", "", "https://free-ai.example/v1/chat/");
  registry(dir, "base-only", "", "https://base-only.example/v1");
  registry(dir, "dynamic", 'headers: { "X-Static": "ok", "X-Dynamic": process.env.TEST_HEADER },');
  registry(dir, "dynamic-extra", "extraHeaders: getHeaders(),");
  registry(dir, "paid");
  catalog(dir, [...types.map((type, i) => row("alpha", `m-${i % 5}`, type, ["signup", "phone", "signup"])),
    row("guest", "public-model", "keyless"), row("navy", "shared-pool"), row("navy", "real-model"),
    ...["free-ai", "base-only", "dynamic", "dynamic-extra"].map((id) => row(id)), row("paid", "paid-model", "paid")]);
  const result = await sync(dir);
  assert.deepEqual(result.providers, {
    alpha: { ...provider("alpha", ["m-0", "m-1", "m-2", "m-3", "m-4"], { "x-mode": "static", "x-required": "needed" }), freeTypes: [...new Set(types)].sort(), gates: ["phone", "signup"] },
    guest: { ...provider("guest", ["public-model"]), freeTypes: ["keyless"] },
    navy: provider("navy", ["real-model"]),
  });
  const yaml = read(dir, "providers.yaml");
  const blocks = yaml.split(/\n    - name: /).slice(1);
  assert.equal(blocks.length, 3);
  for (const block of blocks) assert.match(block, /^\s+keys: \[\]$/m);
  assert.doesNotMatch(read(dir, "snapshot.json") + yaml, /fixture-secret-do-not-export|anonymousApiKey|"keys"\s*:/);
  assert.match(yaml, /^\s+"?x-mode"?: "?static"?$/m);
  assert.match(yaml, /^\s+"?x-required"?: "?needed"?$/m);
  const comments = yaml.split("\n").filter((line) => line.trimStart().startsWith("#")).join("\n");
  assert.match(comments, /one-time-initial|trial|试用|一次性/i);
  for (const gate of ["phone", "signup"]) assert.ok(comments.includes(gate), `missing gate comment: ${gate}`);
  assert.doesNotMatch(yaml, /^\s*(?:freeTypes|free-types|gates):/m);
});

test("sync retains retirement history, revives IDs, and repairs YAML without rewriting unchanged JSON", async (t) => {
  const dir = sandbox(t);
  for (const id of ["keep", "z-retired", "a-retired"]) registry(dir, id);
  const generate = async (ids) => { catalog(dir, ids.map((id) => row(id))); return sync(dir); };
  assert.deepEqual((await generate(["keep", "z-retired", "a-retired"])).retiredProviders, []);
  assert.deepEqual((await generate(["keep", "a-retired"])).retiredProviders, ["z-retired"]);
  assert.deepEqual((await generate(["keep"])).retiredProviders, ["a-retired", "z-retired"]);
  const stable = JSON.parse(read(dir, "snapshot.json"));
  stable.generatedAt = "2000-01-01T00:00:00.000Z";
  write(dir, "snapshot.json", JSON.stringify(stable, null, 2) + "\n");
  const before = read(dir, "snapshot.json"), yaml = read(dir, "providers.yaml");
  await sync(dir);
  assert.equal(read(dir, "snapshot.json"), before);
  for (const damaged of ["api-keys:\n  openai-compatibility: [broken\n", yaml.replace(/^\s+keys: \[\]\n/gm, "")]) {
    assert.notEqual(damaged, yaml);
    write(dir, "providers.yaml", damaged);
    await sync(dir);
    assert.equal(read(dir, "providers.yaml"), yaml);
    assert.equal(read(dir, "snapshot.json"), before);
  }
  const revived = await generate(["keep", "z-retired"]);
  assert.deepEqual(revived.retiredProviders, ["a-retired"]);
  assert.deepEqual(Object.keys(revived.providers), ["keep", "z-retired"]);
  const revivedBytes = read(dir, "snapshot.json");
  await sync(dir);
  assert.equal(read(dir, "snapshot.json"), revivedBytes);
});

test("fresh sync and apply survive manual key setup, a second run, and later catalog changes", async (t) => {
  const dir = sandbox(t);
  registry(dir, "alpha", 'headers: { "X-Required": "default" },');
  registry(dir, "retiring");
  catalog(dir, [row("alpha"), row("retiring")]);
  await sync(dir);
  const files = ["snapshot.json", "providers.yaml"];
  const firstOutput = files.map((file) => read(dir, file));
  const initial = configuration([]);
  delete initial["api-keys"]["openai-compatibility"];
  const state = await management(t, initial);
  await apply(dir, state);
  checkPatch(state);
  assert.deepEqual(state.config["api-keys"]["openai-compatibility"], [
    configured("alpha", { headers: { "x-required": "default" } }), configured("retiring"),
  ]);
  const alpha = state.config["api-keys"]["openai-compatibility"][0];
  alpha.keys = [{ "api-key": "manually-entered-alpha-key", "proxy-url": "http://user-proxy.invalid" }];
  alpha.models = [{ name: "model", alias: "first" }, { name: "model", alias: "second" }];
  alpha.priority = 12;
  alpha.disabled = true;
  const retiring = state.config["api-keys"]["openai-compatibility"][1];
  retiring.keys = [{ "api-key": "manually-entered-retiring-key" }];
  const userConfigured = structuredClone(state.config);
  state.etag = '"after-manual-key-setup"';
  await sync(dir);
  await apply(dir, state);
  assert.deepEqual(files.map((file) => read(dir, file)), firstOutput);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET"]);
  assert.deepEqual(state.config, userConfigured);
  registry(dir, "newcomer");
  catalog(dir, [row("alpha"), row("alpha", "new-model"), row("newcomer")]);
  const changed = await sync(dir);
  assert.deepEqual(changed.retiredProviders, ["retiring"]);
  await apply(dir, state);
  checkPatch(state, 4);
  const expected = structuredClone(userConfigured);
  expected["api-keys"]["openai-compatibility"][0].models.push({ name: "new-model" });
  expected["api-keys"]["openai-compatibility"][1].disabled = true;
  expected["api-keys"]["openai-compatibility"].push(configured("newcomer"));
  assert.deepEqual(state.config, expected);
  const nextRunner = sandbox(t);
  for (const file of files) write(nextRunner, file, read(dir, file));
  registry(nextRunner, "alpha", 'headers: { "X-Required": "default" },');
  registry(nextRunner, "newcomer");
  catalog(nextRunner, [row("alpha"), row("alpha", "new-model"), row("newcomer")]);
  await sync(nextRunner);
  await apply(nextRunner, state);
  assert.deepEqual(files.map((file) => read(nextRunner, file)), files.map((file) => read(dir, file)));
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET", "GET", "PATCH", "GET"]);
  assert.deepEqual(state.config, expected);
});

test("the shipped snapshot imports into a fresh instance and retains manually entered keys on rerun", async (t) => {
  const dir = sandbox(t);
  write(dir, "snapshot.json", read(import.meta.dirname, "snapshot.json"));
  const data = JSON.parse(read(dir, "snapshot.json"));
  const initial = { routing: { strategy: "round-robin" } };
  const state = await management(t, initial);
  const env = { CLIPROXY_API: state.api, CLIPROXY_MANAGEMENT_KEY: "fixture-management-key" };
  await run(dir, "apply.mjs", [], true, env);
  checkPatch(state);
  const entries = state.config["api-keys"]["openai-compatibility"];
  assert.equal(entries.length, Object.keys(data.providers).length);
  for (const entry of entries) {
    const source = data.providers[entry.name];
    assert.deepEqual(entry.keys, []);
    assert.equal(entry["base-url"], source.baseUrl);
    assert.equal(entry.prefix, entry.name);
    assert.deepEqual(entry.models, source.models.map((name) => ({ name })));
    assert.deepEqual(entry.headers, source.headers);
    entry.keys = [{ "api-key": `manually-entered-${entry.name}-key` }];
  }
  const configuredState = structuredClone(state.config);
  state.etag = '"after-all-keys-configured"';
  await run(dir, "apply.mjs", [], true, env);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET"]);
  assert.deepEqual(state.config, configuredState);
  assert.deepEqual(state.config.routing, initial.routing);
});

test("apply preserves user keys, all same-name aliases, custom fields and headers, then becomes a no-op", async (t) => {
  const dir = sandbox(t);
  snapshot(dir, { alpha: provider("alpha", ["keep", "new-model"], { "x-mode": "default", "x-required": "needed" }),
    newcomer: { ...provider("newcomer", ["model"], { "x-public": "value" }), keys: ["legacy-key-must-not-copy"] } });
  const aliases = [{ name: "keep", alias: "first", "display-name": "First alias" }, { name: "keep", alias: "second", "max-context-length": 32768 }];
  const alpha = configured("alpha", { "base-url": "https://old.example/v1", keys: [{ "api-key": "user-owned-key", "proxy-url": "http://user-proxy.invalid" }],
    priority: 17, disabled: true, "request-retry": 3, headers: { "X-Mode": "user", "X-Custom": "retained" },
    models: [aliases[0], { name: "obsolete", alias: "remove-me" }, aliases[1]] });
  const unrelated = configured("unrelated", { priority: 99 });
  const initial = configuration([alpha, unrelated]), state = await management(t, initial);
  await apply(dir, state);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH"]);
  checkPatch(state);
  const entries = state.config["api-keys"]["openai-compatibility"];
  assert.deepEqual(entries.find((entry) => entry.name === "alpha"), { ...alpha, "base-url": provider("alpha").baseUrl,
    models: [...aliases, { name: "new-model" }], headers: { ...alpha.headers, "x-required": "needed" } });
  assert.deepEqual(entries.find((entry) => entry.name === "newcomer"), configured("newcomer", { headers: { "x-public": "value" } }));
  assert.deepEqual(entries.find((entry) => entry.name === "unrelated"), unrelated);
  assert.deepEqual(state.config["api-keys"].gemini, initial["api-keys"].gemini);
  assert.deepEqual(state.config.routing, initial.routing);
  assert.doesNotMatch(JSON.stringify(state.requests[1].body), /legacy-key-must-not-copy/);
  const after = structuredClone(state.config);
  await apply(dir, state);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET"]);
  assert.deepEqual(state.config, after);
});

test("apply repairs missing keys and absent or null optional fields, then becomes a no-op", async (t) => {
  for (const [field, value] of [["keys", undefined], ["headers", undefined], ["models", null], ["headers", null]]) {
    const dir = sandbox(t);
    snapshot(dir, { alpha: provider("alpha", ["model"], { "x-required": "default" }) });
    const entry = configured("alpha", { headers: { "X-Required": "user-value" }, priority: 5 });
    if (value === undefined) delete entry[field];
    else entry[field] = value;
    const state = await management(t, configuration([entry]));
    await apply(dir, state);
    assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH"], field);
    checkPatch(state);
    const defaults = { keys: [], headers: { "x-required": "default" }, models: [{ name: "model" }] };
    assert.deepEqual(state.config["api-keys"]["openai-compatibility"], [{ ...entry, [field]: defaults[field] }]);
    await apply(dir, state);
    assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET"], field);
  }
});

test("apply disables only owned retired providers, retains their data, and never re-enables them", async (t) => {
  const dir = sandbox(t);
  snapshot(dir, { active: provider("active") }, ["retired", "custom-retired", "absent"]);
  const retired = configured("retired", { keys: [{ "api-key": "retained-key" }], models: [{ name: "old-model", alias: "old-alias" }], priority: 3 });
  const initial = configuration([retired, configured("custom-retired", { prefix: "user-prefix" }), configured("unrelated"), configured("active", { disabled: true })]);
  const state = await management(t, initial);
  await apply(dir, state);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH"]);
  checkPatch(state);
  const expected = structuredClone(initial);
  expected["api-keys"]["openai-compatibility"][0].disabled = true;
  assert.deepEqual(state.config, expected);
  await apply(dir, state);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET"]);
  snapshot(dir, { active: provider("active"), retired: provider("retired", ["old-model"]) }, ["custom-retired", "absent"]);
  await apply(dir, state);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET", "GET"]);
  assert.deepEqual(state.config, expected);
});

test("apply dry-run only GETs; 422 and 412 failures exit nonzero without reporting success", async (t) => {
  const dir = sandbox(t);
  snapshot(dir, { newcomer: provider("newcomer") });
  const initial = configuration([]), state = await management(t, initial);
  await apply(dir, state, ["--dry-run"]);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET"]);
  assert.deepEqual(state.config, initial);
  for (const status of [422, 412]) {
    state.status = status;
    state.requests.length = 0;
    const result = await apply(dir, state, [], false);
    assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH"]);
    checkPatch(state);
    assert.match(result.stderr, new RegExp(`HTTP ${status}\\b`));
    assert.doesNotMatch(result.stdout, /已写入|写入成功|\bsuccess(?:fully)?\b/i);
    assert.deepEqual(state.config, initial);
  }
  const beforeRetry = read(dir, "snapshot.json");
  state.status = 200;
  state.etag = '"revision-on-next-run"';
  await apply(dir, state);
  checkPatch(state, 3);
  assert.deepEqual(state.config["api-keys"]["openai-compatibility"], [configured("newcomer")]);
  await apply(dir, state);
  assert.deepEqual(state.requests.map((request) => request.method), ["GET", "PATCH", "GET", "PATCH", "GET"]);
  assert.equal(read(dir, "snapshot.json"), beforeRetry);
});
