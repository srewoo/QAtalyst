/**
 * code-diff-analysis.js — what a code change actually touched, read from its diff.
 *
 * Input is the changed-file list GitHub and GitLab return (path, status, counts,
 * unified-diff `patch`). Output is the facts regression testing needs:
 *   endpoints  — HTTP routes added, removed or modified (server routes and client calls)
 *   symbols    — functions, methods and classes whose code changed
 *   uiText     — labels, test ids and visible text added, removed or renamed
 *   limits     — numeric limits whose value changed (max, min, timeout, size…)
 * plus deterministic obligations for the ones a test can observe directly.
 *
 * A diff is IMPLEMENTATION evidence: it says what changed, never what should
 * happen. Obligations are phrased as "keeps working" / "is verified at", and the
 * ticket remains the authority on intended behaviour.
 *
 * ponytail: regex reading of common frameworks (Express/Koa/Fastify, NestJS,
 * Spring, Flask/FastAPI, Go net/http/gin/echo, axios/fetch). No AST; an exotic
 * router is simply not seen, never guessed.
 *
 * Pure: plain objects in, plain objects out.
 */
(function () {

const MAX_PATCH_CHARS = 200000;
const LIMIT_WORDS = 'max|min|limit|timeout|length|size|count|threshold|retries|retry|ttl|quota|cap|expiry|expires';

const ROUTE_PATTERNS = [
  { re: /(?:^|[\s@.(])(?:app|router|api|server|bp|blueprint|routes?|r|e|g)\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]*)['"`]/gi, m: 1, p: 2 },
  { re: /@(Get|Post|Put|Patch|Delete)(?:Mapping)?\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*['"]([^'"]*)['"]/g, m: 1, p: 2 },
  { re: /@\w+\.route\(\s*['"]([^'"]+)['"](?:[^)]*methods\s*=\s*\[\s*['"](\w+)['"])?/g, p: 1, m: 2, def: 'GET' },
  { re: /\bHandleFunc\(\s*"([^"]+)"/g, p: 1, def: 'ANY' },
  { re: /\.(GET|POST|PUT|PATCH|DELETE)\(\s*"([^"]+)"/g, m: 1, p: 2 },
  { re: /\baxios\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/gi, m: 1, p: 2, client: true },
  { re: /\bfetch\(\s*['"`](\/[^'"`]+)['"`]/g, p: 1, def: 'ANY', client: true }
];

const DECL_RES = [
  /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:public|private|protected|internal)\s+(?:static\s+)?(?:async\s+)?(?:[\w<>[\],?]+\s+)?([A-Za-z_]\w*)\s*\(/,
  /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/
];
const NOT_SYMBOL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else',
  'constructor', 'super', 'new', 'typeof', 'await', 'with', 'describe', 'it', 'test']);

const UI_ATTR_RE = /\b(data-testid|data-test-id|data-test|data-qa|aria-label|placeholder|title|label|alt)\s*=\s*\{?\s*["'`]([^"'`{}\n]{1,60})["'`]/gi;
const JSX_TEXT_RE = />\s*([A-Za-z][^<>{}\n]{1,50}?)\s*</g;
const LOCALE_LINE_RE = /^\s*["']?([\w.-]+)["']?\s*[:=]\s*["']([^"'\n]{1,80})["']\s*,?\s*$/;
const LIMIT_RE = new RegExp(`\\b((?:[A-Za-z_$][\\w$]*?)?(?:${LIMIT_WORDS})[\\w$]*)\\s*[:=]\\s*['"]?(-?\\d+(?:\\.\\d+)?)`, 'gi');

const isTestPath = (p) => /(^|\/)(tests?|spec|specs|__tests__|e2e)\//i.test(p) || /\.(test|spec)\.\w+$/i.test(p);
const isLocalePath = (p) => /(^|\/)(locales?|i18n|lang|translations?|messages)(\/|\.)/i.test(p) && /\.(json|ya?ml|properties)$/i.test(p);
const isMarkupPath = (p) => /\.(jsx|tsx|vue|svelte|html|hbs|erb|cshtml)$/i.test(p);

function classifyFile(p) {
  if (isTestPath(p)) return 'test';
  if (/\.(md|rst|txt|adoc)$/i.test(p) || /(^|\/)docs?\//i.test(p)) return 'docs';
  if (isLocalePath(p)) return 'i18n';
  if (/\.(css|scss|sass|less|styl)$/i.test(p)) return 'style';
  if (isMarkupPath(p) || /(^|\/)(components?|pages?|views?|screens?|templates?)\//i.test(p)) return 'ui';
  if (/(^|\/)(routes?|controllers?|handlers?|api|endpoints?|resolvers?)\//i.test(p) || /\.(proto|graphql|gql)$/i.test(p)) return 'api';
  if (/(^|\/)(migrations?|schemas?|models?|entities?)\//i.test(p) || /\.sql$/i.test(p)) return 'data';
  if (/\.(ya?ml|toml|ini|env|conf)$/i.test(p) || /config/i.test(p)) return 'config';
  return 'logic';
}

/** Unified diff → hunks of { context, removed[], added[], pairs[[removed, added]] }. */
function parsePatch(patch) {
  const hunks = [];
  let cur = null, rm = [], add = [];
  const flush = () => {
    if (!cur) return;
    for (let i = 0; i < Math.min(rm.length, add.length); i++) cur.pairs.push([rm[i], add[i]]);
    rm = []; add = [];
  };
  for (const line of String(patch || '').slice(0, MAX_PATCH_CHARS).split('\n')) {
    const h = line.match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@ ?(.*)$/);
    if (h) { flush(); cur = { context: h[1] || '', removed: [], added: [], pairs: [] }; hunks.push(cur); continue; }
    if (!cur) continue;
    if (line[0] === '-') { if (add.length) flush(); cur.removed.push(line.slice(1)); rm.push(line.slice(1)); }
    else if (line[0] === '+') { cur.added.push(line.slice(1)); add.push(line.slice(1)); }
    else flush();
  }
  flush();
  return hunks;
}

function normPath(p) {
  let s = String(p || '').split('?')[0].replace(/\$\{[^}]*\}/g, ':param').replace(/\/+/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  return s.length > 1 ? s.replace(/\/$/, '') : s;
}

function routesIn(text) {
  const out = [];
  for (const pat of ROUTE_PATTERNS) {
    for (const m of String(text).matchAll(pat.re)) {
      const method = String((pat.m && m[pat.m]) || pat.def || 'ANY').toUpperCase();
      out.push({ method, path: normPath(m[pat.p]), client: !!pat.client });
    }
  }
  return out;
}

function symbolsIn(line) {
  for (const re of DECL_RES) {
    const m = String(line).match(re);
    if (m && m[1] && !NOT_SYMBOL.has(m[1])) return m[1];
  }
  return null;
}

/** UI strings in one line, keyed so a removed/added pair can be recognised as a rename. */
function uiValuesIn(line, path) {
  const out = [];
  if (isLocalePath(path)) {
    const m = String(line).match(LOCALE_LINE_RE);
    if (m) out.push({ key: `i18n:${m[1]}`, attr: 'text', value: m[2].trim() });
    return out;
  }
  for (const m of String(line).matchAll(UI_ATTR_RE)) out.push({ key: m[1].toLowerCase(), attr: m[1].toLowerCase(), value: m[2].trim() });
  if (isMarkupPath(path)) {
    for (const m of String(line).matchAll(JSX_TEXT_RE)) out.push({ key: 'text', attr: 'text', value: m[1].trim() });
  }
  return out.filter(v => v.value.length > 1);
}

function limitsIn(line) {
  const out = new Map();
  for (const m of String(line).matchAll(LIMIT_RE)) out.set(m[1], Number(m[2]));
  return out;
}

/** Merge a fact keyed by `key`, upgrading added+removed into modified. */
function mark(map, key, fact, change) {
  const prev = map.get(key);
  if (!prev) { map.set(key, { ...fact, change }); return; }
  if (prev.change !== change) prev.change = 'modified';
}

/**
 * @param {Array<{path, status, additions, deletions, patch}>} files
 * @returns {{files, endpoints, symbols, uiText, limits, testsTouched}}
 */
function analyzeChange(files) {
  const endpoints = new Map(), symbols = new Map(), ui = new Map(), limits = [];
  const fileFacts = [];
  for (const f of files || []) {
    const path = f.path || f.filename || f.new_path || '';
    if (!path) continue;
    const kind = classifyFile(path);
    fileFacts.push({ path, kind, status: f.status || 'modified', additions: f.additions ?? null, deletions: f.deletions ?? null });
    if (kind === 'test' || kind === 'docs') continue;

    for (const h of parsePatch(f.patch || f.diff)) {
      for (const r of routesIn(h.context)) mark(endpoints, `${r.method} ${r.path}`, { ...r, file: path }, 'modified');
      const ctxSym = symbolsIn(h.context);
      if (ctxSym) mark(symbols, `${path}#${ctxSym}`, { name: ctxSym, file: path }, 'modified');

      for (const [side, lines] of [['removed', h.removed], ['added', h.added]]) {
        for (const line of lines) {
          for (const r of routesIn(line)) mark(endpoints, `${r.method} ${r.path}`, { ...r, file: path }, side);
          const s = symbolsIn(line);
          if (s) mark(symbols, `${path}#${s}`, { name: s, file: path }, side);
          for (const v of uiValuesIn(line, path)) mark(ui, `${v.attr}|${v.value}`, { ...v, file: path }, side);
        }
      }
      for (const [before, after] of h.pairs) {
        const a = uiValuesIn(before, path), b = uiValuesIn(after, path);
        for (const old of a) {
          const neu = b.find(x => x.key === old.key && x.value !== old.value);
          if (neu) ui.set(`rename|${old.value}|${neu.value}`, { attr: old.attr, value: neu.value, from: old.value, change: 'renamed', file: path });
        }
        const la = limitsIn(before), lb = limitsIn(after);
        for (const [name, from] of la) {
          if (lb.has(name) && lb.get(name) !== from) limits.push({ name, from, to: lb.get(name), file: path });
        }
      }
    }
  }
  return {
    files: fileFacts,
    endpoints: [...endpoints.values()],
    symbols: [...symbols.values()],
    uiText: [...ui.values()],
    limits,
    testsTouched: fileFacts.filter(f => f.kind === 'test').length
  };
}

/** Obligations a test can observe directly: endpoints, limits, renamed labels. */
function deterministicObligations(a, { max = 12 } = {}) {
  const out = [];
  const push = (text, kind, ref) => out.push({ text, kind, ref, source: 'code', trust: 'implementation' });
  const server = (a.endpoints || []).filter(e => !e.client);
  const order = { removed: 0, modified: 1, added: 2 };
  for (const e of server.sort((x, y) => order[x.change] - order[y.change]).slice(0, 6)) {
    const ep = `${e.method === 'ANY' ? '' : e.method + ' '}${e.path}`;
    if (e.change === 'removed') push(`Regression: flows that used ${ep} must keep working now that the endpoint is removed or moved`, 'regression', e.file);
    else if (e.change === 'modified') push(`Regression: ${ep} must keep its existing behaviour for current callers after this change`, 'regression', e.file);
    else push(`New endpoint ${ep} must accept valid requests and reject invalid ones`, 'new_behaviour', e.file);
  }
  for (const l of (a.limits || []).slice(0, 4)) {
    const n = l.name;
    if (/max|limit|cap|quota/i.test(n)) push(`Boundary: ${n} changed from ${l.from} to ${l.to}, so the value ${l.to} must be accepted and a value above ${l.to} must be rejected`, 'boundary', l.file);
    else if (/min/i.test(n)) push(`Boundary: ${n} changed from ${l.from} to ${l.to}, so the value ${l.to} must be accepted and a value below ${l.to} must be rejected`, 'boundary', l.file);
    else push(`Boundary: behaviour that depends on ${n} must be verified at its new value ${l.to} (was ${l.from})`, 'boundary', l.file);
  }
  for (const u of (a.uiText || []).filter(x => x.change === 'renamed').slice(0, 4)) {
    push(`Regression: the UI shows "${u.value}" where it showed "${u.from}", and flows that used "${u.from}" must still complete`, 'regression', u.file);
  }
  return out.slice(0, max);
}

/** Compact, prompt-sized description of the change. */
function summarizeChange(a, { maxChars = 3000 } = {}) {
  const lines = [];
  const files = [...(a.files || [])].sort((x, y) => ((y.additions || 0) + (y.deletions || 0)) - ((x.additions || 0) + (x.deletions || 0)));
  lines.push(`CHANGED FILES (${files.length}):`);
  files.slice(0, 25).forEach(f => lines.push(`- ${f.path} [${f.kind}, ${f.status}${f.additions != null ? `, +${f.additions}/-${f.deletions}` : ''}]`));
  if ((a.endpoints || []).length) {
    lines.push('ENDPOINTS TOUCHED:');
    a.endpoints.slice(0, 15).forEach(e => lines.push(`- ${e.method} ${e.path} (${e.change}${e.client ? ', called from the UI' : ''})`));
  }
  if ((a.symbols || []).length) {
    lines.push('FUNCTIONS / CLASSES CHANGED:');
    a.symbols.slice(0, 15).forEach(s => lines.push(`- ${s.name} in ${s.file} (${s.change})`));
  }
  const ui = (a.uiText || []).filter(u => u.change !== 'removed');
  if (ui.length) {
    lines.push('UI TEXT:');
    ui.slice(0, 12).forEach(u => lines.push(u.change === 'renamed' ? `- "${u.from}" renamed to "${u.value}"` : `- ${u.attr} "${u.value}" (${u.change})`));
  }
  if ((a.limits || []).length) {
    lines.push('LIMITS CHANGED:');
    a.limits.slice(0, 8).forEach(l => lines.push(`- ${l.name}: ${l.from} → ${l.to} (${l.file})`));
  }
  const text = lines.join('\n');
  return text.length > maxChars ? text.slice(0, maxChars) + '\n…' : text;
}

/** Names a test may cite because the change introduces them (for grounding). */
function groundingVocabText(a) {
  const parts = [];
  for (const u of a.uiText || []) if (u.change !== 'removed' && u.value.length <= 40) parts.push(`"${u.value}"`);
  for (const e of a.endpoints || []) if (e.change !== 'removed') parts.push(`\`${e.method} ${e.path}\``);
  return parts.join(' ');
}

const api = { analyzeChange, parsePatch, routesIn, classifyFile, deterministicObligations, summarizeChange, groundingVocabText };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.CodeDiffAnalysis = api;
})();
