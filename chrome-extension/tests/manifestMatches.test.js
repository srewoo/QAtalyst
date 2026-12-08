/**
 * The Jira panel must load on every URL Jira Cloud opens a ticket at. Jira's
 * newer URLs put the issue under /jira/browse/KEY, and opening a ticket from
 * another Jira page is an in-app navigation, so the script has to be present on
 * any /jira/ page to catch it (content.js watches the URL and injects the panel).
 * Only /browse/* was matched, so the panel never appeared on /jira/browse/RE-12025.
 */
const manifest = require('../manifest.json');

function matches(pattern, url) {
  const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return re.test(url);
}
const panel = manifest.content_scripts.find(cs => cs.js.includes('content.js'));
const loads = (url) => panel.matches.some(p => matches(p, url));

describe('Jira panel content-script matches', () => {
  it('loads on the classic and the newer Jira ticket URLs', () => {
    expect(loads('https://acme.atlassian.net/browse/RE-12025')).toBe(true);
    expect(loads('https://acme.atlassian.net/jira/browse/RE-12025')).toBe(true);
  });
  it('loads on other Jira pages so an in-app navigation to a ticket is caught', () => {
    expect(loads('https://acme.atlassian.net/jira/for-you')).toBe(true);
    expect(loads('https://acme.atlassian.net/jira/software/projects/RE/boards/1')).toBe(true);
  });
  it('does not load on Confluence', () => {
    expect(loads('https://acme.atlassian.net/wiki/spaces/X/pages/1')).toBe(false);
  });
});
