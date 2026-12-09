/* In-app updates: new versions are published as GitHub releases (tag v1.2.3 with the APK attached). */
(function (g) {
  'use strict';
  var DEFAULT_REPO = 'sanjoyingti/pocketmasterai-261114-1340';

  /** "1.10.0" vs "v1.9.2" -> 1 / 0 / -1 */
  function compare(a, b) {
    var x = String(a || '').replace(/^v/i, '').split(/[.\-+]/), y = String(b || '').replace(/^v/i, '').split(/[.\-+]/);
    for (var i = 0; i < Math.max(x.length, y.length, 3); i++) {
      var p = parseInt(x[i] || '0', 10) || 0, q = parseInt(y[i] || '0', 10) || 0;
      if (p !== q) return p > q ? 1 : -1;
    }
    return 0;
  }
  function cleanRepo(r) {
    r = String(r || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
    return /^[\w.-]+\/[\w.-]+$/.test(r) ? r : '';
  }
  /** GitHub release JSON -> {version, notes, url, size, name, page, date} or null (no APK). */
  function parseRelease(rel) {
    if (!rel || rel.draft || rel.prerelease) return null;
    // the repo can hold other apps' releases too: only Tone AI APKs count
    var apk = (rel.assets || []).filter(function (a) { return /ToneAI.*\.apk$/i.test(a.name); })[0];
    if (!apk) return null;
    return { version: String(rel.tag_name || rel.name || '').replace(/^v/i, ''), notes: String(rel.body || '').trim().slice(0, 3000),
      url: apk.browser_download_url, size: apk.size || 0, name: apk.name, page: rel.html_url, date: rel.published_at };
  }
  /** -> {status:'newer'|'current'|'none', release, current} */
  async function check(http, repo, current) {
    repo = cleanRepo(repo) || DEFAULT_REPO;
    var r = await http({ url: 'https://api.github.com/repos/' + repo + '/releases?per_page=30', headers: { accept: 'application/vnd.github+json', 'user-agent': 'PocketMasterToneAI' }, timeout: 20000 });
    if (r.status === 404) return { status: 'none', current: current };
    if (r.status === 403 || r.status === 429) throw new Error('GitHub is busy (rate limit). Try again in a few minutes.');
    if (r.status !== 200) throw new Error('Could not check for updates (' + r.status + ').');
    var list = JSON.parse(r.text), rel = null;
    (Array.isArray(list) ? list : [list]).forEach(function (x) {
      var p = parseRelease(x);
      if (p && /^\d+(\.\d+)*$/.test(p.version) && (!rel || compare(p.version, rel.version) > 0)) rel = p;
    });
    if (!rel) return { status: 'none', current: current };
    return { status: compare(rel.version, current) > 0 ? 'newer' : 'current', release: rel, current: current };
  }
  function mb(n) { return (n / 1048576).toFixed(n > 10485760 ? 0 : 1) + ' MB'; }

  var api = { DEFAULT_REPO: DEFAULT_REPO, compare: compare, cleanRepo: cleanRepo, parseRelease: parseRelease, check: check, mb: mb };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMUpdate = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
