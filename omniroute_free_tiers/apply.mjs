#!/usr/bin/env node
// Sync catalog entries without replacing user-managed credentials or model aliases.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const dryRun = args.includes("--dry-run");
const api = (flag("api") || process.env.CLIPROXY_API || "http://127.0.0.1:8317")
  .replace(/\/+$/, "")
  .replace(/\/v8\/management$/i, "");
const key = flag("key") || process.env.CLIPROXY_MANAGEMENT_KEY;

if (!key) {
  console.error("缺少管理密钥：设置 CLIPROXY_MANAGEMENT_KEY 或传 --key <management.secret-key>");
  process.exit(1);
}

const snapshot = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "snapshot.json"), "utf8")
);
const generated = Object.entries(snapshot.providers).map(([name, value]) => ({
  name,
  "base-url": value.baseUrl,
  prefix: name,
  models: value.models.map((model) => ({ name: model })),
  keys: [],
  ...(value.headers ? { headers: value.headers } : {}),
}));

function mergeModels(existingModels = [], generatedModels = []) {
  return generatedModels.flatMap((model) => {
    const previous = existingModels.filter((entry) => entry.name === model.name);
    return previous.length ? previous : [model];
  });
}

const headers = { Authorization: `Bearer ${key}` };
const response = await fetch(`${api}/v8/management/config`, {
  headers,
  signal: AbortSignal.timeout(30000),
});
if (!response.ok) {
  console.error(`读取配置失败: HTTP ${response.status} ${await response.text()}`);
  process.exit(1);
}

const config = await response.json();
const etag = response.headers.get("etag");
const apiKeys = config["api-keys"];
const existing =
  apiKeys && typeof apiKeys === "object" && !Array.isArray(apiKeys) &&
  Array.isArray(apiKeys["openai-compatibility"])
    ? apiKeys["openai-compatibility"]
    : [];
const byName = new Map(
  existing.map((entry, index) => [String(entry.name || "").toLowerCase(), index])
);

const added = [];
const updated = [];
let unchanged = 0;

for (const entry of generated) {
  const index = byName.get(entry.name.toLowerCase());
  if (index === undefined) {
    existing.push(entry);
    added.push(entry.name);
    continue;
  }
  const current = existing[index];
  const mergedHeaders = { ...current.headers };
  const configuredHeaders = new Headers(current.headers ?? {});
  for (const [name, value] of Object.entries(entry.headers || {})) {
    if (!configuredHeaders.has(name)) mergedHeaders[name] = value;
  }
  const next = {
    ...current,
    "base-url": entry["base-url"],
    prefix: entry.prefix,
    models: mergeModels(current.models ?? [], entry.models),
    keys: current.keys ?? [],
    ...(Object.keys(mergedHeaders).length ? { headers: mergedHeaders } : {}),
  };
  if (JSON.stringify(current) === JSON.stringify(next)) {
    unchanged++;
    continue;
  }
  existing[index] = next;
  updated.push(entry.name);
}

const retiredNames = new Set(snapshot.retiredProviders || []);
const disabled = [];
for (const current of existing) {
  const name = String(current.name || "").toLowerCase();
  if (retiredNames.has(name) && current.prefix === name && !current.disabled) {
    current.disabled = true;
    disabled.push(current.name);
  }
}

console.log(`新增 ${added.length}，更新 ${updated.length}，停用 ${disabled.length}，未变 ${unchanged}`);
if (added.length) console.log(`新增: ${added.join(", ")}`);
if (updated.length) console.log(`更新: ${updated.join(", ")}`);
if (disabled.length) console.log(`计划停用（保留 key）: ${disabled.join(", ")}`);
const trials = Object.entries(snapshot.providers)
  .filter(([, value]) => value.freeTypes?.includes("one-time-initial"))
  .map(([name]) => name);
if (trials.length) console.log(`含一次性赠额，耗尽后可能收费: ${trials.join(", ")}`);

if (!added.length && !updated.length && !disabled.length) {
  console.log("配置已是最新。");
  process.exit(0);
}
if (dryRun) {
  console.log("--dry-run：未写入。");
  process.exit(0);
}

const patch = await fetch(`${api}/v8/management/config`, {
  method: "PATCH",
  headers: {
    ...headers,
    "Content-Type": "application/json",
    ...(etag ? { "If-Match": etag } : {}),
  },
  body: JSON.stringify({ "api-keys": { "openai-compatibility": existing } }),
  signal: AbortSignal.timeout(30000),
});
const body = await patch.text();
if (!patch.ok) {
  console.error(`写入失败: HTTP ${patch.status} ${body}`);
  process.exit(1);
}
console.log(`已写入: ${body || patch.status}`);
