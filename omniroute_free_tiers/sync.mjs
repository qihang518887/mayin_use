#!/usr/bin/env node
// Generate a CLIProxyAPI `openai-compatibility` fragment from OmniRoute's
// free-tier catalog. Zero dependencies: parses the two stable data files that
// OmniRoute keeps under open-sse/config (freeModelCatalog.data.ts and
// providers/registry/**/index.ts).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const repoDir = process.argv[2];
if (!repoDir) {
  console.error("usage: node sync.mjs <omniroute-checkout>");
  process.exit(1);
}

const outDir = import.meta.dirname;
const catalogFile = path.join(repoDir, "open-sse/config/freeModelCatalog.data.ts");
const registryDir = path.join(repoDir, "open-sse/config/providers/registry");

const ALLOWED_FREE_TYPES = new Set([
  "recurring-daily",
  "recurring-monthly",
  "recurring-credit",
  "recurring-uncapped",
  "one-time-initial",
  "keyless",
]);

function readText(file) {
  return fs.readFileSync(file, "utf8");
}

function git(args) {
  try {
    return execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function pickString(source, key) {
  const anchored = source.match(new RegExp(`^\\s*${key}:\\s*"([^"]+)"`, "m"));
  if (anchored) return anchored[1];
  const inline = source.match(new RegExp(`\\b${key}:\\s*"([^"]+)"`));
  return inline ? inline[1] : null;
}

function pickQuotedArray(source, key) {
  const match = source.match(new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`, "m"));
  if (!match) return [];
  return [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]);
}

function resolveStaticValue(source, raw) {
  const value = (raw || "").trim().replace(/,$/, "");
  if (!value) return null;
  if (/^"(?:\\.|[^"\\])*"$/.test(value)) return JSON.parse(value);
  if (/^`([^`]*)`$/.test(value)) {
    const body = value.slice(1, -1);
    return body.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (whole, name) => {
      const match = source.match(
        new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*"([^"]+)"`)
      );
      return match ? match[1] : whole;
    });
  }
  if (/^[A-Za-z_$][\w$]*$/.test(value)) {
    const match = source.match(
      new RegExp(`(?:export\\s+)?const\\s+${value}\\s*=\\s*"([^"]+)"`)
    );
    return match ? match[1] : null;
  }
  return null;
}

function pickBaseUrl(source) {
  const anchored = source.match(/^\s*baseUrl:\s*([^,\n]+)/m);
  const inline = source.match(/\bbaseUrl:\s*([^,\n]+)/);
  const resolved = resolveStaticValue(source, anchored?.[1] ?? inline?.[1] ?? "");
  if (resolved) return resolved;

  const array = source.match(/\bbaseUrls:\s*\[([^\]]*)\]/);
  if (!array) return null;
  for (const item of array[1].split(",")) {
    const candidate = resolveStaticValue(source, item);
    if (candidate) return candidate;
  }
  return null;
}

function normalizeBaseUrl(value) {
  if (!value || value.includes("${") || !URL.canParse(value)) return null;
  const url = new URL(value);
  const endpoint = url.pathname.replace(/\/+$/, "");
  if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash ||
      !endpoint.endsWith("/chat/completions")) return null;
  url.pathname = endpoint.slice(0, -"/chat/completions".length);
  return url.href.replace(/\/+$/, "");
}

function pickHeaders(source) {
  const headers = new Headers();
  for (const key of ["headers", "extraHeaders"]) {
    if (!new RegExp(`\\b${key}\\s*:`).test(source)) continue;
    const block = source.match(new RegExp(`\\b${key}\\s*:\\s*\\{([^{}]*)\\}`));
    if (!block) return null;
    let rest = block[1].trim();
    while (rest) {
      const item = rest.match(/^(?:"([^"]+)"|([\w-]+))\s*:\s*("(?:\\.|[^"\\])*"|`[^`]*`|[A-Za-z_$][\w$]*)\s*(?:,|$)\s*/);
      if (!item) return null;
      const value = resolveStaticValue(source, item[3]);
      if (value === null || value.includes("${")) return null;
      headers.set(item[1] || item[2], value);
      rest = rest.slice(item[0].length);
    }
  }
  return Object.fromEntries(headers);
}

// --- free-tier catalog -------------------------------------------------------
const catalog = readText(catalogFile);
const rows = [];
for (const match of catalog.matchAll(/\{[^{}]*\}/g)) {
  const block = match[0];
  const provider = pickString(block, "provider");
  const modelId = pickString(block, "modelId");
  const freeType = pickString(block, "freeType");
  if (!provider || !modelId || !freeType) continue;
  rows.push({
    provider,
    modelId,
    freeType,
    tos: pickString(block, "tos") || "unknown",
    gates: pickQuotedArray(block, "gates"),
  });
}

const freeModels = new Map();
const banned = new Set(); // provider has at least one tos: avoid row
const skipped = new Map(); // provider -> reason
for (const row of rows) {
  if (!ALLOWED_FREE_TYPES.has(row.freeType)) continue;
  if (row.tos === "avoid") {
    banned.add(row.provider);
    skipped.set(row.provider, "tos: avoid");
    continue;
  }
  // Navy's shared-pool row accounts for quota, not an upstream model.
  if (row.provider === "navy" && row.modelId === "shared-pool") continue;
  const models = freeModels.get(row.provider) || [];
  models.push(row);
  freeModels.set(row.provider, models);
}

// --- provider registry -------------------------------------------------------
const registryFiles = fs
  .readdirSync(registryDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name === "index.ts")
  .map((entry) => path.join(entry.parentPath, entry.name));

const registry = new Map();
for (const file of registryFiles) {
  const source = readText(file);
  const id = pickString(source, "id");
  if (!id) continue;
  const alias = pickString(source, "alias");
  const entry = { id, source, file };
  registry.set(id, entry);
  if (alias && !registry.has(alias)) registry.set(alias, entry);
}

// --- build providers ---------------------------------------------------------
const providers = new Map();
for (const [provider, providerRows] of freeModels) {
  if (banned.has(provider)) continue;
  const entry = registry.get(provider);
  if (!entry) {
    skipped.set(provider, "no registry entry");
    continue;
  }
  const src = entry.source;
  const format = pickString(src, "format") || "openai";
  const executor = pickString(src, "executor") || "default";
  const authType = pickString(src, "authType") || "apikey";
  const hasUrlBuilder = /\burlBuilder\s*:/.test(src);
  const hasOauth = /\boauth\s*:\s*\{/.test(src);

  if (format !== "openai") {
    skipped.set(provider, `format: ${format}`);
    continue;
  }
  if (executor !== "default") {
    skipped.set(provider, `executor: ${executor}`);
    continue;
  }
  if (!["apikey", "optional", "none"].includes(authType)) {
    skipped.set(provider, `auth: ${authType}`);
    continue;
  }
  if (hasUrlBuilder || hasOauth) {
    skipped.set(provider, hasOauth ? "oauth" : "urlBuilder");
    continue;
  }

  const baseUrl = normalizeBaseUrl(pickBaseUrl(src));
  if (!baseUrl) {
    skipped.set(provider, "no static /chat/completions endpoint");
    continue;
  }
  const headers = pickHeaders(src);
  if (headers === null) {
    skipped.set(provider, "headers cannot be resolved statically");
    continue;
  }

  providers.set(entry.id, {
    baseUrl,
    models: [...new Set(providerRows.map((row) => row.modelId))].sort(),
    freeTypes: [...new Set(providerRows.map((row) => row.freeType))].sort(),
    gates: [...new Set(providerRows.flatMap((row) => row.gates))].sort(),
    ...(Object.keys(headers).length ? { headers } : {}),
  });
}

if (providers.size === 0) throw new Error("No compatible providers parsed; refusing to retire the entire catalog.");

// --- snapshot diff -----------------------------------------------------------
const snapshotFile = path.join(outDir, "snapshot.json");
const previousSnapshot = fs.existsSync(snapshotFile) ? JSON.parse(readText(snapshotFile)) : null;
const previous = previousSnapshot?.providers || {};

const current = Object.fromEntries(
  [...providers.entries()].sort(([a], [b]) => a.localeCompare(b))
);
const retiredProviders = [...new Set([
  ...(previousSnapshot?.retiredProviders || []),
  ...Object.keys(previous),
])].filter((id) => !current[id]).sort();
const changed = JSON.stringify(current) !== JSON.stringify(previous) ||
  JSON.stringify(retiredProviders) !== JSON.stringify(previousSnapshot?.retiredProviders || []);
const addedProviders = [];
const removedProviders = [];
const changedProviders = [];

for (const [id, value] of Object.entries(current)) {
  const old = previous[id];
  if (!old) {
    addedProviders.push(id);
    continue;
  }
  const addedModels = value.models.filter((model) => !old.models.includes(model));
  const removedModels = old.models.filter((model) => !value.models.includes(model));
  if (JSON.stringify(old) !== JSON.stringify(value)) {
    changedProviders.push({ id, addedModels, removedModels });
  }
}
for (const id of Object.keys(previous)) {
  if (!current[id]) removedProviders.push(id);
}

// --- write outputs -----------------------------------------------------------
const source = changed ? {
  branch: process.env.OMNIROUTE_BRANCH || git(["rev-parse", "--abbrev-ref", "HEAD"]),
  commit: process.env.OMNIROUTE_COMMIT || git(["rev-parse", "--short", "HEAD"]),
  repo: process.env.OMNIROUTE_REPO || "cheaper-inference/OmniRoute",
} : previousSnapshot.source;
const { branch, commit, repo } = source;

const yaml = [
  "# Generated by .github/workflows/omniroute_free_tiers.yml — do not edit by hand.",
  `# Source: ${repo} ${branch} @ ${commit}`,
  `# ${providers.size} free-tier providers, ${[...providers.values()].reduce((n, p) => n + p.models.length, 0)} models.`,
  '# Providers marked "tos: avoid" by OmniRoute are excluded.',
  "# Add each provider's API key in the CLIProxyAPI Management Center.",
  "# Free-tier eligibility is not a spending limit; one-time-initial credits can expire or run out.",
  "# Meldport: keep wallet fallback disabled in both account and API key settings.",
  "api-keys:",
  "  openai-compatibility:",
];
for (const [id, value] of [...providers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  yaml.push(`    - name: ${JSON.stringify(id)}`);
  yaml.push(`      base-url: ${JSON.stringify(value.baseUrl)}`);
  yaml.push(`      prefix: ${JSON.stringify(id)}`);
  yaml.push("      keys: []");
  yaml.push(`      # Free types: ${value.freeTypes.join(", ")}; gates: ${value.gates.join(", ") || "none listed"}`);
  if (value.headers) {
    yaml.push("      headers:");
    for (const [name, headerValue] of Object.entries(value.headers)) {
      yaml.push(`        ${JSON.stringify(name)}: ${JSON.stringify(headerValue)}`);
    }
  }
  yaml.push("      models:");
  for (const model of value.models) {
    yaml.push(`        - name: ${JSON.stringify(model)}`);
  }
}
const yamlFile = path.join(outDir, "providers.yaml");
const yamlText = yaml.join("\n") + "\n";
if (!fs.existsSync(yamlFile) || readText(yamlFile) !== yamlText) {
  fs.writeFileSync(yamlFile, yamlText);
}

if (changed) {
  const snapshot = {
    source: { repo, branch, commit },
    generatedAt: new Date().toISOString(),
    providers: current,
    retiredProviders,
  };
  fs.writeFileSync(snapshotFile, JSON.stringify(snapshot, null, 2) + "\n");
}

const report = [
  "## OmniRoute free tiers → CLIProxyAPI",
  "",
  `- Source: \`${repo}\` \`${branch}\` @ \`${commit}\``,
  `- Eligible providers: **${providers.size}**, models: **${[...providers.values()].reduce((n, p) => n + p.models.length, 0)}**`,
  `- Skipped: ${skipped.size}`,
  "- Keys are left empty for manual setup. This catalog does not enforce free-tier spending limits.",
  "- One-time credits, card/Discord requirements and other gates remain account-specific.",
  "- Meldport requires wallet fallback to be disabled in account and API key settings.",
  "",
];
if (!changed) report.push("- No catalog changes.", "");
if (addedProviders.length) {
  report.push("### Added providers", ...addedProviders.map((id) => `- ${id}`), "");
}
if (removedProviders.length) {
  report.push("### Removed providers", ...removedProviders.map((id) => `- ${id}`), "");
}
if (changedProviders.length) {
  report.push("### Changed providers");
  for (const item of changedProviders) {
    const parts = [];
    if (item.addedModels.length) parts.push(`+${item.addedModels.join(", +")}`);
    if (item.removedModels.length) parts.push(`-${item.removedModels.join(", -")}`);
    report.push(`- ${item.id}: ${parts.join("; ") || "configuration or eligibility updated"}`);
  }
  report.push("");
}
if (skipped.size) {
  report.push("### Skipped", ... [...skipped.entries()].sort().map(([id, reason]) => `- ${id}: ${reason}`), "");
}
fs.writeFileSync(path.join(outDir, "report.md"), report.join("\n") + "\n");

console.log(`providers=${providers.size} models=${[...providers.values()].reduce((n, p) => n + p.models.length, 0)} skipped=${skipped.size}`);
