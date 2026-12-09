/* What the AI is told about the pedal, and the safety net between the AI's answer and the hardware:
 * every tone is checked against the real model/parameter table before a single byte is sent. */
(function (g) {
  'use strict';
  var Dev = (typeof require !== 'undefined') ? require('./device.js') : g.PMDevice;
  var norm = Dev.norm, PocketMaster = Dev.PocketMaster;

  var KEYS = ['nr', 'fx1', 'drv', 'amp', 'ir', 'eq', 'fx2', 'dly', 'rvb'];
  var DEFAULT_CHAIN = KEYS.slice();
  var MOVABLE = ['nr', 'fx1', 'fx2', 'dly', 'rvb'], FIXED = ['drv', 'amp', 'ir', 'eq'];

  /* What each model most likely emulates (names on the unit are disguised). Helps the AI pick the right one. */
  var HINTS = {
    nr: { 'Gate': 'noise gate' },
    fx: {
      'COMP 1': 'simple compressor', 'COMP 2': 'studio-style compressor', 'Touch Wah': 'envelope filter',
      'Auto Wah': 'LFO auto-wah', 'Boost': 'clean boost', 'A-Chorus': 'analog chorus (CE-2 style)',
      'B-Chorus': 'lush stereo chorus (CE-1/Dimension style)', 'Flanger': 'flanger', 'Phaser': 'Phase 90 style',
      'Vibe': 'Uni-Vibe style', 'Vibrato': 'pitch vibrato', 'Tremolo': 'amp tremolo', 'Sine Trem': 'sine tremolo',
      'Bias Trem': 'bias tremolo', 'AC G': 'acoustic guitar simulator', 'Octave': 'octaver',
      'Pitch': 'pitch shifter/harmonizer (semitones)', 'Detune': 'detune doubler'
    },
    drv: {
      'Scream': 'Ibanez Tube Screamer', 'Butter OD': 'smooth low-gain transparent overdrive',
      'JP Dist': 'tight high-gain distortion', 'Shark': 'hard-rock/metal distortion',
      'Dark Mouse': 'ProCo RAT', 'Grey Fuzz': 'Fuzz Face style (rounder, vintage)',
      'Red Fuzz': 'Fuzz Face style (brighter, more aggressive)', 'Bass Drive': 'bass overdrive'
    },
    amp: {
      'TWD Deluxe': 'Fender Tweed Deluxe', 'B-Man N': 'Fender Bassman, normal channel',
      'Dark Twin': 'Fender Twin Reverb (blackface clean)', 'Voks 30N': 'Vox AC30 normal channel',
      'Jazz 120': 'Roland JC-120 solid-state clean', 'Brit 45': 'Marshall JTM45',
      'Brit 50JP': 'Marshall Plexi 50W, jumpered channels', 'Brit 800': 'Marshall JCM800',
      'B-Man B': 'Fender Bassman, bright channel', 'Voks 30TB': 'Vox AC30 Top Boost',
      'Sol 100 OD': 'Soldano SLO-100 crunch channel', 'Dizzy VH': 'Diezel VH4',
      'Eng 120': 'ENGL Savage 120', 'Halen 51': 'Peavey/EVH 5150', 'Sol 100 LD': 'Soldano SLO-100 lead channel',
      'Calif DualV': 'Mesa Dual Rectifier, vintage mode', 'Calif DualM': 'Mesa Dual Rectifier, modern mode',
      'Eng Power': 'ENGL Powerball', 'Flyman B1+': 'Friedman BE-100', 'Bog XT': 'Bogner Ecstasy',
      'A BassVT': 'Ampeg SVT bass amp', 'Voks Bass': 'Vox bass amp'
    },
    ir: {
      'TWD 1x8': 'Fender Champ 1x8', 'TWD-P 1x10': 'Fender Princeton 1x10', 'Viblux 1x12': 'Fender Vibrolux 1x12',
      'Voks 1x12': 'Vox 1x12', 'TWD 2x12': 'Fender Tweed 2x12', 'Double 2x12': 'Fender Twin 2x12',
      'Star 2x12': 'Mesa Lone Star 2x12', 'Jazz 2x12': 'Roland JC-120 2x12', 'BritGN 2x12': 'Marshall 2x12 Greenbacks',
      'BritGN 4x12': 'Marshall 4x12 Greenbacks', 'Bog 4x12': 'Bogner 4x12', 'Dizzy 4x12': 'Diezel 4x12',
      'Halen 4x12': 'EVH 5150 4x12', 'Sol 4x12': 'Soldano 4x12', 'Dual 4x12': 'Mesa Rectifier 4x12'
    },
    eq: { 'GT EQ 1': '5-band guitar EQ', 'GT EQ 2': '5-band guitar EQ, wider bands', 'Bass EQ': 'bass EQ' },
    dly: {
      'Pure': 'clean digital delay', 'Slap': 'slapback', 'Warm': 'warm digital delay', 'Mag': 'magnetic drum echo (Echorec/Echoplex feel)',
      'Tube': 'tube tape echo (Echoplex EP-2 feel)', 'Reverse': 'reverse delay', 'Analog': 'bucket-brigade analog delay',
      'Sweep': 'modulated/filter-sweep delay', 'Ping Pong': 'stereo ping-pong'
    },
    rvb: {
      'Air': 'short airy ambience', 'Room': 'room', 'Hall': 'hall', 'Church': 'very large hall', 'Plate 1': 'studio plate',
      'Plate 2': 'darker plate with damping', 'Spring': 'amp spring reverb', 'Light': 'shimmery bright reverb',
      'Ocean': 'huge ambient wash', 'Dream': 'modulated ambient reverb'
    }
  };
  function hintFor(key, name) {
    var t = (key === 'fx1' || key === 'fx2') ? HINTS.fx : HINTS[key];
    return (t && t[name]) || '';
  }
  /** Models the AI may choose: user IR / captured-amp slots are excluded (their content is unknown). */
  function selectable(map, key) {
    return (map.models[key] || []).filter(function (m) { return !/^User /.test(m.name); });
  }
  function paramText(p) {
    if (p.type === 'switch') return p.name + ' on|off (' + (p.default ? 'on' : 'off') + ')';
    if (p.type === 'select') return p.name + ' ' + p.options.join('|') + ' (' + p.options[p.default || 0] + ')';
    return p.name + ' ' + p.min + '..' + p.max + (p.unit ? p.unit : '') + ' (' + p.default + ')';
  }
  /** Compact description of every model and knob, for the AI's instructions. */
  function catalogText(map) {
    var titles = { nr: 'NR - noise gate', fx1: 'FX1 - effect slot 1', drv: 'DRV - drive pedal', amp: 'AMP - amplifier',
      ir: 'IR - speaker cabinet', eq: 'EQ', fx2: 'FX2 - effect slot 2', dly: 'DLY - delay', rvb: 'RVB - reverb' };
    var lines = [];
    KEYS.forEach(function (key) {
      lines.push('## ' + key + ' (' + titles[key] + ')');
      var shared = null, ms = selectable(map, key);
      if (key === 'ir') { // every cab has the same single knob
        lines.push('all cabs: ' + paramText(ms[0].params[0]));
        shared = true;
      }
      ms.forEach(function (m) {
        var h = hintFor(key, m.name);
        lines.push('- "' + m.name + '"' + (h ? ' = ' + h : '') + (shared ? '' : ': ' + m.params.map(paramText).join('; ')));
      });
    });
    return lines.join('\n');
  }

  // ------------------------------------------------------------------ helpers
  function lev(a, b) {
    var m = a.length, n = b.length, d = [], i, j;
    for (i = 0; i <= m; i++) d[i] = [i];
    for (j = 0; j <= n; j++) d[0][j] = j;
    for (i = 1; i <= m; i++) for (j = 1; j <= n; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    return d[m][n];
  }
  function blockKey(name) {
    var k = norm(name);
    k = Dev.BLOCK_ALIASES[k] || k;
    return KEYS.indexOf(k) >= 0 ? k : null;
  }
  /** Tolerant model lookup: exact, contained, then closest spelling. */
  function matchModel(map, key, name) {
    var pool = (map.models[key] || []).concat(key === 'amp' ? map.models.clone || [] : []);
    var want = norm(name), i, hits;
    if (!want) return null;
    for (i = 0; i < pool.length; i++) if (norm(pool[i].name) === want) return pool[i];
    hits = pool.filter(function (m) { return norm(m.name).indexOf(want) >= 0 || want.indexOf(norm(m.name)) >= 0; });
    if (hits.length === 1) return hits[0];
    var best = null, bd = 1e9;
    pool.forEach(function (m) { var d = lev(norm(m.name), want); if (d < bd) { bd = d; best = m; } });
    return (best && bd <= Math.max(1, Math.floor(want.length * 0.3))) ? best : null;
  }
  var PARAM_ALIASES = {
    mid: 'middle', mids: 'middle', presence: 'pres', volume: 'vol', level: 'vol', master: 'vol', output: 'vol',
    feedback: 'fback', repeats: 'fback', threshold: 'thre', thresh: 'thre', drive: 'gain', distortion: 'gain',
    speed: 'rate', high: 'treble', low: 'bass', tonecut: 'tonecut', cut: 'tonecut', delay: 'time', delaytime: 'time',
    decaytime: 'decay', wet: 'mix', blend: 'mix', gain: 'gain', sustain: 'sustain', fuzz: 'fuzz'
  };
  function matchParam(model, name) {
    var want = norm(name), i, ps = model.params;
    for (i = 0; i < ps.length; i++) if (norm(ps[i].name) === want) return ps[i];
    var al = PARAM_ALIASES[want];
    if (al) for (i = 0; i < ps.length; i++) if (norm(ps[i].name) === al) return ps[i];
    // "Gain" on a two-gain amp means the first gain; "Fuzz"/"Gain" are interchangeable on fuzz pedals
    if (want === 'gain') for (i = 0; i < ps.length; i++) if (/^(gain1|fuzz|sustain)$/.test(norm(ps[i].name))) return ps[i];
    if (want === 'tone') for (i = 0; i < ps.length; i++) if (/^(filter|tonecut)$/.test(norm(ps[i].name))) return ps[i];
    return null;
  }
  /** Any value the AI wrote -> a value the pedal accepts (clamped to the knob's range), or undefined. */
  function coerce(p, value) {
    if (value === null || value === undefined) return undefined;
    if (p.type === 'switch') {
      if (typeof value === 'string') return /^(on|true|yes|1)$/i.test(value.trim()) ? 'on' : 'off';
      return value ? 'on' : 'off';
    }
    if (p.type === 'select') {
      if (typeof value === 'number') return p.options[Math.max(0, Math.min(p.options.length - 1, Math.round(value)))];
      for (var i = 0; i < p.options.length; i++) if (norm(p.options[i]) === norm(value)) return p.options[i];
      return undefined;
    }
    var v = typeof value === 'number' ? value : parseFloat(String(value).replace(',', '.'));
    if (isNaN(v)) return undefined;
    v = Math.max(p.min, Math.min(p.max, v));
    return PocketMaster.displayValue(p, PocketMaster.encodeValue(p, v));
  }
  function fixChain(chain, warnings) {
    if (!Array.isArray(chain)) return DEFAULT_CHAIN.slice();
    var keys = [], seen = {};
    chain.forEach(function (n) { var k = blockKey(n); if (k && !seen[k]) { seen[k] = 1; keys.push(k); } });
    var firstFixed = -1;
    keys.forEach(function (k, i) { if (firstFixed < 0 && FIXED.indexOf(k) >= 0) firstFixed = i; });
    var before = [], after = [];
    keys.forEach(function (k, i) {
      if (MOVABLE.indexOf(k) < 0) return;
      (firstFixed < 0 || i < firstFixed ? before : after).push(k);
    });
    if (firstFixed < 0) { before = []; after = []; }
    // movable blocks the AI forgot keep their usual place
    MOVABLE.forEach(function (k) {
      if (before.indexOf(k) >= 0 || after.indexOf(k) >= 0) return;
      (k === 'nr' || k === 'fx1' ? before : after).push(k);
    });
    var out = before.concat(FIXED, after);
    if (keys.join() !== out.join() && chain.length) warnings.push('signal chain adjusted to an order the pedal allows');
    return out;
  }
  function asciiName(s) {
    s = String(s || '').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim();
    return s.slice(0, 10).trim();
  }

  /** AI tone object -> { title, name, summary, guitar, match, spec, warnings }.
   *  spec is complete (all 9 blocks, every knob of every active model) and valid for the pedal. */
  /** Whole words that fit the pedal's name limit: "Marshall 1960A Greenbacks" -> "Marshall". */
  function slotName(title, max) {
    var words = String(title || '').replace(/[^\x20-\x7E]/g, '').split(/\s+/).filter(Boolean), out = '';
    for (var i = 0; i < words.length; i++) {
      var next = out ? out + ' ' + words[i] : words[i];
      if (next.length > max) break;
      out = next;
    }
    return out || (words[0] || '').slice(0, max);
  }
  /** A real file the AI picked from the TONE3000 results -> {tone_id, model_id, title, file, by, url}, or null. */
  function gearPick(ref, kind, gearInfo, warnings) {
    if (!ref || typeof ref !== 'object') return null;
    var t = gearInfo && gearInfo[String(ref.tone_id || ref.id)];
    if (!t || t.kind !== kind) { warnings.push((kind === 'ir' ? 'IR' : 'Amp capture') + ': the chosen file was not in the search results - left out'); return null; }
    var m = t.models[String(ref.model_id)] || t.models[Object.keys(t.models)[0]];
    if (!m) { warnings.push((kind === 'ir' ? 'IR' : 'Amp capture') + ' pack "' + t.title + '" has no usable file - left out'); return null; }
    var max = kind === 'ir' ? 10 : 15;
    var short = String(ref.name || '').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim().slice(0, max).trim();
    return { tone_id: t.id, model_id: m.id, title: t.title, file: m.name, size: m.size || '', by: t.by, url: t.url, model_url: m.url, source: t.source || 'tone3000',
             name: short || slotName(t.title, max) };
  }

  function normalizeTone(raw, map, gearInfo) {
    raw = raw || {};
    var warnings = [], src = {}, spec = { chain: null, blocks: {} }, gear = {};
    var rb = raw.blocks || (raw.spec && raw.spec.blocks) || {};
    Object.keys(rb).forEach(function (n) {
      var k = blockKey(n);
      if (k) src[k] = rb[n]; else warnings.push('ignored unknown block "' + n + '"');
    });
    spec.chain = fixChain(raw.chain || (raw.spec && raw.spec.chain), warnings);
    KEYS.forEach(function (key) {
      var b = src[key];
      if (typeof b === 'boolean') b = { on: b };
      if (typeof b === 'string') b = { model: b };
      if (!b || typeof b !== 'object') { spec.blocks[key] = { on: false }; return; }
      var params = b.params || b.knobs || b.settings || {};
      var model = null, placeholder = null;
      if ((key === 'ir' || key === 'amp') && /^@(ir|capture)$/i.test(String(b.model || '').trim())) {
        placeholder = String(b.model).trim().toLowerCase();
        var want = placeholder === '@ir' ? 'ir' : 'capture';
        if ((want === 'ir') !== (key === 'ir')) { warnings.push(key.toUpperCase() + ': ' + placeholder + ' does not belong in this block'); spec.blocks[key] = { on: false }; return; }
        gear[want] = gear[want] || gearPick(raw[want === 'ir' ? 'ir_file' : 'capture_file'], want, gearInfo, warnings);
        if (!gear[want]) { delete gear[want]; spec.blocks[key] = { on: false }; return; }
        model = want === 'ir' ? map.models.ir.filter(function (m) { return m.name === 'User IR 1'; })[0] : map.models.clone[0];
      }
      if (placeholder) { /* the slot is chosen when the tone is loaded */ }
      else if (key === 'nr') model = map.models.nr[0];
      else if (b.model) {
        model = matchModel(map, key, b.model);
        if (!model) warnings.push(key.toUpperCase() + ': the pedal has no model "' + b.model + '" - block left off');
        else if (norm(model.name) !== norm(b.model)) warnings.push(key.toUpperCase() + ': "' + b.model + '" read as "' + model.name + '"');
      }
      var on = b.on === undefined ? !!model : !(b.on === false || /^(off|false|0|no)$/i.test(String(b.on)));
      if (!model || !on) { spec.blocks[key] = { on: false }; return; }
      var out = { on: true, params: {} };
      if (placeholder) out.model = placeholder;
      else if (key !== 'nr') out.model = model.name;
      model.params.forEach(function (p) { out.params[p.name] = PocketMaster.displayValue(p, p.default); });
      Object.keys(params).forEach(function (pn) {
        var p = matchParam(model, pn);
        if (!p) { warnings.push(key.toUpperCase() + ' ' + model.name + ' has no knob "' + pn + '" - skipped'); return; }
        var v = coerce(p, params[pn]);
        if (v === undefined) { warnings.push(key.toUpperCase() + '.' + p.name + ': could not read value "' + params[pn] + '"'); return; }
        out.params[p.name] = v;
      });
      spec.blocks[key] = out;
    });
    // A capture includes its cabinet: the pedal bypasses the IR block in capture (clone) mode.
    if (gear.capture) {
      if (spec.blocks.ir.on) warnings.push('IR switched off: an amp capture already contains its cabinet');
      spec.blocks.ir = { on: false };
      delete gear.ir;
    }
    if (gear.ir || gear.capture) spec.gear = gear;
    var vol = raw.preset_volume !== undefined ? raw.preset_volume : (raw.spec && raw.spec.preset_volume);
    if (vol !== undefined && vol !== null && !isNaN(parseFloat(vol))) spec.preset_volume = Math.round(Math.max(0, Math.min(100, parseFloat(vol))));
    var title = String(raw.title || raw.name || 'Tone').trim().slice(0, 80);
    var match = parseFloat(raw.match);
    return {
      title: title,
      name: asciiName(raw.name || title) || 'AI Tone',
      summary: String(raw.summary || raw.description || '').trim().slice(0, 400),
      guitar: String(raw.guitar || '').trim().slice(0, 240),
      part: String(raw.part || '').trim().slice(0, 40),
      match: isNaN(match) ? null : Math.round(Math.max(0, Math.min(100, match))),
      spec: spec, warnings: warnings,
      usable: !!(spec.blocks.amp.on || spec.blocks.drv.on || spec.blocks.fx1.on || spec.blocks.fx2.on)
    };
  }
  /** One-line signal path for a card: "Scream > Brit 50JP > BritGN 4x12 > Tube > Plate 1". */
  function pathText(spec) {
    return spec.chain.filter(function (k) { return spec.blocks[k].on && k !== 'nr' && k !== 'eq'; })
      .map(function (k) {
        var m = spec.blocks[k].model;
        if (m === '@ir') return 'IR: ' + spec.gear.ir.title;
        if (m === '@capture') return 'Capture: ' + spec.gear.capture.title;
        return m;
      }).join(' › ');
  }
  /** Copy of spec with the real slots filled in: {ir: slotIndex, capture: slotIndex}. */
  function resolveSlots(spec, slots) {
    var out = JSON.parse(JSON.stringify(spec));
    delete out.gear;
    KEYS.forEach(function (k) {
      var b = out.blocks[k];
      if (b && b.model === '@ir') b.model = 'User IR ' + (slots.ir + 1);
      if (b && b.model === '@capture') b.model = 'User Profile ' + (slots.capture + 1);
    });
    return out;
  }

  var api = { KEYS: KEYS, HINTS: HINTS, hintFor: hintFor, catalogText: catalogText, normalizeTone: normalizeTone,
              pathText: pathText, resolveSlots: resolveSlots, slotName: slotName, matchModel: matchModel, selectable: selectable, asciiName: asciiName };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMTone = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
