const crypto = require("crypto");

const CATALOG_VERSION = 3;

const BUILTIN_PROVIDERS = Object.freeze([
  { id: "openai", name: "OpenAI", protocol: "openai-responses", baseUrl: "https://api.openai.com/v1", auth: "bearer" },
  { id: "anthropic", name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1", auth: "x-api-key" },
  { id: "gemini", name: "Google Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", auth: "query" },
  { id: "deepseek", name: "DeepSeek", protocol: "openai-chat", baseUrl: "https://api.deepseek.com/v1", auth: "bearer" },
  { id: "agnes", name: "Agnes AI（免费API）", protocol: "openai-chat", baseUrl: "https://apihub.agnes-ai.com/v1", auth: "bearer", defaultModel: "agnes-3.0-flash" },
  { id: "sensenova", name: "商汤日日新（公测额度）", protocol: "openai-chat", baseUrl: "https://token.sensenova.cn/v1", auth: "bearer", defaultModel: "deepseek-v4-flash" },
  { id: "qwen", name: "通义千问", protocol: "openai-chat", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", auth: "bearer" },
  { id: "zhipu", name: "智谱 AI", protocol: "openai-chat", baseUrl: "https://open.bigmodel.cn/api/paas/v4", auth: "bearer" },
  { id: "kimi", name: "Kimi", protocol: "openai-chat", baseUrl: "https://api.moonshot.cn/v1", auth: "bearer" },
  { id: "minimax", name: "MiniMax", protocol: "openai-chat", baseUrl: "https://api.minimax.chat/v1", auth: "bearer" },
  { id: "doubao", name: "豆包", protocol: "openai-chat", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", auth: "bearer" },
  { id: "openrouter", name: "OpenRouter", protocol: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", auth: "bearer" },
  { id: "siliconflow", name: "硅基流动", protocol: "openai-chat", baseUrl: "https://api.siliconflow.cn/v1", auth: "bearer" },
  { id: "groq", name: "Groq", protocol: "openai-chat", baseUrl: "https://api.groq.com/openai/v1", auth: "bearer" },
  { id: "mistral", name: "Mistral", protocol: "openai-chat", baseUrl: "https://api.mistral.ai/v1", auth: "bearer" },
  { id: "xai", name: "xAI", protocol: "openai-chat", baseUrl: "https://api.x.ai/v1", auth: "bearer" },
  { id: "azure", name: "Azure OpenAI", protocol: "azure-openai", baseUrl: "", auth: "api-key" },
  { id: "ollama", name: "Ollama", protocol: "ollama", baseUrl: "http://127.0.0.1:11434", auth: "none" },
  { id: "lmstudio", name: "LM Studio", protocol: "openai-chat", baseUrl: "http://127.0.0.1:1234/v1", auth: "none" }
]);

const BUILTIN_MODELS = Object.freeze([
  { providerId: "openai", modelId: "gpt-5.2", name: "GPT-5.2", capabilities: ["text", "vision", "pdf", "tools", "reasoning", "streaming"], source: "catalog" },
  { providerId: "anthropic", modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", capabilities: ["text", "vision", "pdf", "tools", "reasoning", "streaming"], source: "catalog" },
  { providerId: "gemini", modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", capabilities: ["text", "vision", "pdf", "tools", "reasoning", "streaming"], source: "catalog" },
  { providerId: "deepseek", modelId: "deepseek-chat", name: "DeepSeek Chat", capabilities: ["text", "tools", "streaming"], source: "catalog" },
  { providerId: "agnes", modelId: "agnes-3.0-flash", name: "Agnes 3.0 Flash", capabilities: ["text", "streaming"], source: "catalog" },
  { providerId: "sensenova", modelId: "deepseek-v4-flash", name: "DeepSeek V4 Flash", capabilities: ["text", "reasoning", "streaming"], source: "catalog" },
  { providerId: "sensenova", modelId: "glm-5.2", name: "GLM 5.2", capabilities: ["text", "reasoning", "streaming"], source: "catalog" }
]);

function catalogSnapshot() {
  return {
    version: CATALOG_VERSION,
    providers: BUILTIN_PROVIDERS.map((item) => ({ ...item })),
    models: BUILTIN_MODELS.map((item) => ({ ...item, capabilities: [...item.capabilities] }))
  };
}

function verifySignedCatalog(catalogBytes, signatureBytes, publicKeyPem) {
  if (!publicKeyPem || !String(publicKeyPem).trim()) return false;
  try {
    return crypto.verify(null, Buffer.from(catalogBytes), publicKeyPem, Buffer.from(signatureBytes));
  } catch (_error) {
    return false;
  }
}

module.exports = {
  CATALOG_VERSION,
  BUILTIN_PROVIDERS,
  BUILTIN_MODELS,
  catalogSnapshot,
  verifySignedCatalog
};
