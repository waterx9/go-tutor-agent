const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('../db/schema');

const CONFIG_PATH = path.join(DATA_DIR, 'llm_config.json');

const DEFAULT_LLM_CONFIG = {
  apiKey: '',
  baseUrl: 'https://api.openai.com/v1',
  fastModel: 'gpt-4o-mini',
  renderModel: 'gpt-4o-mini',
  sparringLlmMode: 'key_moves' // 'key_moves' | 'every_move' | 'off'
};

function loadLlmConfig() {
  let fileCfg = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {
    fileCfg = {};
  }

  return {
    apiKey: process.env.LLM_API_KEY || fileCfg.apiKey || DEFAULT_LLM_CONFIG.apiKey,
    baseUrl: process.env.LLM_BASE_URL || fileCfg.baseUrl || DEFAULT_LLM_CONFIG.baseUrl,
    fastModel: process.env.LLM_FAST_MODEL || fileCfg.fastModel || DEFAULT_LLM_CONFIG.fastModel,
    renderModel: process.env.LLM_RENDER_MODEL || fileCfg.renderModel || DEFAULT_LLM_CONFIG.renderModel,
    sparringLlmMode: fileCfg.sparringLlmMode || DEFAULT_LLM_CONFIG.sparringLlmMode
  };
}

function saveLlmConfig(patch = {}) {
  const current = loadLlmConfig();
  const next = {
    ...current,
    ...(patch.apiKey !== undefined ? { apiKey: String(patch.apiKey).trim() } : {}),
    ...(patch.baseUrl !== undefined && String(patch.baseUrl).trim()
      ? { baseUrl: String(patch.baseUrl).trim() }
      : {}),
    ...(patch.fastModel !== undefined && String(patch.fastModel).trim()
      ? { fastModel: String(patch.fastModel).trim() }
      : {}),
    ...(patch.renderModel !== undefined && String(patch.renderModel).trim()
      ? { renderModel: String(patch.renderModel).trim() }
      : {}),
    ...(patch.sparringLlmMode !== undefined ? { sparringLlmMode: patch.sparringLlmMode } : {})
  };

  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/**
 * Robust JSON extraction from LLM text (handles raw JSON or ```json ... ``` fenced blocks)
 */
function parseJsonFromLlmText(rawText) {
  const s = String(rawText || '').trim();
  if (!s) throw new Error('Empty LLM response');
  try {
    return JSON.parse(s);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
    if (fenced) {
      return JSON.parse(fenced[1].trim());
    }
    const firstBrace = s.indexOf('{');
    const lastBrace = s.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(s.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Failed to parse JSON from LLM output');
  }
}

/**
 * OpenAI-compatible Chat Completions JSON caller.
 * Supports OpenAI, DeepSeek, DashScope (Qwen), Zhipu, OpenRouter, Gemini OpenAI endpoint, etc.
 * Automatically retries without `response_format` if a provider returns HTTP 400 on JSON mode.
 */
async function callLlmJson({
  llmConfig,
  modelKind = 'render', // 'fast' | 'render'
  systemPrompt,
  userPayload,
  temperature = 0.25,
  timeoutMs = 28000
}) {
  if (!llmConfig || !llmConfig.apiKey) {
    throw new Error('LLM API key not configured');
  }

  // Test hook support for deterministic mock injection in unit tests
  if (typeof llmConfig._mockCall === 'function') {
    return llmConfig._mockCall({ modelKind, systemPrompt, userPayload, temperature });
  }

  const baseUrl = (llmConfig.baseUrl || DEFAULT_LLM_CONFIG.baseUrl).replace(/\/$/, '');
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const model = modelKind === 'fast'
    ? (llmConfig.fastModel || DEFAULT_LLM_CONFIG.fastModel)
    : (llmConfig.renderModel || DEFAULT_LLM_CONFIG.renderModel);

  const userContent = typeof userPayload === 'string' ? userPayload : JSON.stringify(userPayload);

  const makeRequest = async (useResponseFormat) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = {
        model,
        temperature,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent }
        ]
      };
      if (useResponseFormat) {
        body.response_format = { type: 'json_object' };
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${llmConfig.apiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await makeRequest(true);
  if (res.status === 400) {
    // Some OpenAI-compatible providers/models reject response_format=json_object
    res = await makeRequest(false);
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 180)}`);
  }

  const data = await res.json();
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  return parseJsonFromLlmText(content);
}

async function testLlmConnectivity(llmConfig) {
  const start = Date.now();
  const parsed = await callLlmJson({
    llmConfig,
    modelKind: 'render',
    systemPrompt: '只输出严格JSON：{"status":"ok","reply":"已连通"}',
    userPayload: 'ping',
    temperature: 0,
    timeoutMs: 12000
  });
  return {
    ok: true,
    latency_ms: Date.now() - start,
    model: llmConfig.renderModel,
    sample: parsed
  };
}

module.exports = {
  loadLlmConfig,
  saveLlmConfig,
  callLlmJson,
  parseJsonFromLlmText,
  testLlmConnectivity,
  DEFAULT_LLM_CONFIG
};
