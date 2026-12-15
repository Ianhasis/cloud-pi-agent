import path from "node:path";
import fs from "node:fs/promises";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../config.js";

export interface ModelCatalogItem {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  configured: boolean;
}

const FEATURED_PROVIDERS = new Set([
  "custom-openai",
  "amazon-bedrock",
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "deepseek",
  "groq",
  "xai",
  "mistral",
]);

export async function createConfiguredModelRuntime(config: AppConfig): Promise<ModelRuntime> {
  const runtimeDir = path.join(config.dataDir, "pi-runtime");
  await fs.mkdir(runtimeDir, { recursive: true });

  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(runtimeDir, "auth.json"),
    modelsPath: path.join(runtimeDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  // Register optional custom OpenAI-compatible provider (Ollama / vLLM / LiteLLM / DeepSeek / OneAPI)
  if (config.customOpenAI) {
    modelRuntime.registerProvider("custom-openai", {
      name: "Custom OpenAI-Compatible",
      baseUrl: config.customOpenAI.baseUrl,
      apiKey: config.customOpenAI.apiKey,
      api: "openai-completions",
      models: [
        {
          id: config.customOpenAI.modelId,
          name: config.customOpenAI.modelName,
          api: "openai-completions",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 16384,
        },
      ],
    });
  }

  // Forward common env API keys into runtime if set
  const envKeyMap: Array<[string, string | undefined]> = [
    ["anthropic", process.env.ANTHROPIC_API_KEY],
    ["openai", process.env.OPENAI_API_KEY],
    ["google", process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY],
    ["openrouter", process.env.OPENROUTER_API_KEY],
    ["deepseek", process.env.DEEPSEEK_API_KEY],
    ["groq", process.env.GROQ_API_KEY],
    ["xai", process.env.XAI_API_KEY],
    ["mistral", process.env.MISTRAL_API_KEY],
    ["amazon-bedrock", process.env.AWS_BEARER_TOKEN_BEDROCK],
  ];

  for (const [provider, key] of envKeyMap) {
    if (key && key.trim()) {
      try {
        await modelRuntime.setRuntimeApiKey(provider, key.trim());
      } catch {
        // Provider might not exist in built-in catalog; ignore gracefully
      }
    }
  }

  return modelRuntime;
}

function hasBedrockAwsEnv(): boolean {
  return Boolean(
    process.env.AWS_BEARER_TOKEN_BEDROCK ||
      process.env.AWS_PROFILE ||
      (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) ||
      process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      process.env.AWS_WEB_IDENTITY_TOKEN_FILE,
  );
}

export function listCatalogModels(modelRuntime: ModelRuntime, config: AppConfig): ModelCatalogItem[] {
  const allModels = modelRuntime.getModels();
  const items: ModelCatalogItem[] = [];
  const bedrockEnvReady = hasBedrockAwsEnv();

  for (const m of allModels) {
    const configured =
      modelRuntime.hasConfiguredAuth(m.provider) ||
      (m.provider === "amazon-bedrock" && bedrockEnvReady);
    if (!configured && !FEATURED_PROVIDERS.has(m.provider)) {
      continue;
    }
    items.push({
      provider: m.provider,
      id: m.id,
      name: m.name || m.id,
      reasoning: Boolean(m.reasoning),
      contextWindow: m.contextWindow || 0,
      configured,
    });
  }

  // Sort: configured providers first, then default provider/model, then alphabetically
  items.sort((a, b) => {
    const aIsDefault = a.provider === config.defaultProvider && a.id === config.defaultModel ? 1 : 0;
    const bIsDefault = b.provider === config.defaultProvider && b.id === config.defaultModel ? 1 : 0;
    if (aIsDefault !== bIsDefault) return bIsDefault - aIsDefault;
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
    return a.id.localeCompare(b.id);
  });

  // Cap unconfigured catalog size per provider to keep UI snappy while showing Bedrock/Google/Anthropic/OpenAI
  const configuredItems = items.filter((i) => i.configured);
  const perProviderUnconfigured = new Map<string, number>();
  const unconfiguredItems: ModelCatalogItem[] = [];
  for (const item of items) {
    if (item.configured) continue;
    const count = perProviderUnconfigured.get(item.provider) || 0;
    if (count >= 6) continue;
    perProviderUnconfigured.set(item.provider, count + 1);
    unconfiguredItems.push(item);
  }
  return [...configuredItems, ...unconfiguredItems];
}

export function resolveModelOrFallback(
  modelRuntime: ModelRuntime,
  config: AppConfig,
  provider?: string,
  modelId?: string,
): Model<Api> | undefined {
  const targetProvider = provider || config.defaultProvider;
  const targetModel = modelId || config.defaultModel;

  const exact = modelRuntime.getModel(targetProvider, targetModel);
  if (exact) return exact;

  // Fallback to first configured model if available
  const available = modelRuntime.getAvailableSnapshot();
  if (available.length > 0) return available[0];

  // Fallback to first model in default provider, then any model
  const providerModels = modelRuntime.getModels(targetProvider);
  if (providerModels.length > 0) return providerModels[0];

  return modelRuntime.getModels()[0];
}
