import test from "node:test";
import assert from "node:assert/strict";

import type { ProviderConfigEntry } from "../src/config/types.js";
import type { RawDiscoveredModel } from "../src/discovery/types.js";
import { enrichProviderModels } from "../src/enrichment/merger.js";
import type { ModelsDevLookup } from "../src/enrichment/models-dev.js";
import { parseOpenAIModelsResponse } from "../src/discovery/openai-compat.js";

const provider: ProviderConfigEntry = {
  id: "local-llama",
  baseUrl: "http://127.0.0.1:8181/v1",
  apiKey: "dummy",
  api: "openai-completions" as ProviderConfigEntry["api"],
  authHeader: true,
  headers: {},
  discovery: {
    type: "llama-cpp",
    enabled: true,
    headers: {},
    timeoutMs: 1000,
    ttlMs: 60_000,
    includeDetails: false,
    allowModels: [],
    blockModels: [],
  },
  defaults: {},
  modelDefaults: {},
  source: "explicit",
};

const lookup = (entries: Array<[string, Record<string, unknown>]> = []): ModelsDevLookup =>
  new Map(
    entries.map(([id, metadata]) => [
      id,
      {
        id,
        ...metadata,
      } as never,
    ]),
  );

test("llama-swap: context window comes from meta.llamaswap.n_ctx, not the catalog", () => {
  const parsed = parseOpenAIModelsResponse(
    {
      object: "list",
      data: [
        {
          id: "inkling-2-mini",
          object: "model",
          owned_by: "llama-swap",
          meta: { llamaswap: { n_ctx: 262_144, aliases: ["inkling"], type: "model" } },
        },
      ],
    } as never,
    provider,
  );

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.defaults?.contextWindow, 262_144);
  // pi's own llama.cpp provider uses contextWindow for maxTokens as well; the
  // server clamps generation to the remaining context.
  assert.equal(parsed[0]?.defaults?.maxTokens, 262_144);
});

test("proxycache: top-level n_ctx is used and alias_of names the canonical model", () => {
  const parsed = parseOpenAIModelsResponse(
    {
      object: "list",
      data: [
        { id: "inkling-2-mini", object: "model", owned_by: "backend", n_ctx: 262_144 },
        { id: "inkling-2-mini-524k", object: "model", owned_by: "backend", n_ctx: 524_288 },
        { id: "inkling", object: "model", owned_by: "synthetic", n_ctx: 262_144, alias_of: "inkling-2-mini" },
      ],
    } as never,
    provider,
  );

  const byId = new Map(parsed.map((model) => [model.id, model]));
  assert.equal(byId.get("inkling-2-mini")?.defaults?.contextWindow, 262_144);
  assert.equal(byId.get("inkling-2-mini-524k")?.defaults?.contextWindow, 524_288);
  assert.equal(byId.get("inkling")?.defaults?.contextWindow, 262_144);
  assert.equal(byId.get("inkling")?.aliasOf, "inkling-2-mini");
});

test("proxycache: synthetic aliases without alias_of fall back to the smallest prefix match", () => {
  const parsed = parseOpenAIModelsResponse(
    {
      object: "list",
      data: [
        { id: "ornith-1.5-9b", object: "model", owned_by: "backend", n_ctx: 138_496 },
        { id: "ornith-1.5-35b-a3b", object: "model", owned_by: "backend", n_ctx: 262_144 },
        { id: "ornith", object: "model", owned_by: "synthetic", n_ctx: 138_496 },
      ],
    } as never,
    provider,
  );

  const alias = parsed.find((model) => model.id === "ornith");
  // deterministic: the alias advertises the smallest context it can serve
  assert.equal(alias?.aliasOf, "ornith-1.5-9b");
});

test("generic endpoints: max_model_len sets context but not maxTokens", () => {
  const parsed = parseOpenAIModelsResponse(
    {
      object: "list",
      data: [{ id: "remote-model", object: "model", owned_by: "custom-vendor", max_model_len: 32_768 }],
    } as never,
    provider,
  );

  assert.equal(parsed[0]?.defaults?.contextWindow, 32_768);
  assert.equal(parsed[0]?.defaults?.maxTokens, undefined);
});

test("endpoint context beats a catalog entry with the same model id", () => {
  const enriched = enrichProviderModels(
    provider,
    [
      {
        id: "deepseek-v4-flash",
        ownedBy: "backend",
        defaults: { contextWindow: 262_144, maxTokens: 262_144 },
      } satisfies RawDiscoveredModel,
    ],
    lookup([["deepseek-v4-flash", { contextWindow: 1_000_000, maxTokens: 64_000 }]]),
  );

  assert.equal(enriched[0]?.contextWindow, 262_144);
  assert.equal(enriched[0]?.maxTokens, 262_144);
});

test("aliases inherit the canonical model's enriched metadata", () => {
  const enriched = enrichProviderModels(
    {
      ...provider,
      modelDefaults: {
        "inkling-2-mini": {
          reasoning: true,
          input: ["text", "image"],
          thinkingLevelMap: { low: "low", high: "high" },
          compat: { thinkingFormat: "openai" },
        },
      },
    },
    [
      {
        id: "inkling-2-mini",
        ownedBy: "backend",
        defaults: { contextWindow: 262_144, maxTokens: 262_144 },
      },
      {
        id: "inkling",
        ownedBy: "synthetic",
        aliasOf: "inkling-2-mini",
        defaults: { contextWindow: 262_144, maxTokens: 262_144 },
      },
    ],
    lookup([["inkling", { contextWindow: 1_048_576, reasoning: false, maxTokens: 262_144 }]]),
  );

  const canonical = enriched.find((model) => model.id === "inkling-2-mini");
  const alias = enriched.find((model) => model.id === "inkling");
  assert.ok(canonical);
  assert.ok(alias);
  // The catalog's 1M figure for the hosted "inkling" id must not leak through.
  assert.equal(alias.contextWindow, 262_144);
  assert.equal(alias.maxTokens, canonical.maxTokens);
  assert.equal(alias.reasoning, canonical.reasoning);
  assert.deepEqual(alias.input, canonical.input);
  assert.deepEqual(alias.thinkingLevelMap, canonical.thinkingLevelMap);
  assert.deepEqual(alias.compat, canonical.compat);
  assert.equal(alias.id, "inkling");
  assert.equal(alias.capabilityProvenance?.contextWindow, "aliasOf:inkling-2-mini");
});
