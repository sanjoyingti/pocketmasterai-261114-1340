/* Pure helpers for: matching the pedal's sound to a song (EQ), levelling preset volumes, and
 * understanding spoken commands. All values stay inside the pedal's knob ranges. */
(function (g) {
  'use strict';
  var BANDS = [80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000];
  var EQ_DB_PER_UNIT = 0.24;      // GT EQ knobs run -50..50 for about +-12 dB
  var VOL_DB_PER_UNIT = 0.4;      // preset volume: assumed step size, corrected by measuring again
  var MAX_EQ_STEP = 25;           // at most about 6 dB change per band per pass
  var MAX_EQ = 40;

  /** Average difference (target - measured) in dB around each EQ knob's frequency. */
  function bandDiff(target, measured, hz) {
    var sum = 0, n = 0;
    for (var i = 0; i < BANDS.length; i++) {
      var oct = Math.abs(Math.log(BANDS[i] / hz) / Math.LN2);
      if (oct > 0.5) continue;
      var w = 1 - oct;
      sum += w * (target[i] - measured[i]); n += w;
    }
    return n ? sum / n : 0;
  }

  /** Move the EQ block so the pedal's spectrum (measured) leans toward the song's (target).
   *  Both are bandsDb arrays from the analyser (already relative to their own mid average). */
  function eqMatch(map, spec, target, measured) {
    var s = JSON.parse(JSON.stringify(spec)), changes = [];
    var b = s.blocks.eq;
    var model = map.models.eq.filter(function (m) { return b && b.on && m.name === b.model; })[0] || map.models.eq.filter(function (m) { return m.name === 'GT EQ 1'; })[0];
    if (!b || !b.on || b.model !== model.name) {
      b = s.blocks.eq = { on: true, model: model.name, params: {} };
      model.params.forEach(function (p) { b.params[p.name] = Number(p.default); });
      changes.push({ block: 'eq', model: model.name, on: true });
    }
    var report = [];
    model.params.forEach(function (p) {
      var m = /^([\d.]+)(k?)Hz$/.exec(p.name);
      if (!m) return;
      var hz = parseFloat(m[1]) * (m[2] ? 1000 : 1);
      var diff = bandDiff(target, measured, hz);
      if (Math.abs(diff) < 1) return;                        // within 1 dB: leave it
      var cur = Number(b.params[p.name] !== undefined ? b.params[p.name] : p.default);
      var step = Math.max(-MAX_EQ_STEP, Math.min(MAX_EQ_STEP, Math.round(diff * 0.7 / EQ_DB_PER_UNIT)));
      var v = Math.max(Math.max(p.min, -MAX_EQ), Math.min(Math.min(p.max, MAX_EQ), cur + step));
      if (v === cur) return;
      b.params[p.name] = v;
      changes.push({ block: 'eq', param: p.name, value: v });
      report.push(p.name + ' ' + (v > cur ? '+' : '') + Math.round((v - cur) * EQ_DB_PER_UNIT * 10) / 10 + ' dB');
    });
    var err = 0, n = 0;
    for (var i = 2; i < BANDS.length - 2; i++) { err += Math.abs(target[i] - measured[i]); n++; }
    return { spec: s, changes: changes, report: report, avgErrorDb: Math.round(err / n * 10) / 10 };
  }

  /** items: [{rmsDb, volume}] -> new volumes so they all play at the same loudness (the median). */
  function levelVolumes(items) {
    var live = items.filter(function (x) { return x && isFinite(x.rmsDb) && x.rmsDb > -70; });
    if (!live.length) return items.map(function (x) { return x ? x.volume : null; });
    var sorted = live.map(function (x) { return x.rmsDb; }).sort(function (a, b) { return a - b; });
    var target = sorted[Math.floor(sorted.length / 2)];
    return items.map(function (x) {
      if (!x || !isFinite(x.rmsDb) || x.rmsDb <= -70) return x ? x.volume : null;
      var delta = Math.max(-20, Math.min(20, Math.round((target - x.rmsDb) / VOL_DB_PER_UNIT)));
      return Math.max(10, Math.min(95, (x.volume === undefined ? 70 : x.volume) + delta));
    });
  }

  // ---------------------------------------------------------------- voice commands
  var NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, first: 1, second: 2, third: 3, fourth: 4, fifth: 5, top: 1, best: 1 };
  var TWEAKS = [
    [/\b(more|add|increase|raise|up) (the )?(gain|distortion|drive|dirt)\b|\bmore gain\b|\bheavier\b/, 'gain_up'],
    [/\b(less|reduce|decrease|lower|down) (the )?(gain|distortion|drive|dirt)\b|\bcleaner\b/, 'gain_down'],
    [/\bbrighter\b|\bmore (treble|top|highs)\b/, 'bright'],
    [/\bdarker\b|\bwarmer\b|\bless (treble|highs)\b/, 'dark'],
    [/\bmore mids?\b|\bmore middle\b/, 'mids_up'],
    [/\btighter\b|\bless bass\b/, 'tight'],
    [/\bmore (delay|echo)\b/, 'delay_up'], [/\bless (delay|echo)\b|\bno delay\b/, 'delay_down'],
    [/\bmore (reverb|verb|room|ambience)\b/, 'verb_up'], [/\bless (reverb|verb)\b|\bdrier\b/, 'verb_down'],
    [/\blouder\b|\bvolume up\b|\bturn (it )?up\b/, 'louder'], [/\bquieter\b|\bsofter\b|\bvolume down\b|\bturn (it )?down\b/, 'quieter']
  ];
  function num(word) { if (/^\d+$/.test(word)) return parseInt(word, 10); return NUM[word] || null; }
  /** Spoken text -> {cmd, ...}. Unknown text -> {cmd:'ask', text} (sent to the Tone AI). */
  function parseCommand(text) {
    var t = String(text || '').toLowerCase().replace(/[.,!?]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t) return { cmd: 'none' };
    if (/^(stop|cancel|quit|exit) (listening|voice)|^stop listening|^goodbye$/.test(t)) return { cmd: 'stop' };
    var m = /\b(?:preset|patch|program) (?:number )?(p ?)?(\d{1,3}|[a-z]+)\b/.exec(t);
    if (m && num(m[2])) return { cmd: 'preset', index: num(m[2]) - 1 };
    if (/\bnext (preset|patch|one|tone)\b|^next$/.test(t)) return { cmd: 'next' };
    if (/\b(previous|last|prior) (preset|patch|one|tone)\b|^(back|previous)$/.test(t)) return { cmd: 'prev' };
    m = /\b(?:load|play|use|try) (?:the )?(\w+)(?: one| tone)?\b/.exec(t);
    if (m && num(m[1]) && !/\b(song|by)\b/.test(t)) return { cmd: 'load', index: num(m[1]) - 1 };
    if (/^(save( it| this| the tone)?( to the pedal)?|keep (it|this))$/.test(t)) return { cmd: 'save' };
    if (/^(undo|go back|put it back|reset)$/.test(t)) return { cmd: 'undo' };
    if (/\b(start|play) (the )?(drums|beat|backing)\b/.test(t)) return { cmd: 'drums', on: true };
    if (/\bstop (the )?(drums|beat|backing)\b/.test(t)) return { cmd: 'drums', on: false };
    m = /\b(?:tempo|bpm|speed)(?: to)? (\d{2,3})\b|\b(\d{2,3}) bpm\b/.exec(t);
    if (m) return { cmd: 'tempo', bpm: parseInt(m[1] || m[2], 10) };
    if (/\b(tuner|tune)\b/.test(t) && t.split(' ').length < 4) return { cmd: 'unknown', text: t };
    for (var i = 0; i < TWEAKS.length; i++) if (TWEAKS[i][0].test(t) && t.split(' ').length <= 6) return { cmd: 'tweak', id: TWEAKS[i][1] };
    return { cmd: 'ask', text: String(text).trim() };
  }

  var api = { BANDS: BANDS, eqMatch: eqMatch, levelVolumes: levelVolumes, parseCommand: parseCommand, EQ_DB_PER_UNIT: EQ_DB_PER_UNIT };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMMatch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
