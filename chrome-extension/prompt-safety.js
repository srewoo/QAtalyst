/**
 * prompt-safety.js — keep untrusted text inside its delimiter (plan 2.6).
 *
 * Prompts wrap ticket, app, diff and suite text in tags (<ticket_data>…) and
 * tell the model that what is inside is data. Text containing "</ticket_data>"
 * would end that block early and whatever followed would read as instructions.
 * This rewrites the angle brackets of our own delimiter tags inside untrusted
 * text to look-alike characters, so it can no longer open or close a block.
 * Everything else (HTML in a ticket, generics in a diff) is left untouched.
 *
 * Structural separation only, as in JiraShastra's untrusted-prompt-data: it
 * stops delimiter forgery, not every prompt-injection technique.
 */
(function () {

const TAGS = ['ticket_data', 'ticket_title', 'app_data', 'code_change', 'suite', 'untrusted', 'tests', 'criteria'];
const TAG_RE = new RegExp(`<\\s*(/?)\\s*(${TAGS.join('|')})\\s*>`, 'gi');

/** Disable our delimiter tags inside untrusted text. */
function neutralizeDelimiters(text) {
  if (text == null) return '';
  return String(text).replace(TAG_RE, (_, slash, name) => `‹${slash}${name}›`);
}

/** `<tag>\n…\n</tag>` with the body neutralised. */
function wrapUntrusted(tag, body) {
  return `<${tag}>\n${neutralizeDelimiters(body)}\n</${tag}>`;
}

const api = { neutralizeDelimiters, wrapUntrusted, TAGS };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.PromptSafety = api;
if (typeof window !== 'undefined') window.PromptSafety = api;
})();
