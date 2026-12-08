/**
 * ESLint config (IMPROVEMENT_PLAN 0.5).
 *
 * The extension's scripts are not modules: the service worker importScripts()
 * them into one shared global scope, and content scripts share another. So a
 * name defined at the top level of one file is a legitimate global in the
 * others. Rather than switching `no-undef` off (it is the rule that catches
 * typos), the shared globals are computed here from every script's top-level
 * declarations and `self.X = …` publications, so the list cannot drift.
 */
const fs = require('fs');
const path = require('path');

const EXT = path.join(__dirname, 'chrome-extension');
const DECL = [
  // Column 0, or 2 spaces: content-utils/content-format define their helpers
  // as two-space-indented top-level functions shared across content scripts.
  /^ {0,2}(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
  /^class\s+([A-Za-z_$][\w$]*)/gm,
  /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*var\s+([A-Za-z_$][\w$]*)\s*=/gm,
  /\b(?:self|window|globalThis)\.([A-Za-z_$][\w$]*)\s*=(?!=)/g,
  /Object\.assign\(\s*(?:self|window)\s*,\s*\{([^}]*)\}/g
];

function sharedGlobals() {
  const names = new Set();
  for (const f of fs.readdirSync(EXT)) {
    if (!f.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(EXT, f), 'utf8');
    for (const re of DECL) {
      for (const m of src.matchAll(re)) {
        if (re.source.startsWith('Object')) m[1].split(',').map(s => s.trim().split(':')[0].trim()).filter(Boolean).forEach(n => names.add(n));
        else names.add(m[1]);
      }
    }
  }
  return Object.fromEntries([...names].map(n => [n, 'writable']));
}

module.exports = {
  root: true,
  env: { browser: true, es2022: true, webextensions: true, worker: true },
  parserOptions: { ecmaVersion: 2022, sourceType: 'script' },
  extends: 'eslint:recommended',
  globals: { ...sharedGlobals(), module: 'writable', require: 'readonly', ServiceWorkerGlobalScope: 'readonly' },
  rules: {
    // Each file re-declares the shared globals it defines; that is not a clash.
    'no-redeclare': ['error', { builtinGlobals: false }],
    // Unused catch bindings and `_`-prefixed parameters are deliberate.
    'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
    'no-empty': ['error', { allowEmptyCatch: true }],
    // Pre-existing style findings: reported, not blocking, until cleaned up.
    'no-useless-escape': 'warn',
    'no-inner-declarations': 'warn',
    'no-constant-condition': ['warn', { checkLoops: false }],
    'no-control-regex': 'warn',
    'no-prototype-builtins': 'warn',
    'no-regex-spaces': 'warn'
  },
  overrides: [
    {
      files: ['chrome-extension/tests/**/*.js', 'vitest.config.mjs'],
      env: { node: true },
      // A few test files use ESM `import`; require() still parses as a call.
      parserOptions: { sourceType: 'module' },
      globals: { describe: 'readonly', it: 'readonly', test: 'readonly', expect: 'readonly', vi: 'readonly',
        beforeEach: 'readonly', afterEach: 'readonly', beforeAll: 'readonly', afterAll: 'readonly' }
    },
    {
      files: ['chrome-extension/eval/**/*.js', 'chrome-extension/e2e/**/*.js', 'scripts/**/*.js', '.eslintrc.js'],
      env: { node: true }
    }
  ]
};
