import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { agent, connect } from "../integrations/magpie-agent/darwin.agent.js";

test("Darwin exports the Magpie agent and its package icon", () => {
  const manifest = JSON.parse(readFileSync(
    new URL("../integrations/magpie-agent/package.json", import.meta.url), "utf8",
  ));
  assert.equal(manifest.magpie.agent, "./darwin.agent.js");
  assert.equal(manifest.magpie.icon, agent.icon);
  assert.match(agent.icon, /^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from(agent.icon.split(",")[1], "base64").toString("utf8");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 14 14">.*<\/svg>$/);

  const { icon, ...metadata } = agent;
  assert.deepEqual(metadata, {
    id: "darwin",
    name: "Darwin",
    bin: "darwin",
    dir: "~/Library/Application Support/darwin",
    config: "~/Library/Application Support/darwin/magpie-models.json",
    format: "json",
    startup: {
      config: "~/Library/Application Support/darwin/magpie-startup.json",
      format: "json",
      model: "defaultModel",
      keys: { defaultProvider: "magpie" },
    },
    effort: true,
    ua: ["darwin"],
    notice: "New Darwin sessions start on this model; /model in Darwin still switches. 新开的 Darwin 会话从这个模型开始；Darwin 里仍可用 /model 切换。",
    library: { skills: "~/.darwin/skills" },
  });
});

test("Darwin maps the gateway catalog to one Magpie provider", () => {
  const gateway = { v1: "http://localhost:1234/v1", key: "test-key" };
  const models = [
    {
      id: "reasoning-model",
      name: "Reasoning Model",
      native_endpoints: ["/v1/responses"],
      images: true,
      context: 4096,
      output: 8192,
      efforts: ["low", "high"],
    },
    {
      id: "text-model",
      native_endpoints: ["/v1/chat/completions"],
      context: 0,
      output: 0,
      efforts: [],
    },
    { id: "output-only", output: 768, efforts: ["none"] },
  ];

  assert.deepEqual(connect({ gateway, models }), {
    "providers.magpie": {
      name: "Magpie",
      baseUrl: gateway.v1,
      apiKey: gateway.key,
      api: "openai-completions",
      compat: { sendSessionAffinityHeaders: true },
      models: [
        {
          id: "reasoning-model",
          name: "Reasoning Model",
          input: ["text", "image"],
          reasoning: true,
          api: "openai-responses",
          compat: { supportsStrictMode: true },
          contextWindow: 4096,
          maxTokens: 4096,
          thinkingLevelMap: {
            off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null,
          },
        },
        {
          id: "text-model",
          name: "text-model",
          input: ["text"],
          reasoning: false,
        },
        {
          id: "output-only",
          name: "output-only",
          input: ["text"],
          reasoning: true,
          maxTokens: 768,
          thinkingLevelMap: {
            off: "none", minimal: null, low: null, medium: null, high: null, xhigh: null, max: null,
          },
        },
      ],
    },
  });
});

test("Darwin connects with an empty model catalog", () => {
  const gateway = { v1: "http://localhost:1234/v1", key: "test-key" };
  assert.deepEqual(connect({ gateway, models: [] })["providers.magpie"].models, []);
});
