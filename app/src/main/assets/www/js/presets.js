/* Preset backup / restore and tone sharing.
 *
 * Backup reads every user preset (P01..P50) from the pedal into a tone spec; restore writes specs back
 * with the same verified load + save path the app uses for AI tones. Sharing packs a tone into a short
 * text ("pmtone:..."), small enough for a QR code. */
(function (g) {
  'use strict';
  var P = (typeof require !== 'undefined') ? require('./protocol.js') : g.PMProtocol;
  var KEYS = ['nr', 'fx1', 'drv', 'amp', 'ir', 'eq', 'fx2', 'dly', 'rvb'];

  /** Pedal state (device.decodeDump) -> tone spec that loadTone reproduces exactly. */
  function stateToSpec(st) {
    var spec = { chain: (st.chain || P.MODULES).map(function (c) { return String(c).toLowerCase(); }), blocks: {} };
    KEYS.forEach(function (k) {
      var b = (st.blocks || {})[k] || {}, out = { on: !!b.on };
      if (k !== 'nr' && b.model && !/^unknown/.test(b.model)) out.model = b.model;
      if (b.params) out.params = JSON.parse(JSON.stringify(b.params));
      spec.blocks[k] = out;
    });
    if (st.preset_volume !== undefined) spec.preset_volume = st.preset_volume;
    return spec;
  }

  /** Read all user presets. -> {at, presets: [{slot, label, name, spec}], userSlots} */
  async function backup(dev, onProgress, cancelled) {
    var start = dev.current, out = [];
    var names = await dev.readNames();
    for (var i = 0; i < P.USER_PRESETS; i++) {
      if (cancelled && cancelled()) throw new Error('Backup stopped.');
      var st = await dev.select(i);
      out.push({ slot: i, label: P.presetLabel(i), name: names[i] || '', spec: stateToSpec(st) });
      if (onProgress) onProgress(i + 1, P.USER_PRESETS);
    }
    if (start !== null && start !== undefined) await dev.select(start);
    var slots = null;
    try { slots = await dev.readUserSlots(); } catch (e) { /* names of imported files are informational */ }
    return { version: 1, at: Date.now(), presets: out, userSlots: slots };
  }

  /** Write presets back (all, or the given slots). Each one is loaded, checked and saved. */
  async function restore(dev, data, slots, onProgress, cancelled) {
    var list = data.presets.filter(function (p) { return !slots || slots.indexOf(p.slot) >= 0; });
    var report = [];
    for (var i = 0; i < list.length; i++) {
      if (cancelled && cancelled()) throw new Error('Restore stopped after ' + i + ' presets.');
      var p = list[i];
      var res = await dev.loadTone(p.spec);
      var saved = await dev.save(p.slot, p.name || P.presetLabel(p.slot));
      report.push({ slot: p.slot, name: p.name, ok: !res.diffs.length && saved.verified, diffs: res.diffs });
      if (onProgress) onProgress(i + 1, list.length);
    }
    return report;
  }

  // ---------------------------------------------------------------- sharing
  function b64url(str) {
    var bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(str) : Buffer.from(str, 'utf8');
    var bin = ''; for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    var b = typeof btoa !== 'undefined' ? btoa(bin) : Buffer.from(bin, 'binary').toString('base64');
    return b.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64url(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
    var bin = typeof atob !== 'undefined' ? atob(s) : Buffer.from(s, 'base64').toString('binary');
    var bytes = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8').decode(bytes) : Buffer.from(bytes).toString('utf8');
  }
  function modelOf(map, key, name) {
    var pool = (map.models[key] || []).concat(key === 'amp' ? map.models.clone : []);
    if (key === 'nr') return map.models.nr[0];
    if (name === '@capture') return map.models.clone[0];
    if (name === '@ir') return map.models.ir.filter(function (m) { return m.name === 'User IR 1'; })[0];
    return pool.filter(function (m) { return m.name === name; })[0];
  }
  /** Tone {title, name, summary?, spec} -> "pmtone:<data>". Knob values are stored in model order. */
  function encode(map, tone) {
    var s = tone.spec, b = {};
    KEYS.forEach(function (k) {
      var x = s.blocks[k];
      if (!x || !x.on) return;
      var m = modelOf(map, k, x.model);
      b[k] = [x.model || '', m ? m.params.map(function (p) { return x.params && x.params[p.name] !== undefined ? x.params[p.name] : null; }) : []];
    });
    var o = { v: 1, t: tone.title || '', n: tone.name || '', c: s.chain.map(function (k) { return KEYS.indexOf(k); }).join(''), b: b };
    if (s.preset_volume !== undefined) o.p = s.preset_volume;
    if (tone.summary) o.s = String(tone.summary).slice(0, 160);
    if (s.gear) {
      o.g = {};
      Object.keys(s.gear).forEach(function (k) {
        var f = s.gear[k];
        o.g[k] = { src: f.source, tid: f.tone_id, mid: f.model_id, t: f.title, f: f.file, n: f.name, u: f.model_url, by: f.by, url: f.url };
      });
    }
    return 'pmtone:' + b64url(JSON.stringify(o));
  }
  /** "pmtone:..." (or a text containing one) -> {title, name, summary, spec}. Throws on anything else. */
  function decode(map, text) {
    var m = /pmtone:(?:\/\/t\/)?([A-Za-z0-9_-]{8,})/.exec(String(text || ''));
    if (!m) throw new Error('That is not a shared tone.');
    var o;
    try { o = JSON.parse(unb64url(m[1])); } catch (e) { throw new Error('The shared tone is damaged or incomplete.'); }
    if (!o || o.v !== 1 || typeof o.b !== 'object') throw new Error('The shared tone is from a newer app version.');
    var chain = String(o.c || '').split('').map(function (d) { return KEYS[+d]; }).filter(Boolean);
    var spec = { chain: chain.length === 9 ? chain : KEYS.slice(), blocks: {} };
    KEYS.forEach(function (k) {
      var x = o.b[k];
      if (!x) { spec.blocks[k] = { on: false }; return; }
      var mdl = modelOf(map, k, x[0]);
      if (!mdl) throw new Error('The shared tone uses a model this pedal does not have (' + x[0] + ').');
      var out = { on: true, params: {} };
      if (k !== 'nr') out.model = x[0];
      mdl.params.forEach(function (p, i) { if (x[1] && x[1][i] !== null && x[1][i] !== undefined) out.params[p.name] = x[1][i]; });
      spec.blocks[k] = out;
    });
    if (o.p !== undefined) spec.preset_volume = o.p;
    if (o.g) {
      spec.gear = {};
      Object.keys(o.g).forEach(function (k) {
        var f = o.g[k];
        spec.gear[k] = { source: f.src, tone_id: f.tid, model_id: f.mid, title: f.t, file: f.f, name: f.n, model_url: f.u, by: f.by, url: f.url };
      });
    }
    return { title: o.t || 'Shared tone', name: o.n || 'Shared', summary: o.s || '', spec: spec };
  }
  /** QR code for a share text, as an SVG string (needs vendor/qrcode.js). */
  function qrSvg(text, qrcode) {
    var q = qrcode(0, 'L'); q.addData(text); q.make();
    return q.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
  }

  var api = { stateToSpec: stateToSpec, backup: backup, restore: restore, encode: encode, decode: decode, qrSvg: qrSvg };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMPresets = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
