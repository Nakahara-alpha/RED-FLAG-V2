// Providers. NEXUS can run on Gemini (multi-key, native function-calling) or
// Claude (Anthropic Messages API, native tool use). Groq is used ONLY for
// Whisper voice-note transcription. Keys from env only.
import { GLOBAL, getConfig, setConfig } from '../db/queries.js';

const GROQ_MODEL = 'llama-3.3-70b-versatile';
const GROQ_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';
const GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

// ── provider selection ───────────────────────────────────────────────────────
// Stored in the bot's config table so `.aimodel` survives restarts. On a fresh
// install we auto-pick Claude when an Anthropic key is present, otherwise Gemini.
export const AI_PROVIDERS = ['gemini', 'claude'];
export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5';
export const CLAUDE_MODELS = Object.freeze({
  haiku: { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  sonnet: { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  opus: { id: 'claude-opus-5-5', label: 'Opus 5.5' },
});
const CLAUDE_ALIASES = new Map();
for (const [name, model] of Object.entries(CLAUDE_MODELS)) {
  CLAUDE_ALIASES.set(name, model.id);
  CLAUDE_ALIASES.set(`${name} 5.5`, model.id);
  CLAUDE_ALIASES.set(`${name}-5.5`, model.id);
  CLAUDE_ALIASES.set(`${name}_5.5`, model.id);
  CLAUDE_ALIASES.set(model.id, model.id);
  CLAUDE_ALIASES.set(model.id.replaceAll('-', '.').replace('claude.', 'claude-'), model.id);
  CLAUDE_ALIASES.set(model.id.replaceAll('-', ' '), model.id);
}

function normalizeProvider(value) {
  const v = String(value || '').trim().toLowerCase();
  return AI_PROVIDERS.includes(v) ? v : null;
}

/** Resolve a friendly Claude model name or full API id; null when unknown. */
export function lookupClaudeModel(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  if (CLAUDE_ALIASES.has(raw)) return CLAUDE_ALIASES.get(raw);
  if (/^claude-[a-z0-9][a-z0-9.-]*$/i.test(raw)) return raw;
  return null;
}

export function claudeModelLabel(id) {
  const found = Object.values(CLAUDE_MODELS).find(m => m.id === id);
  return found?.label || id || 'Claude';
}

function anthropicKey() {
  return String(process.env.ANTHROPIC_API_KEY || '').trim();
}
function claudeReady() { return anthropicKey().length > 0; }
export { claudeReady };

export function currentProvider() {
  const saved = normalizeProvider(getConfig(GLOBAL, 'ai_provider', ''));
  if (saved) return saved;
  const env = normalizeProvider(process.env.AI_PROVIDER);
  if (env) return env;
  // No explicit choice: use Claude if its key is configured, else Gemini.
  return anthropicKey() ? 'claude' : 'gemini';
}

export function currentClaudeModel() {
  return lookupClaudeModel(getConfig(GLOBAL, 'ai_claude_model', ''))
    || lookupClaudeModel(process.env.CLAUDE_MODEL)
    || DEFAULT_CLAUDE_MODEL;
}

export function setAiProvider(value) {
  const provider = normalizeProvider(value);
  if (!provider) return null;
  setConfig(GLOBAL, 'ai_provider', provider);
  return provider;
}

export function setClaudeModel(value) {
  const model = lookupClaudeModel(value);
  if (!model) return null;
  setConfig(GLOBAL, 'ai_claude_model', model);
  return model;
}

export function providerLabel(provider = currentProvider()) {
  return provider === 'claude' ? 'Claude' : 'Gemini';
}

export function providerReady(provider = currentProvider()) {
  return provider === 'claude' ? claudeReady() : geminiKeys().length > 0;
}

export function aiReady() { return providerReady(); }

export function providerNoKeyMessage(provider = currentProvider()) {
  return provider === 'claude'
    ? '🤖 No Claude key configured. Add ANTHROPIC_API_KEY (console.anthropic.com) to config.env, then restart.'
    : '🤖 No AI key configured. Add GEMINI_API_KEY (aistudio.google.com — supports several comma-separated) to config.env and restart.';
}

export function aiStatus() {
  const provider = currentProvider();
  const model = provider === 'claude' ? currentClaudeModel() : (process.env.GEMINI_MODEL || GEMINI_MODEL);
  return {
    provider,
    providerLabel: providerLabel(provider),
    model,
    modelLabel: provider === 'claude' ? claudeModelLabel(model) : model,
    ready: providerReady(provider),
    claudeReady: claudeReady(),
    geminiReady: geminiKeys().length > 0,
  };
}

// Every network call is bounded: a stalled connection must THROW (not hang) so
// the provider-fallback chain can move on. Without this, a hung socket never
// rejects and the command replies never arrive.
const AI_TIMEOUT_MS = (parseInt(process.env.AI_TIMEOUT_MS, 10) || 30000);

export class AiUnavailableError extends Error {}

function groqKey() { return process.env.GROQ_API_KEY; }

// Gemini supports MULTIPLE keys — comma-separated in GEMINI_API_KEY and/or
// GEMINI_API_KEYS. We round-robin which key leads and, if one fails (quota/rate/
// auth), fall through to the next; only when ALL keys fail does Gemini fail.
function geminiKeys() {
  const raw = `${process.env.GEMINI_API_KEY || ''},${process.env.GEMINI_API_KEYS || ''}`;
  return [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))];
}
let _gemIdx = 0;
// Per-key 429 cooldown: when a key hits a rate/quota limit we park it for ~60s so
// NEXUS's next calls don't keep hammering an exhausted key (which wastes requests
// and slows every turn). Spreads real load onto keys that still have headroom.
const _gemCooldownUntil = new Map();
const GEM_COOLDOWN_MS = 60_000;

// Generic OpenAI-compatible chat completion — used by Groq (Whisper aside, Groq
// chat is a legacy text fallback kept available but unused by NEXUS).
async function openAiChat(url, key, messages, { model, maxTokens = 1024, label = 'ai' } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'red-flag-bot/2.0',
    },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0.6 }),
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${label} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const content = j.choices?.[0]?.message?.content?.trim();
  // Treat an empty/filtered completion as a failure so the next provider runs,
  // rather than returning '' and showing the user a blank reply.
  if (!content) throw new Error(`${label}: empty response`);
  return content;
}

async function groqChat(messages, { model = GROQ_MODEL, maxTokens = 1024 } = {}) {
  const key = groqKey();
  if (!key) throw new AiUnavailableError('no groq key');
  return openAiChat(GROQ_URL, key, messages, { model, maxTokens, label: 'groq' });
}

// Keep Gemini FAST: minimise "thinking" on models that support it. Gemini 3.x
// uses thinkingLevel ("low"/"high"). Set GEMINI_THINKING=high to let it deliberate,
// or =off to omit the field. If a model rejects it the request auto-retries
// without it, so a wrong value never takes AI down — it just runs normally.
function thinkingConfig() {
  const v = (process.env.GEMINI_THINKING || 'low').trim().toLowerCase();
  if (!v || v === 'off' || v === 'none') return null;
  return { thinkingLevel: v === 'high' ? 'high' : 'low' };
}

const GEMINI_URL = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

// One POST. Throws on HTTP error, tagging .status/.body so callers can decide
// whether to retry (e.g. drop thinkingConfig) or move to the next key.
async function geminiFetch(model, key, body, timeoutMs) {
  const res = await fetch(GEMINI_URL(model), {
    method: 'POST',
    // Key in a header, not the query string — URLs leak into proxy/access logs.
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200);
    const err = new Error(`gemini ${res.status}: ${text}`);
    err.status = res.status; err.body = text;
    throw err;
  }
  return res.json();
}

async function geminiGenerate(parts, { model = GEMINI_MODEL } = {}) {
  const content = await geminiRequest({ contents: [{ role: 'user', parts }] }, { model });
  const text = (content.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('gemini: empty response');
  return text;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// 5xx = Google overloaded → retry the SAME key briefly. 429 (rate limit/quota) is
// deliberately NOT here: on a rate-limit we rotate straight to the next key rather
// than hammering the exhausted one — that's what spreads load across your keys.
const GEMINI_TRANSIENT = new Set([500, 502, 503, 504]);

// Multi-key, thinking-minimised request returning the model's `content` object.
// Per key: retry 5xx overloads a couple times; drop thinkingConfig if a model
// rejects it; on 429/other, rotate to the next key. Advances _gemIdx so load
// spreads evenly even within a single NEXUS turn's multiple calls.
async function geminiRequest(base, { model = GEMINI_MODEL, timeoutMs = AI_TIMEOUT_MS } = {}) {
  const keys = geminiKeys();
  if (!keys.length) throw new AiUnavailableError('no gemini key');
  // Prefer keys not currently in 429 cooldown; if every key is cooling, try them all.
  const now = Date.now();
  let pool = keys.filter(k => (_gemCooldownUntil.get(k) || 0) <= now);
  if (!pool.length) pool = keys;
  const tc = thinkingConfig();
  const variants = tc
    ? [{ ...base, generationConfig: { ...(base.generationConfig || {}), thinkingConfig: tc } }, base]
    : [base];
  let lastErr;
  for (let n = 0; n < pool.length; n++) {
    const key = pool[(_gemIdx + n) % pool.length];
    let v = 0, tries = 0;
    while (v < variants.length) {
      try {
        const j = await geminiFetch(model, key, variants[v], timeoutMs);
        const content = j.candidates?.[0]?.content;
        if (!content) { lastErr = new Error('gemini: no content'); break; }
        _gemIdx = (_gemIdx + n + 1) % pool.length;
        return content;
      } catch (e) {
        lastErr = e;
        if (v === 0 && variants.length > 1 && e.status === 400 &&
            /think|generationConfig|Unknown name|Invalid JSON/i.test(e.body || e.message || '')) {
          v = 1; tries = 0; continue;                      // same key, drop thinkingConfig
        }
        if (GEMINI_TRANSIENT.has(e.status) && tries++ < 2) { await sleep(500 * tries); continue; }
        if (e.status === 429) _gemCooldownUntil.set(key, Date.now() + GEM_COOLDOWN_MS); // park ~60s
        break;                                             // 429 / other → next key
      }
    }
  }
  throw lastErr || new Error('gemini: all keys failed');
}

export function geminiReady() { return geminiKeys().length > 0; }

/**
 * Raw Gemini generateContent that supports function-calling and returns the
 * model's `content` object ({ role, parts }) — parts may contain `functionCall`.
 * Used by the NEXUS agent loop. Multi-key with rotation, like geminiGenerate.
 * `tools` is Gemini's shape: [{ functionDeclarations: [...] }].
 */
export async function geminiComplete(contents, { tools, toolConfig, systemInstruction, model = GEMINI_MODEL, timeoutMs = AI_TIMEOUT_MS } = {}) {
  const base = { contents };
  if (tools) base.tools = tools;
  if (tools && toolConfig) base.toolConfig = toolConfig;
  if (systemInstruction) base.systemInstruction = { parts: [{ text: systemInstruction }] };
  return geminiRequest(base, { model, timeoutMs });
}

// ── Claude / Anthropic Messages API ─────────────────────────────────────────
const CLAUDE_URL = 'https://api.anthropic.com/v1/messages';
const CLAUDE_API_VERSION = '2023-06-01';
const CLAUDE_MAX_TOKENS = Math.max(1024, parseInt(process.env.CLAUDE_MAX_TOKENS, 10) || 8192);
export const CLAUDE_TIMEOUT_MS = Math.max(30000, parseInt(process.env.CLAUDE_TIMEOUT_MS, 10) || 90000);
const CLAUDE_EFFORT = (() => {
  const v = String(process.env.CLAUDE_EFFORT || 'medium').trim().toLowerCase();
  return ['low', 'medium', 'high', 'xhigh', 'max'].includes(v) ? v : 'medium';
})();
const CLAUDE_TRANSIENT = new Set([429, 500, 502, 503, 504, 529]);

/**
 * One Claude Messages API request. No SDK dependency: the bot ships with plain
 * fetch, so a missing package can never take NEXUS down. Retries transient
 * overload/rate limits, and drops `output_config` if the account/model rejects it.
 */
async function claudeRequest(body, { timeoutMs = CLAUDE_TIMEOUT_MS } = {}) {
  const key = anthropicKey();
  if (!key) throw new AiUnavailableError('no claude key');
  let current = body;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch(CLAUDE_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': CLAUDE_API_VERSION,
          'user-agent': 'red-flag-bot/2.0',
        },
        body: JSON.stringify(current),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      lastErr = new Error(`claude: ${e.name === 'TimeoutError' ? 'request timed out' : e.message}`);
      // A timed-out call already burned the whole budget — retry it once, not twice.
      if (attempt < (e.name === 'TimeoutError' ? 1 : 2)) { await sleep(500 * (attempt + 1)); continue; }
      throw lastErr;
    }
    if (res.ok) return res.json();
    const text = (await res.text()).slice(0, 500);
    const err = new Error(`claude ${res.status}: ${text}`);
    err.status = res.status;
    err.body = text;
    lastErr = err;
    // Older/alternate accounts may not accept the top-level effort field. Retry
    // the same request without it instead of taking NEXUS down.
    if (res.status === 400 && current.output_config && /output_config|effort/i.test(text)) {
      current = { ...current };
      delete current.output_config;
      continue;
    }
    if (CLAUDE_TRANSIENT.has(res.status) && attempt < 2) {
      await sleep(500 * (attempt + 1));
      continue;
    }
    throw err;
  }
  throw lastErr || new Error('claude: request failed');
}

/**
 * Native Claude chat/tool completion. `messages` is Anthropic's content-block
 * format; `tools` is [{ name, description, input_schema }].
 */
export async function claudeComplete(messages, {
  tools,
  toolChoice,
  system,
  model,
  maxTokens = CLAUDE_MAX_TOKENS,
  timeoutMs = CLAUDE_TIMEOUT_MS,
} = {}) {
  const body = {
    model: lookupClaudeModel(model) || currentClaudeModel(),
    max_tokens: Math.max(256, Number(maxTokens) || CLAUDE_MAX_TOKENS),
    messages,
    output_config: { effort: CLAUDE_EFFORT },
  };
  if (system) body.system = String(system);
  if (tools?.length) body.tools = tools;
  if (tools?.length && toolChoice) body.tool_choice = toolChoice;
  const j = await claudeRequest(body, { timeoutMs });
  if (!Array.isArray(j.content) || !j.content.length) throw new Error('claude: empty response');
  return j;
}

async function claudeText(messages, opts = {}) {
  const j = await claudeComplete(messages, opts);
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('').trim();
  if (!text) throw new Error('claude: empty response');
  return text;
}

function claudeUserBlocks(prompt, extra = []) {
  return [
    { type: 'text', text: String(prompt || '') },
    ...extra,
  ].filter(b => b.type !== 'text' || b.text);
}

// ── plain chat / vision / PDF ────────────────────────────────────────────────
const NO_KEYS_MSG =
  '🤖 No AI key configured. Add GEMINI_API_KEY (aistudio.google.com — supports several comma-separated) to config.env and restart.';

// Try providers in order. If EVERY provider was merely unconfigured (no key),
// surface the "add a key" message; if at least one had a key but failed, report
// a transient-failure message and log the details.
async function runChain(label, providers, failMsg) {
  const errs = [];
  let allUnavailable = true;
  for (const p of providers) {
    try {
      return await p();
    } catch (e) {
      errs.push(e);
      if (!(e instanceof AiUnavailableError)) allUnavailable = false;
    }
  }
  if (allUnavailable) throw new Error(NO_KEYS_MSG);
  console.error(`[RF] ${label} failed:`, errs.map(e => e.message).join(' | '));
  throw new Error(failMsg);
}

/** General text prompt on the currently selected provider. */
export async function aiChat(prompt, system = null) {
  const provider = currentProvider();
  if (provider === 'claude') {
    if (!claudeReady()) throw new Error(providerNoKeyMessage('claude'));
    try {
      return await claudeText(
        [{ role: 'user', content: claudeUserBlocks(prompt) }],
        { maxTokens: 4096, system },
      );
    } catch (e) {
      console.error('[RF] aiChat (Claude) failed:', e.message);
      throw new Error('🤖 Claude request failed — check your Anthropic key/credits and try again shortly.');
    }
  }
  const geminiParts = [{ text: system ? `${system}\n\n${prompt}` : prompt }];
  return runChain('aiChat', [
    () => geminiGenerate(geminiParts),
  ], '🤖 AI request failed — Gemini may be down or rate-limited. Try again shortly.');
}

/** OCR / describe an image, on the selected provider. */
export async function aiVision(buffer, mimeType, prompt) {
  const provider = currentProvider();
  if (provider === 'claude') {
    if (!claudeReady()) throw new Error(providerNoKeyMessage('claude'));
    const mime = mimeType || 'image/jpeg';
    const blocks = claudeUserBlocks(prompt, [{
      type: 'image',
      source: {
        type: 'base64',
        media_type: mime,
        data: buffer.toString('base64'),
      },
    }]);
    try {
      return await claudeText([{ role: 'user', content: blocks }], { maxTokens: 4096 });
    } catch (e) {
      console.error('[RF] aiVision (Claude) failed:', e.message);
      throw new Error('🤖 Vision request failed. Try again shortly.');
    }
  }
  const b64 = buffer.toString('base64');
  return runChain('aiVision', [
    () => geminiGenerate([{ text: prompt }, { inline_data: { mime_type: mimeType, data: b64 } }]),
  ], '🤖 Vision request failed. Try again shortly.');
}

/** Summarize a PDF, on the selected provider. */
export async function aiPdf(buffer, prompt) {
  const provider = currentProvider();
  if (provider === 'claude') {
    if (!claudeReady()) throw new Error(providerNoKeyMessage('claude') + ' (PDF summaries need the Anthropic key.)');
    const blocks = claudeUserBlocks(prompt, [{
      type: 'document',
      source: {
        type: 'base64',
        media_type: 'application/pdf',
        data: buffer.toString('base64'),
      },
    }]);
    try {
      return await claudeText([{ role: 'user', content: blocks }], { maxTokens: 4096 });
    } catch (e) {
      console.error('[RF] aiPdf (Claude) failed:', e.message);
      throw new Error('🤖 Could not read that PDF. It may be too large.');
    }
  }
  try {
    return await geminiGenerate([
      { text: prompt },
      { inline_data: { mime_type: 'application/pdf', data: buffer.toString('base64') } },
    ]);
  } catch (e) {
    if (e instanceof AiUnavailableError) throw new Error(NO_KEYS_MSG + ' (PDF summaries need the Gemini key.)');
    console.error('[RF] aiPdf failed:', e.message);
    throw new Error('🤖 Could not read that PDF. It may be too large.');
  }
}

/** Voice note → text via Groq Whisper. */
export async function transcribeAudio(buffer, mimeType = 'audio/ogg') {
  const key = groqKey();
  if (!key) throw new Error('🎙️ Transcription needs GROQ_API_KEY in config.env (free at console.groq.com).');
  const form = new FormData();
  const mime = String(mimeType).split(';')[0].trim().toLowerCase();
  const extensions = { 'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'audio/flac': 'flac' };
  form.append('file', new Blob([buffer], { type: mime }), `audio.${extensions[mime] || 'ogg'}`);
  form.append('model', GROQ_WHISPER_MODEL);
  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(Math.max(AI_TIMEOUT_MS, 60000)),
  });
  if (!res.ok) {
    console.error('[RF] transcribe failed: HTTP', res.status);
    const message = res.status === 401 || res.status === 403
      ? '🎙️ Groq rejected the API key. Check GROQ_API_KEY and restart the bot.'
      : res.status === 429 ? '🎙️ The transcription limit was reached. Try again later.'
        : '🎙️ Transcription failed — the audio format may be unsupported or the service is busy.';
    const error = new Error(message);
    error.transcriptionMessage = message;
    throw error;
  }
  const j = await res.json();
  return typeof j.text === 'string' ? j.text.trim() : '';
}
