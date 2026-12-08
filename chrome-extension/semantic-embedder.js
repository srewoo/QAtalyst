/**
 * semantic-embedder.js — provider embeddings for relevance (plan 2.5).
 *
 * embeddings.js is an offline feature-hash: it matches words and synonyms, not
 * meaning, so a relevant test worded differently from the ticket can be rejected
 * as off-topic. When the user's provider has an embeddings API, this embeds the
 * ticket once and each candidate batch once, and the gate uses the cosine to
 * RESCUE a borderline relevance rejection. It never admits a test the lexical
 * check scored far below the threshold, and it never rejects anything itself.
 *
 * Supported: OpenAI (and OpenAI-compatible base URLs), Gemini, Ollama. Claude
 * has no embeddings API and Bedrock needs SigV4 signing, so those keep the
 * offline embedding. Off by default: the similarity threshold must be calibrated
 * against the labelled eval set before it is trusted (IMPROVEMENT_PLAN Phase 0).
 *
 * API shapes checked against current provider docs (2026-12): OpenAI
 * POST /embeddings → data[].embedding; Gemini :batchEmbedContents →
 * embeddings[].values; Ollama POST /api/embed → embeddings[][].
 */
(function () {

const BATCH = 64;
const TIMEOUT_MS = 20000;
const DEFAULT_MODEL = { openai: 'text-embedding-3-small', gemini: 'gemini-embedding-2', ollama: 'embeddinggemma' };

function cosine(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function requestFor(provider, settings, model, texts) {
  if (provider === 'openai') {
    const base = String(settings.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    return { url: `${base}/embeddings`, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
      body: { model, input: texts }, read: (j) => (j.data || []).sort((x, y) => x.index - y.index).map(d => d.embedding) };
  }
  if (provider === 'gemini') {
    return { url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.apiKey },
      body: { requests: texts.map(text => ({ model: `models/${model}`, content: { parts: [{ text }] } })) },
      read: (j) => (j.embeddings || []).map(e => e.values) };
  }
  const base = String(settings.ollamaBaseUrl || 'http://localhost:11434').replace(/\/+$/, '');
  return { url: `${base}/api/embed`, headers: { 'Content-Type': 'application/json' },
    body: { model, input: texts }, read: (j) => j.embeddings || [] };
}

/**
 * @returns {null | { provider, model, embed(texts: string[]): Promise<number[][]> }}
 */
function createEmbedder(settings = {}, { fetchImpl = (typeof fetch === 'function' ? fetch : null) } = {}) {
  if (!settings.enableProviderEmbeddings || !fetchImpl) return null;
  const provider = settings.llmProvider;
  if (!DEFAULT_MODEL[provider]) return null;
  if (provider !== 'ollama' && !settings.apiKey) return null;
  const model = settings.embeddingModel || DEFAULT_MODEL[provider];
  const cache = new Map();

  async function embed(texts) {
    const clean = texts.map(t => String(t || ' ').slice(0, 6000));
    const missing = [...new Set(clean.filter(t => !cache.has(t)))];
    for (let i = 0; i < missing.length; i += BATCH) {
      const chunk = missing.slice(i, i + BATCH);
      const req = requestFor(provider, settings, model, chunk);
      const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(TIMEOUT_MS) : undefined;
      const resp = await fetchImpl(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal });
      if (!resp.ok) throw new Error(`${provider} embeddings returned HTTP ${resp.status}`);
      const vecs = req.read(await resp.json());
      if (vecs.length !== chunk.length || vecs.some(v => !Array.isArray(v) || !v.length)) throw new Error(`${provider} embeddings returned an unexpected shape`);
      chunk.forEach((t, j) => cache.set(t, vecs[j]));
    }
    return clean.map(t => cache.get(t));
  }
  return { provider, model, embed };
}

const api = { createEmbedder, cosine, requestFor, DEFAULT_MODEL };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.SemanticEmbedder = api;
})();
