/**
 * code-links.js — find the code changes a ticket points at.
 *
 * Reads GitHub pull requests, commits and compare views, and GitLab merge
 * requests, commits and compare views, from every place a ticket can carry a URL
 * (description, acceptance criteria, comments, Jira web links, development
 * panel). GitLab URLs are recognised on any host by their `/-/` marker; GitHub
 * URLs on github.com and on any GitHub Enterprise host the user configured.
 *
 * Branch and file links are reported as unsupported: a branch is not a change,
 * and guessing its base would make regression scope up.
 *
 * Pure: strings in, plain objects out.
 */
(function () {

const MAX_LINKS = 10;
const URL_RE = /https?:\/\/[^\s<>"'`)\]|]+/g;
const SHA = '[0-9a-f]{7,40}';

const trimUrl = (u) => String(u).replace(/[.,;:!?]+$/, '');

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}

/** One URL → a change reference, an unsupported reference, or null. */
function parseGitUrl(url, { githubHosts = [] } = {}) {
  const clean = trimUrl(url);
  let u;
  try { u = new URL(clean); } catch (_) { return null; }
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '');
  const origin = `${u.protocol}//${u.host}`;

  // GitLab: /group/sub/project/-/merge_requests/12, /-/commit/<sha>, /-/compare/a...b
  const gl = path.match(/^\/(.+?)\/-\/(merge_requests|commit|commits|compare|tree|blob)\/(.+)$/);
  if (gl) {
    const [, project, kind, rest] = gl;
    const base = { host: 'gitlab', origin, project, url: clean };
    if (kind === 'merge_requests') {
      const m = rest.match(/^(\d+)/);
      return m ? { ...base, kind: 'mr', id: m[1] } : null;
    }
    if (kind === 'commit') {
      const m = rest.match(new RegExp(`^(${SHA})`, 'i'));
      return m ? { ...base, kind: 'commit', id: m[1] } : null;
    }
    if (kind === 'compare') {
      const m = decodeURIComponent(rest).match(/^(.+?)\.{2,3}(.+)$/);
      return m ? { ...base, kind: 'compare', base: m[1], head: m[2], id: `${m[1]}...${m[2]}` } : null;
    }
    return { ...base, kind: 'unsupported', reason: `${kind} links do not identify a change` };
  }

  // GitHub: /owner/repo/pull/12, /commit/<sha>, /compare/a...b
  const isGithub = host === 'github.com' || githubHosts.map(h => String(h).toLowerCase()).includes(host);
  if (!isGithub) return null;
  const gh = path.match(/^\/([\w.-]+)\/([\w.-]+)\/(pull|commit|compare|tree|blob)\/(.+)$/);
  if (!gh) return null;
  const [, owner, repo, kind, rest] = gh;
  const base = { host: 'github', origin, owner, repo, project: `${owner}/${repo}`, url: clean };
  if (kind === 'pull') {
    const m = rest.match(/^(\d+)/);
    return m ? { ...base, kind: 'pr', id: m[1] } : null;
  }
  if (kind === 'commit') {
    const m = rest.match(new RegExp(`^(${SHA})`, 'i'));
    return m ? { ...base, kind: 'commit', id: m[1] } : null;
  }
  if (kind === 'compare') {
    const m = decodeURIComponent(rest).match(/^(.+?)\.{2,3}(.+)$/);
    return m ? { ...base, kind: 'compare', base: m[1], head: m[2], id: `${m[1]}...${m[2]}` } : null;
  }
  return { ...base, kind: 'unsupported', reason: `${kind} links do not identify a change` };
}

/** Every text field of a ticket that can carry a URL. */
function ticketTexts(ticketData) {
  const t = ticketData || {};
  const out = [t.description, t.acceptanceCriteria, t.acceptance_criteria];
  for (const c of Array.isArray(t.comments) ? t.comments : []) out.push(c && (c.text || c.body));
  for (const r of Array.isArray(t.remoteLinks) ? t.remoteLinks : []) out.push(r && (r.url || (r.object && r.object.url)));
  for (const p of Array.isArray(t.devPullRequests) ? t.devPullRequests : []) out.push(p && p.url);
  return out.filter(v => typeof v === 'string' && v);
}

/**
 * All distinct change references in a ticket, capped.
 * @returns {{ changes: object[], unsupported: object[] }}
 */
function extractGitLinks(ticketData, opts = {}) {
  const seen = new Set();
  const changes = [];
  const unsupported = [];
  for (const text of ticketTexts(ticketData)) {
    for (const m of text.matchAll(URL_RE)) {
      const ref = parseGitUrl(m[0], opts);
      if (!ref) continue;
      const key = `${ref.host}|${hostOf(ref.url)}|${ref.project}|${ref.kind}|${ref.id || ref.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (ref.kind === 'unsupported') unsupported.push(ref);
      else if (changes.length < MAX_LINKS) changes.push(ref);
    }
  }
  return { changes, unsupported };
}

const api = { parseGitUrl, extractGitLinks, ticketTexts, MAX_LINKS };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.CodeLinks = api;
})();
