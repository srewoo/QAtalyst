/**
 * worker-sandbox.js — the SHIPPED service worker, booted in Node with real fetch.
 *
 * Loads background.js (and everything it importScripts) into one sandbox with a
 * mocked chrome.* and the real network, exactly as the unit tests do with a
 * mocked network. The eval then calls the same handler the Jira panel calls,
 * so every gate, reviewer and coverage step that ships is what gets measured —
 * not a re-implementation that could drift from it.
 *
 * Every provider call is counted (calls, duration, tokens from the provider's
 * own usage field), so a run reports what it cost.
 */
const path = require('path');
require('fake-indexeddb/auto');
const { Window } = require('happy-dom');
const { loadScripts } = require(path.join(__dirname, '..', '..', 'tests', 'helpers', 'load-global.js'));
const { createChromeMock } = require(path.join(__dirname, '..', '..', 'tests', 'helpers', 'chrome-mock.js'));

const PROVIDER_HOSTS = ['api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com', 'bedrock', 'localhost:11434'];

/** Token usage from a provider response body, whatever its shape. */
function usageOf(body) {
  if (!body || typeof body !== 'object') return { input: 0, output: 0 };
  const u = body.usage || body.usageMetadata || {};
  return {
    input: u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount ?? 0,
    output: u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? 0
  };
}

const fs = require('fs');
const EXT = path.join(__dirname, '..', '..');

/** chrome-extension:// URLs (config.json and the like) are served from the extension folder. */
function localResponse(url) {
  const file = path.join(EXT, path.basename(new URL(url).pathname));
  const body = file.startsWith(EXT) && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function meteredFetch(meter, extraHosts = []) {
  const hosts = [...PROVIDER_HOSTS, ...extraHosts];
  return async (url, init) => {
    if (!/^https?:/i.test(String(url))) return localResponse(String(url));
    const started = Date.now();
    const resp = await fetch(url, init);
    if (hosts.some(h => String(url).includes(h))) {
      meter.calls++;
      meter.ms += Date.now() - started;
      try {
        const u = usageOf(await resp.clone().json());
        meter.inputTokens += u.input;
        meter.outputTokens += u.output;
      } catch (_) { /* streamed or non-JSON: counted as a call only */ }
    }
    return resp;
  };
}

/**
 * @param {object} [storage] chrome.storage contents (feature switches; never keys)
 * @returns {{ generate(data): Promise<object>, meter, ctx }}
 */
/** Worker logging is verbose; keep warnings and errors only, unless EVAL_VERBOSE=1. */
const quietConsole = () => (process.env.EVAL_VERBOSE === '1' ? console
  : { ...console, log() {}, info() {}, debug() {}, warn() {}, group() {}, groupEnd() {}, groupCollapsed() {}, table() {} });

function bootWorker(storage = {}, { providerHosts = [] } = {}) {
  const meter = { calls: 0, ms: 0, inputTokens: 0, outputTokens: 0 };
  const chrome = createChromeMock(storage);
  const window = new Window({ url: 'https://eval.local/' });
  const { ctx } = loadScripts(['background.js'], {
    chrome, window, fetch: meteredFetch(meter, providerHosts),
    extraGlobals: { indexedDB: global.indexedDB, IDBKeyRange: global.IDBKeyRange, console: quietConsole() }
  });
  // The worker resolves chrome.runtime.getURL('config.json') at boot; nothing else needs a page.
  return {
    meter, ctx,
    generate: (data) => chrome.__dispatch({ action: 'generateTestCasesAgentic', data })
  };
}

module.exports = { bootWorker, usageOf, meteredFetch };
