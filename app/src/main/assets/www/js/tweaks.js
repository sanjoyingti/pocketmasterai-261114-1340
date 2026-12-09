/* Quick tweaks: one-tap changes to a tone ("More gain", "Darker", ...). Pure functions on a tone
 * spec, so they are instant, predictable and work offline. Every value stays inside the knob's range. */
(function (g) {
  'use strict';
  var LIST = [
    { id: 'gain_up', label: 'More gain' }, { id: 'gain_down', label: 'Less gain' },
    { id: 'bright', label: 'Brighter' }, { id: 'dark', label: 'Darker' },
    { id: 'mids_up', label: 'More mids' }, { id: 'tight', label: 'Tighter' },
    { id: 'delay_up', label: 'More delay' }, { id: 'delay_down', label: 'Less delay' },
    { id: 'verb_up', label: 'More reverb' }, { id: 'verb_down', label: 'Less reverb' },
    { id: 'louder', label: 'Louder' }, { id: 'quieter', label: 'Quieter' }
  ];

  function spec(map, key, model) {
    var pool = (map.models[key] || []).concat(key === 'amp' ? map.models.clone || [] : []);
    if (key === 'amp' && /^@capture$/.test(model)) return map.models.clone[0];
    if (key === 'ir' && /^@ir$/.test(model)) return map.models.ir.filter(function (m) { return m.name === 'User IR 1'; })[0];
    if (key === 'nr') return map.models.nr[0];
    return pool.filter(function (m) { return m.name === model; })[0] || null;
  }
  /** Change one knob by delta (or to a value), clamped and snapped; returns the change made or null. */
  function nudge(map, s, key, names, delta, set) {
    var b = s.blocks[key];
    if (!b || !b.on) return null;
    var m = spec(map, key, b.model);
    if (!m) return null;
    for (var i = 0; i < names.length; i++) {
      var p = m.params.filter(function (q) { return q.name === names[i]; })[0];
      if (!p || p.type === 'switch' || p.type === 'select') continue;
      var cur = b.params && b.params[p.name] !== undefined ? Number(b.params[p.name]) : Number(p.default);
      var range = p.max - p.min, v = set !== undefined ? set : cur + delta * (range > 150 ? range / 100 : 1);
      var step = p.step || 1;
      v = Math.max(p.min, Math.min(p.max, Math.round((v - p.min) / step) * step + p.min));
      v = Math.round(v * 100) / 100;
      if (v === cur) return null;
      (b.params || (b.params = {}))[p.name] = v;
      return { block: key, param: p.name, value: v };
    }
    return null;
  }
  /** Switch a block on with a model and settings (used when a tweak needs a block that is off). */
  function enable(map, s, key, model, params) {
    var m = spec(map, key, model), b = { on: true, model: model, params: {} };
    m.params.forEach(function (p) { b.params[p.name] = p.type === 'switch' ? (p.default ? 'on' : 'off') : p.type === 'select' ? p.options[p.default || 0] : Number(p.default); });
    Object.keys(params || {}).forEach(function (k) { b.params[k] = params[k]; });
    s.blocks[key] = b;
    return Object.keys(b.params).map(function (k) { return { block: key, param: k, value: b.params[k], model: model }; });
  }

  /** Apply tweak `id` to a copy of tone spec -> {spec, changes: [{block, param, value, model?}], note}. */
  function apply(map, original, id) {
    var s = JSON.parse(JSON.stringify(original)), ch = [], add = function (c) { if (c) ch.push(c); };
    var gainKnobs = ['Gain', 'Gain 1', 'Gain 2', 'Fuzz', 'Sustain'];
    switch (id) {
      case 'gain_up': case 'gain_down': {
        var d = id === 'gain_up' ? 10 : -10;
        if (s.blocks.amp && s.blocks.amp.on) { add(nudge(map, s, 'amp', ['Gain', 'Gain 1'], d)); add(nudge(map, s, 'amp', ['Gain 2'], d)); }
        if (!ch.length) add(nudge(map, s, 'drv', gainKnobs, d));
        if (id === 'gain_up' && s.blocks.nr && s.blocks.nr.on) add(nudge(map, s, 'nr', ['THRE'], 4));
        break;
      }
      case 'bright': case 'dark': {
        var t = id === 'bright' ? 8 : -8;
        add(nudge(map, s, 'amp', ['Treble', 'Tone'], t));
        add(nudge(map, s, 'amp', ['Pres'], t));
        if (!ch.length) add(nudge(map, s, 'amp', ['Tone Cut'], -t));
        if (!ch.length) add(nudge(map, s, 'drv', ['Tone', 'Filter'], t));
        if (s.blocks.eq && s.blocks.eq.on) add(nudge(map, s, 'eq', ['4kHz', '3.2kHz', '2.5kHz'], t / 2));
        break;
      }
      case 'mids_up': add(nudge(map, s, 'amp', ['Middle'], 10)); if (!ch.length && s.blocks.eq && s.blocks.eq.on) add(nudge(map, s, 'eq', ['800Hz', '1kHz', '500Hz'], 6)); break;
      case 'tight': {
        add(nudge(map, s, 'amp', ['Bass'], -10));
        if (s.blocks.nr && s.blocks.nr.on) add(nudge(map, s, 'nr', ['THRE'], 5));
        else { s.blocks.nr = { on: true, params: { THRE: 30 } }; ch.push({ block: 'nr', param: 'THRE', value: 30, on: true }); }
        break;
      }
      case 'delay_up': case 'delay_down': {
        if (s.blocks.dly && s.blocks.dly.on) { add(nudge(map, s, 'dly', ['Mix'], id === 'delay_up' ? 6 : -6)); add(nudge(map, s, 'dly', ['F.Back'], id === 'delay_up' ? 5 : -5)); }
        else if (id === 'delay_up') ch = ch.concat(enable(map, s, 'dly', 'Analog', { Mix: 18, Time: 380, 'F.Back': 25 }));
        break;
      }
      case 'verb_up': case 'verb_down': {
        if (s.blocks.rvb && s.blocks.rvb.on) { add(nudge(map, s, 'rvb', ['Mix'], id === 'verb_up' ? 6 : -6)); add(nudge(map, s, 'rvb', ['Decay'], id === 'verb_up' ? 6 : -4)); }
        else if (id === 'verb_up') ch = ch.concat(enable(map, s, 'rvb', 'Room', { Mix: 15 }));
        break;
      }
      case 'louder': case 'quieter': {
        var dv = id === 'louder' ? 6 : -6, before = s.preset_volume === undefined ? 70 : s.preset_volume;
        s.preset_volume = Math.max(0, Math.min(100, before + dv));
        if (s.preset_volume !== before) ch.push({ block: 'preset', param: 'volume', value: s.preset_volume });
        break;
      }
    }
    return { spec: s, changes: ch, note: ch.length ? '' : 'Nothing to change for that on this tone.' };
  }
  function label(id) { var t = LIST.filter(function (x) { return x.id === id; })[0]; return t ? t.label : id; }
  var api = { LIST: LIST, apply: apply, label: label };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMTweaks = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
