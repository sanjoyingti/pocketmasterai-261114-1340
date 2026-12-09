/* Free community NAM captures from GitHub (github.com/pelennor2170/NAM_models, GPL-3.0), downloaded on
 * demand without any account. Only full-rig captures (amp + cabinet) are offered: in capture mode the
 * Pocket Master switches its IR block off, so a head-only capture would have no speaker at all. */
(function (g) {
  'use strict';
  var REPO = 'pelennor2170/NAM_models', COMMIT = '944ca6718581c60cc5365586d2f378d740e181f3';
  var PINNED = [   // [file, title, description]
    ['Phillipe P JVM-CL-GR-NoDrive-Cab-ESR0,007.nam', 'Marshall JVM clean (green)', 'Marshall JVM410 clean channel, green mode, with cabinet'],
    ['Phillipe P JVM-OD2-RD-NoDrive-Cab-ESR0,006.nam', 'Marshall JVM OD2 red', 'Marshall JVM410 OD2 channel, red mode (high-gain Marshall), with cabinet'],
    ['Phillipe P Bug333-Clean-Cab-ESR0,007.nam', 'Bugera 333 clean', 'Bugera 333 (Peavey-style 3-channel head) clean channel, with cabinet'],
    ['Phillipe P Bug333-Crunch-NoDrive-Cab-ESR0,005.nam', 'Bugera 333 crunch', 'Bugera 333 crunch channel, no boost, with cabinet'],
    ['Phillipe P Bug333-Crunch-DT-Cab-ESR0,014.nam', 'Bugera 333 crunch + Dirty Tree', 'Bugera 333 crunch channel boosted by a Dirty Tree overdrive, with cabinet'],
    ['Phillipe P Bug333-Lead-NoDrive-Cab-ESR0,007.nam', 'Bugera 333 lead', 'Bugera 333 lead channel (high gain), with cabinet'],
    ['Phillipe P Bug6262-Crunch-NoDrive-Cab-ESR0,004.nam', 'Bugera 6262 crunch', 'Bugera 6262 (Peavey 6505-style head) crunch channel, with cabinet'],
    ['Phillipe P Bugera6262-Lead-NoDrive-Cab-ESR0,009.nam', 'Bugera 6262 lead', 'Bugera 6262 lead channel (modern high gain, 6505 style), with cabinet'],
    ['Phillipe P Bug1990-Lead-NoDrive-Cab-ESR0,011.nam', 'Bugera 1990 lead', 'Bugera 1990 (Peavey 5150-style head) lead channel, with cabinet']
  ];
  function hash(s) { var h = 5381; for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); }
  function rawUrl(commit, file) { return 'https://raw.githubusercontent.com/' + REPO + '/' + commit + '/' + file.split('/').map(encodeURIComponent).join('/'); }
  function entry(file, title, desc, commit) {
    var id = 'gh-' + hash(file);
    return { id: id, kind: 'capture', source: 'github', title: title, description: desc, by: 'NAM community (GitHub)',
      url: 'https://github.com/' + REPO, license: 'GPL-3.0',
      models: { 1: { id: 1, name: file.replace(/\.nam$/, ''), size: 'standard', url: rawUrl(commit, file) } } };
  }
  function pinned() { return PINNED.map(function (p) { return entry(p[0], p[1], p[2], COMMIT); }); }
  /** Full-rig file names in a repository file list (new uploads are picked up by refresh()). */
  function fullRig(paths) {
    return paths.filter(function (p) { return /\.nam$/i.test(p) && /(^|[\s_\-])cab([\s_\-]|$)|full[\s_\-]?rig|\+\s?cab/i.test(p); });
  }
  /** -> entries; uses the GitHub file list when reachable (cached a week), else the pinned list. */
  async function list(http, cache) {
    var known = {}; PINNED.forEach(function (p) { known[p[0]] = p; });
    var c = cache && cache.get();
    if (c && Date.now() - c.at < 7 * 864e5) return build(c.commit, c.files);
    try {
      var res = await http({ method: 'GET', url: 'https://api.github.com/repos/' + REPO + '/git/trees/HEAD?recursive=1', timeout: 15000,
        headers: { accept: 'application/vnd.github+json' } });
      if (res.status !== 200) throw new Error('GitHub ' + res.status);
      var j = JSON.parse(res.text), files = fullRig((j.tree || []).map(function (t) { return t.path; }));
      if (!files.length) throw new Error('no files');
      if (cache) cache.set({ at: Date.now(), commit: j.sha, files: files });
      return build(j.sha, files);
    } catch (e) { return pinned(); }
    function build(commit, files) {
      return files.map(function (f) { var p = known[f]; return entry(f, p ? p[1] : f.replace(/\.nam$/, ''), p ? p[2] : 'Community capture (with cabinet)', commit); });
    }
  }
  var api = { list: list, pinned: pinned, fullRig: fullRig, REPO: REPO };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMCommunity = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
