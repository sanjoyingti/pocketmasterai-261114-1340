/* TONE3000 (tone3000.com) client: search real cabinet IRs and NAM amp captures, list a pack's
 * files, download them. API v1, https://www.tone3000.com/api
 *
 * Access: either the user's secret key (t3k_cs_...) used directly as the Bearer token, or a
 * publishable key used as client_id for the device sign-in (code shown in the app, confirmed on
 * tone3000.com/activate), which gives access + refresh tokens.
 *
 * http(req) -> {status, text}; download(url, headers) -> {status, bytes}; store(state) persists tokens.
 */
(function (g) {
  'use strict';
  var BASE = 'https://www.tone3000.com/api/v1';

  function form(o) {
    return Object.keys(o).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&');
  }
  function qs(o) {
    var parts = [];
    Object.keys(o).forEach(function (k) { if (o[k] !== undefined && o[k] !== null && o[k] !== '') parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(o[k])); });
    return parts.length ? '?' + parts.join('&') : '';
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function errOf(res) {
    var m = '';
    try { var j = JSON.parse(res.text); m = j.error_description || j.message || j.error || ''; } catch (e) { m = String(res.text || '').slice(0, 120); }
    return m;
  }

  function Client(state, io) {
    this.s = state || {};        // {key, access, refresh, expiresAt}
    this.io = io;                // {http, download, store}
  }
  var C = Client.prototype;

  C.isSecret = function () { return /^t3k_cs_/.test(this.s.key || ''); };
  C.ready = function () { return !!(this.s.key && (this.isSecret() || this.s.access)); };
  C.save = function () { if (this.io.store) this.io.store(this.s); };

  C._token = async function () {
    if (!this.s.key) throw new Error('TONE3000 is not set up. Open Settings to connect it.');
    if (this.isSecret()) return this.s.key;
    if (!this.s.access) throw new Error('Sign in to TONE3000 in Settings first.');
    if (this.s.expiresAt && Date.now() > this.s.expiresAt - 60000 && this.s.refresh) await this._refresh();
    return this.s.access;
  };
  C._refresh = async function () {
    var res = await this.io.http({ method: 'POST', url: BASE + '/oauth/token', timeout: 20000,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form({ grant_type: 'refresh_token', refresh_token: this.s.refresh, client_id: this.s.key }) });
    if (res.status !== 200) {
      this.s.access = null; this.s.refresh = null; this.save();
      throw new Error('The TONE3000 sign-in expired. Sign in again in Settings.');
    }
    this._took(JSON.parse(res.text));
  };
  C._took = function (j) {
    this.s.access = j.access_token;
    if (j.refresh_token) this.s.refresh = j.refresh_token;
    this.s.expiresAt = j.expires_in ? Date.now() + j.expires_in * 1000 : null;
    this.save();
  };

  /** Device sign-in. onCode({code, url}) is called once; resolves when the user confirmed on the website. */
  C.signIn = async function (onCode, cancelled) {
    if (!this.s.key) throw new Error('Enter your TONE3000 key first.');
    var res = await this.io.http({ method: 'POST', url: BASE + '/oauth/device_authorization', timeout: 20000,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ client_id: this.s.key, scope: 'read' }) });
    if (res.status !== 200) throw new Error('TONE3000 did not accept this key (' + res.status + '). ' + errOf(res));
    var d = JSON.parse(res.text), interval = Math.max(5, d.interval || 5) * 1000, until = Date.now() + (d.expires_in || 600) * 1000;
    onCode({ code: d.user_code, url: d.verification_uri_complete || d.verification_uri });
    while (Date.now() < until) {
      await sleep(interval);
      if (cancelled && cancelled()) throw new Error('Sign-in cancelled.');
      var t = await this.io.http({ method: 'POST', url: BASE + '/oauth/token', timeout: 20000,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: d.device_code, client_id: this.s.key }) });
      if (t.status === 200) { this._took(JSON.parse(t.text)); return true; }
      var e = ''; try { e = JSON.parse(t.text).error; } catch (x) { /* keep polling */ }
      if (e === 'slow_down') interval += 5000;
      else if (e && e !== 'authorization_pending') throw new Error('TONE3000 sign-in failed: ' + e);
    }
    throw new Error('The sign-in code expired. Try again.');
  };
  C.signOut = function () { this.s.access = null; this.s.refresh = null; this.s.expiresAt = null; this.save(); };

  C.get = async function (path, params, retried) {
    var tok = await this._token();
    var res = await this.io.http({ method: 'GET', url: BASE + path + qs(params || {}), timeout: 20000,
      headers: { authorization: 'Bearer ' + tok, accept: 'application/json' } });
    if (res.status === 401 && !retried && this.s.refresh && !this.isSecret()) { await this._refresh(); return this.get(path, params, true); }
    if (res.status === 401 || res.status === 403) throw new Error('TONE3000 refused access (' + res.status + '). Check the key in Settings. ' + errOf(res));
    if (res.status === 429) throw new Error('TONE3000 says too many searches right now. Wait a minute and try again.');
    if (res.status !== 200) throw new Error('TONE3000 error ' + res.status + '. ' + errOf(res));
    return JSON.parse(res.text);
  };
  C.me = function () { return this.get('/user'); };

  /** kind 'ir' = cabinet IRs, 'capture' = full-rig NAM captures (amp + cab, as the pedal needs). */
  C.search = async function (kind, query, size) {
    var p = { query: query, page_size: size || 6, sort: 'best-match' };
    if (kind === 'ir') { p.format = 'ir'; }
    else { p.format = 'nam'; p.gears = 'amp-cab'; p.architecture = '1'; }
    var r = await this.get('/tones/search', p);
    return (r.data || []).map(function (t) {
      return { id: t.id, title: t.title, by: (t.user && (t.user.display_name || t.user.username)) || '', url: t.url,
        gear: t.gear, makes: (t.makes || []).map(function (m) { return m.name; }), tags: (t.tags || []).map(function (m) { return m.name; }),
        sizes: t.sizes, downloads: t.downloads_count, favorites: t.favorites_count, license: t.license,
        description: String(t.description || '').replace(/\s+/g, ' ').slice(0, 160) };
    });
  };
  C.models = async function (toneId, kind) {
    var p = { tone_id: toneId, page_size: 100 };
    if (kind === 'capture') p.architecture = '1';
    var r = await this.get('/models', p);
    return (r.data || []).map(function (m) { return { id: m.id, name: m.name, size: m.size, url: m.model_url, tone_id: m.tone_id }; });
  };
  C.download = async function (modelUrl) {
    var tok = await this._token();
    var res = await this.io.download(modelUrl, { authorization: 'Bearer ' + tok }, 90000);
    if (res.status !== 200) throw new Error('Could not download the file from TONE3000 (' + res.status + ').');
    return res.bytes;
  };

  var api = { Client: Client, BASE: BASE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMT3K = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
