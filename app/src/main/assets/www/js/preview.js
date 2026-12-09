/* "Preview": hear a tone on the phone, without the pedal.
 *
 * Renders a guitar DI riff through an approximation of the tone's signal chain with the Web Audio API
 * (OfflineAudioContext): every block, model and knob in the tone is followed, but with generic
 * filters, waveshapers, delays and reverbs, not the Pocket Master's own algorithms. It gives a fair
 * idea of the character (clean / crunch / high gain, dark / bright, wet / dry), not the exact sound.
 * Output is levelled and limited so every preview plays at a safe, similar loudness.
 */
(function (g) {
  'use strict';
  var RATE = 44100;
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function num(v, d) { var n = parseFloat(v); return isNaN(n) ? d : n; }
  function knob(b, name, d) { var p = (b && b.params) || {}; return p[name] === undefined ? d : p[name]; }
  function lin(db) { return Math.pow(10, db / 20); }

  // ---------------------------------------------------------------- model characters
  // amp: drive range in dB, clipping style, mid-voicing, brightness; values chosen by ear for broad character
  // drive ranges are in dB of gain into a curve that saturates at 1 (a DI peaks near 0.9):
  // below about -6 dB stays clean, 0..12 dB is crunch, 20 dB and more is high gain.
  var AMPS = {
    'TWD Deluxe': { lo: -10, hi: 18, shape: 'soft', mid: 800, bright: 1 },
    'B-Man N': { lo: -12, hi: 14, shape: 'soft', mid: 500, bright: 0 },
    'B-Man B': { lo: -12, hi: 16, shape: 'soft', mid: 500, bright: 2 },
    'Dark Twin': { lo: -20, hi: 4, shape: 'soft', mid: 400, bright: 2, scoop: 3 },
    'Voks 30N': { lo: -10, hi: 16, shape: 'soft', mid: 1100, bright: 2 },
    'Voks 30TB': { lo: -6, hi: 20, shape: 'soft', mid: 1200, bright: 3 },
    'Jazz 120': { lo: -24, hi: -10, shape: 'clean', mid: 500, bright: 2, scoop: 2 },
    'Brit 45': { lo: -6, hi: 20, shape: 'soft', mid: 700, bright: 1 },
    'Brit 50JP': { lo: -4, hi: 24, shape: 'soft', mid: 750, bright: 1 },
    'Brit 800': { lo: 2, hi: 30, shape: 'hard', mid: 800, bright: 1 },
    'Sol 100 OD': { lo: 2, hi: 30, shape: 'hard', mid: 700, bright: 1 },
    'Sol 100 LD': { lo: 10, hi: 40, shape: 'hard', mid: 700, bright: 1, stages: 2 },
    'Dizzy VH': { lo: 10, hi: 40, shape: 'hard', mid: 600, bright: 0, stages: 2 },
    'Eng 120': { lo: 10, hi: 40, shape: 'hard', mid: 650, bright: 1, stages: 2 },
    'Eng Power': { lo: 12, hi: 42, shape: 'hard', mid: 600, bright: 1, stages: 2 },
    'Halen 51': { lo: 10, hi: 40, shape: 'hard', mid: 700, bright: 1, stages: 2 },
    'Calif DualV': { lo: 8, hi: 38, shape: 'hard', mid: 500, bright: 0, stages: 2 },
    'Calif DualM': { lo: 12, hi: 42, shape: 'hard', mid: 450, bright: 0, scoop: 3, stages: 2 },
    'Flyman B1+': { lo: 6, hi: 34, shape: 'hard', mid: 800, bright: 1 },
    'Bog XT': { lo: 8, hi: 38, shape: 'hard', mid: 700, bright: 1, stages: 2 },
    'A BassVT': { lo: -14, hi: 12, shape: 'soft', mid: 450, bright: 0 },
    'Voks Bass': { lo: -20, hi: -2, shape: 'soft', mid: 500, bright: 0 }
  };
  var CAPTURE = { lo: -4, hi: 26, shape: 'soft', mid: 750, bright: 1 };
  var DRIVES = {
    'Scream': { lo: -4, hi: 18, shape: 'soft', hump: 720, hp: 300 },
    'Butter OD': { lo: -6, hi: 14, shape: 'soft', hump: 0, hp: 120 },
    'JP Dist': { lo: 6, hi: 32, shape: 'hard', hump: 0, hp: 150 },
    'Shark': { lo: 8, hi: 34, shape: 'hard', hump: 900, hp: 200 },
    'Dark Mouse': { lo: 4, hi: 32, shape: 'hard', hump: 0, hp: 120 },
    'Grey Fuzz': { lo: 8, hi: 30, shape: 'fuzz', hump: 0, hp: 60 },
    'Red Fuzz': { lo: 12, hi: 36, shape: 'fuzz', hump: 0, hp: 90 },
    'Bass Drive': { lo: -4, hi: 20, shape: 'soft', hump: 0, hp: 40 }
  };
  var REVERBS = { Air: 0.5, Room: 1.0, Hall: 2.6, Church: 4.5, 'Plate 1': 2.0, 'Plate 2': 2.2, Spring: 1.6, Light: 2.4, Ocean: 6, Dream: 4 };

  // ---------------------------------------------------------------- building blocks
  // The WaveShaper input range [-1, 1] stands for [-R, R]; the curve f(u) has slope 1 at 0 and
  // saturates near 1, so gain before it decides how hard the stage is driven.
  var R = 64, curves = {};
  function curve(shape) {
    if (curves[shape]) return curves[shape];
    var n = 16384, c = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var u = (i * 2 / (n - 1) - 1) * R, y;
      if (shape === 'hard') y = u / Math.pow(1 + Math.pow(Math.abs(u), 4), 0.25);
      else if (shape === 'fuzz') y = u >= 0 ? Math.tanh(u * 1.3) : -0.8 * Math.tanh(-u * 0.9);
      else if (shape === 'clean') y = u / Math.pow(1 + Math.pow(Math.abs(u / 1.4), 2.5), 0.4) * 1.0;
      else y = Math.tanh(u);
      c[i] = y;
    }
    curves[shape] = c;
    return c;
  }
  function filt(ctx, type, f, q, gainDb) {
    var b = ctx.createBiquadFilter();
    b.type = type; b.frequency.value = clamp(f, 10, RATE / 2 - 100);
    if (q !== undefined) b.Q.value = q;
    if (gainDb !== undefined) b.gain.value = gainDb;
    return b;
  }
  function gain(ctx, v) { var n = ctx.createGain(); n.gain.value = v; return n; }
  function series(nodes) { for (var i = 0; i + 1 < nodes.length; i++) nodes[i].connect(nodes[i + 1]); return { input: nodes[0], output: nodes[nodes.length - 1] }; }
  function lfo(ctx, rate, depth, target, type) {
    var o = ctx.createOscillator(); o.type = type || 'sine'; o.frequency.value = rate;
    var d = gain(ctx, depth); o.connect(d); d.connect(target); o.start(0);
  }
  /** dry/wet around an effect path */
  function mixed(ctx, buildWet, wet, dry) {
    var inp = gain(ctx, 1), out = gain(ctx, 1), w = buildWet();
    inp.connect(gain(ctx, 1)).connect(w.input);
    var wg = gain(ctx, wet), dg = gain(ctx, dry);
    w.output.connect(wg); wg.connect(out);
    inp.connect(dg); dg.connect(out);
    return { input: inp, output: out };
  }
  function shaperStage(ctx, driveDb, shape) {
    var pre = gain(ctx, lin(driveDb) / R), ws = ctx.createWaveShaper();
    ws.curve = curve(shape); ws.oversample = '4x';
    return series([pre, ws]);
  }

  // ---------------------------------------------------------------- blocks
  function modDelay(ctx, baseMs, depthMs, rate, fb) {
    var inp = gain(ctx, 1), d = ctx.createDelay(0.05);
    d.delayTime.value = baseMs / 1000;
    lfo(ctx, rate, depthMs / 1000, d.delayTime);
    inp.connect(d);
    if (fb) { var f = gain(ctx, fb); d.connect(f); f.connect(d); }
    return { input: inp, output: d };
  }
  function fxBlock(ctx, b) {
    var m = b.model, depth = num(knob(b, 'Depth', 50), 50) / 100, rate = num(knob(b, 'Rate', 1), 1);
    switch (m) {
      case 'COMP 1': case 'COMP 2': {
        var c = ctx.createDynamicsCompressor(), s = num(knob(b, 'Sustain', 50), 50);
        c.threshold.value = -8 - s * 0.32; c.ratio.value = 4 + s * 0.08; c.knee.value = 6;
        c.attack.value = m === 'COMP 2' ? 0.001 + num(knob(b, 'Attack', 50), 50) * 0.0003 : 0.005; c.release.value = 0.2;
        return series([c, gain(ctx, lin(s * 0.18 + (num(knob(b, 'Vol', 50), 50) - 50) * 0.2))]);
      }
      case 'Boost': {
        var gdb = num(knob(b, 'Gain', 50), 50) * 0.2 + (knob(b, '+3dB', 'off') === 'on' ? 3 : 0);
        return series([gain(ctx, lin(gdb)), filt(ctx, 'highshelf', 2500, undefined, knob(b, 'Bright', 'off') === 'on' ? 4 : 0)]);
      }
      case 'Touch Wah': case 'Auto Wah': {
        return mixed(ctx, function () {
          var bp = filt(ctx, 'bandpass', 900, 2 + num(knob(b, 'Q', 50), 50) / 12);
          lfo(ctx, m === 'Auto Wah' ? rate : 2.2, 650 * (m === 'Auto Wah' ? depth : num(knob(b, 'Range', 50), 50) / 100) + 50, bp.frequency, 'triangle');
          return series([bp, gain(ctx, 3)]);
        }, m === 'Touch Wah' ? num(knob(b, 'Mix', 70), 70) / 100 : 0.85, m === 'Touch Wah' ? 1 - num(knob(b, 'Mix', 70), 70) / 100 : 0.15);
      }
      case 'A-Chorus': case 'B-Chorus':
        return mixed(ctx, function () {
          var md = modDelay(ctx, m === 'B-Chorus' ? 18 : 12, 1 + depth * 5, rate, 0);
          return series([md.input, md.output, filt(ctx, 'lowpass', 2000 + num(knob(b, 'Tone', 50), 50) * 80)]);
        }, 0.5, 0.75);
      case 'Detune':
        return mixed(ctx, function () { return modDelay(ctx, 10, 0.6 + Math.abs(num(knob(b, 'Detune', 10), 10)) / 25, 0.6, 0); },
          num(knob(b, 'Wet', 50), 50) / 100, num(knob(b, 'Dry', 100), 100) / 100);
      case 'Flanger':
        return mixed(ctx, function () { return modDelay(ctx, 1.5 + num(knob(b, 'P.Delay', 30), 30) / 30, 1 + depth * 2.5, rate * 0.5, num(knob(b, 'F.Back', 40), 40) / 130); }, 0.6, 0.7);
      case 'Vibrato':
        return modDelay(ctx, 6, 0.5 + depth * 3, rate, 0);
      case 'Phaser': case 'Vibe': {
        return mixed(ctx, function () {
          var st = [], n = m === 'Vibe' ? 4 : 6;
          for (var i = 0; i < n; i++) { var a = filt(ctx, 'allpass', 600 + i * 150, 0.7); lfo(ctx, m === 'Vibe' ? rate * 0.6 : rate * 0.5, 450 * (m === 'Vibe' ? 0.5 + depth : 1), a.frequency); st.push(a); }
          return series(st);
        }, 0.6, 0.6);
      }
      case 'Tremolo': case 'Sine Trem': case 'Bias Trem': {
        var gn = gain(ctx, 1 - depth * 0.5);
        lfo(ctx, rate, depth * 0.5, gn.gain, m === 'Tremolo' ? 'triangle' : 'sine');
        return series([gn, gain(ctx, lin((num(knob(b, 'Vol', 50), 50) - 50) * 0.2))]);
      }
      case 'AC G':
        return series([filt(ctx, 'highpass', 180, 0.7), filt(ctx, 'peaking', 220, 1, num(knob(b, 'Body', 50), 50) * 0.12),
          filt(ctx, 'highshelf', 4000, undefined, num(knob(b, 'Top', 50), 50) * 0.16), gain(ctx, 0.9)]);
      default:   // Octave, Pitch: not previewed (passes the guitar through)
        return series([gain(ctx, 1)]);
    }
  }
  function drvBlock(ctx, b) {
    var d = DRIVES[b.model] || DRIVES.Scream;
    var amount = num(knob(b, 'Gain', knob(b, 'Fuzz', 50)), 50) / 100;
    var tone = num(knob(b, 'Tone', knob(b, 'Filter', 50)), 50) / 100;
    if (b.model === 'Dark Mouse') tone = 1 - tone;          // RAT filter knob: clockwise = darker
    var nodes = [filt(ctx, 'highpass', d.hp, 0.7)];
    if (d.hump) nodes.push(filt(ctx, 'peaking', d.hump, 0.9, 6));
    var st = shaperStage(ctx, d.lo + (d.hi - d.lo) * amount, d.shape);
    nodes.push(st.input, st.output, filt(ctx, 'lowpass', 1500 + tone * 6500, 0.7));
    nodes.push(gain(ctx, lin((num(knob(b, 'Vol', 60), 60) - 50) * 0.24) * (d.shape === 'fuzz' ? 0.5 : 0.6)));
    return series(nodes);
  }
  function ampBlock(ctx, b, spec) {
    var isCap = /^User Profile|^@capture/.test(b.model || ''), a = isCap ? CAPTURE : (AMPS[b.model] || AMPS['Brit 800']);
    var g1 = num(knob(b, 'Gain', knob(b, 'Gain 1', 50)), 50) / 100;
    if (b.params && b.params['Gain 2'] !== undefined) g1 = Math.max(g1, num(b.params['Gain 2'], 0) / 100) * 0.85 + Math.min(g1, num(b.params['Gain 2'], 0) / 100) * 0.15;
    var drive = a.lo + (a.hi - a.lo) * g1;
    var bright = (a.bright || 0) + (knob(b, 'Bright', 'off') === 'on' ? 3 : 0);
    var nodes = [filt(ctx, 'highpass', 70, 0.7), filt(ctx, 'highshelf', 1500, undefined, bright)];
    var stages = a.stages || 1;
    for (var s = 0; s < stages; s++) {
      var st = shaperStage(ctx, s === 0 ? drive - (stages > 1 ? 10 : 0) : 6 + Math.max(0, drive - 20) * 0.4, a.shape);
      nodes.push(st.input, st.output);
      if (stages > 1 && s === 0) nodes.push(filt(ctx, 'highpass', 160, 0.7));
    }
    var bass = num(knob(b, 'Bass', 50), 50), mid = num(knob(b, 'Middle', 50), 50), tre = num(knob(b, 'Treble', knob(b, 'Tone', 50)), 50);
    if (b.params && b.params['Tone Cut'] !== undefined) tre = 100 - num(b.params['Tone Cut'], 50) * 0.8;
    nodes.push(filt(ctx, 'lowshelf', 110, undefined, (bass - 50) * 0.24));
    nodes.push(filt(ctx, 'peaking', a.mid, 0.8, (mid - 50) * 0.26 - (a.scoop || 0)));
    nodes.push(filt(ctx, 'highshelf', 2400, undefined, (tre - 50) * 0.22));
    nodes.push(filt(ctx, 'highshelf', 4500, undefined, (num(knob(b, 'Pres', 50), 50) - 50) * 0.16));
    var power = shaperStage(ctx, -8 + g1 * 6, 'soft');
    nodes.push(power.input, power.output, filt(ctx, 'lowpass', 9000, 0.6));
    nodes.push(gain(ctx, lin((num(knob(b, 'Vol', 55), 55) - 55) * 0.2) * 0.7));
    return series(nodes);
  }
  function cabBlock(ctx, b, spec) {
    var name = String(b.model || ''), size = (/(\d)x(\d+)/.exec(name) || [0, 2, 12]);
    var count = +size[1], cone = +size[2];
    if (/^User IR|^@ir/.test(name)) { count = 4; cone = 12; }
    var reso = cone <= 8 ? 140 : cone <= 10 ? 115 : (count >= 4 ? 85 : 100);
    var top = cone <= 8 ? 4200 : cone <= 10 ? 5000 : (count >= 4 ? 5200 : 5600);
    if (/Jazz/.test(name)) top += 1200;
    var nodes = [filt(ctx, 'highpass', reso, 1.3), filt(ctx, 'peaking', count >= 4 ? 160 : 220, 1, count >= 4 ? 2.5 : 1),
      filt(ctx, 'peaking', /BritGN|Voks/.test(name) ? 1900 : 2600, 1.2, 3), filt(ctx, 'peaking', 700, 1, -1.5),
      filt(ctx, 'lowpass', top, 0.9), filt(ctx, 'lowpass', top * 1.4, 0.7),
      gain(ctx, lin((num(knob(b, 'Vol', 55), 55) - 55) * 0.2))];
    return series(nodes);
  }
  function eqBlock(ctx, b) {
    var nodes = [];
    Object.keys(b.params || {}).forEach(function (k) {
      var m = /^([\d.]+)\s*(k?)Hz$/i.exec(k);
      if (m) nodes.push(filt(ctx, 'peaking', parseFloat(m[1]) * (m[2] ? 1000 : 1), 1.1, clamp(num(b.params[k], 0), -50, 50) * 0.24));
    });
    nodes.push(gain(ctx, lin((num(knob(b, 'Vol', 50), 50) - 50) * 0.2)));
    return series(nodes);
  }
  function dlyBlock(ctx, b) {
    var m = b.model, ms = clamp(num(knob(b, 'Time', 350), 350), 20, 1000), fb = num(knob(b, 'F.Back', 30), 30) / 100;
    var mix = num(knob(b, 'Mix', 25), 25) / 100;
    return mixed(ctx, function () {
      var inp = gain(ctx, 1), d = ctx.createDelay(1.1), f = gain(ctx, Math.min(0.88, fb * 0.9));
      d.delayTime.value = ms / 1000;
      var color = filt(ctx, 'lowpass', /Analog|Tube|Mag|Warm/.test(m) ? 2600 : 9000, 0.6);
      if (m === 'Sweep') lfo(ctx, 0.2 + num(knob(b, 'S-Rate', 30), 30) / 40, 0.002 * num(knob(b, 'S-Depth', 40), 40) / 100, d.delayTime);
      if (/Tube|Mag/.test(m)) lfo(ctx, 0.7, 0.0008, d.delayTime);
      inp.connect(d); d.connect(color); color.connect(f); f.connect(d);
      return { input: inp, output: color };
    }, mix * 1.1, 1);
  }
  function irNoise(ctx, seconds, damp, seed) {
    var n = Math.max(1, Math.floor(seconds * RATE)), buf = ctx.createBuffer(2, n, RATE), s = seed || 1;
    for (var ch = 0; ch < 2; ch++) {
      var d = buf.getChannelData(ch), lp = 0, a = clamp(damp, 0, 0.95);
      for (var i = 0; i < n; i++) {
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        var w = (s / 0x7fffffff) * 2 - 1, env = Math.exp(-6.9 * i / n);
        lp = lp * (a * (i / n)) + w * (1 - a * (i / n));          // later = darker
        d[i] = lp * env * (i < 40 ? i / 40 : 1);
      }
    }
    return buf;
  }
  function rvbBlock(ctx, b) {
    var base = REVERBS[b.model] || 2, decay = num(knob(b, 'Decay', 40), 40) / 100;
    var secs = clamp(base * (0.35 + decay * 1.3), 0.2, 9);
    var damp = 0.25 + num(knob(b, 'Damp', 40), 40) / 160 + (b.model === 'Plate 2' ? 0.15 : 0);
    var mix = num(knob(b, 'Mix', 20), 20) / 100;
    return mixed(ctx, function () {
      var cv = ctx.createConvolver(); cv.normalize = true; cv.buffer = irNoise(ctx, secs, damp, 7);
      var pre = ctx.createDelay(0.1); pre.delayTime.value = b.model === 'Room' || b.model === 'Air' ? 0.004 : 0.018;
      var hp = filt(ctx, 'highpass', b.model === 'Spring' ? 400 : 150, 0.7);
      if (b.model === 'Spring') { var sp = filt(ctx, 'peaking', 2200, 3, 6); return series([pre, hp, sp, cv, gain(ctx, 0.9)]); }
      if (b.model === 'Light') return series([pre, hp, filt(ctx, 'highshelf', 3000, undefined, 6), cv, gain(ctx, 0.9)]);
      return series([pre, hp, cv, gain(ctx, 0.9)]);
    }, mix * 1.6, 1 - mix * 0.3);
  }
  function gateBlock(ctx, b) {
    var c = ctx.createDynamicsCompressor();       // gentle expander-like smoothing of the noise floor
    c.threshold.value = -60 + num(knob(b, 'THRE', 30), 30) * 0.2; c.ratio.value = 1.5; c.attack.value = 0.002; c.release.value = 0.1;
    return series([c]);
  }

  /** Render dry riff (AudioBuffer) through the tone spec -> Promise<AudioBuffer>. dry=true: guitar only. */
  async function render(OfflineCtx, riff, spec, dry) {
    var tail = 2.5, n = riff.length + Math.floor(tail * RATE);
    var ctx = new OfflineCtx(2, n, RATE);
    var src = ctx.createBufferSource(); src.buffer = riff;
    var head = gain(ctx, 1); src.connect(head);
    var last = head, notes = [];
    if (!dry) {
      (spec.chain || ['nr', 'fx1', 'drv', 'amp', 'ir', 'eq', 'fx2', 'dly', 'rvb']).forEach(function (k) {
        var b = spec.blocks[k];
        if (!b || !b.on) return;
        var blk;
        if (k === 'nr') blk = gateBlock(ctx, b);
        else if (k === 'fx1' || k === 'fx2') { blk = fxBlock(ctx, b); if (/^(Octave|Pitch)$/.test(b.model)) notes.push(b.model + ' is not included in the preview'); }
        else if (k === 'drv') blk = drvBlock(ctx, b);
        else if (k === 'amp') blk = ampBlock(ctx, b, spec);
        else if (k === 'ir') blk = cabBlock(ctx, b, spec);
        else if (k === 'eq') blk = eqBlock(ctx, b);
        else if (k === 'dly') blk = dlyBlock(ctx, b);
        else if (k === 'rvb') blk = rvbBlock(ctx, b);
        if (blk) { last.connect(blk.input); last = blk.output; }
      });
      // no amp and no cab: a raw distortion straight into headphones is harsh, so soften like a speaker would
      if (!(spec.blocks.ir && spec.blocks.ir.on) && !(spec.blocks.amp && /^User Profile|^@capture/.test(spec.blocks.amp.model || '') && spec.blocks.amp.on)) {
        var soft = filt(ctx, 'lowpass', 7000, 0.6); last.connect(soft); last = soft;
      }
    }
    var lim = ctx.createDynamicsCompressor();
    lim.threshold.value = -6; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.15;
    last.connect(lim); lim.connect(ctx.destination);
    src.start(0);
    var out = await ctx.startRendering();
    level(out);
    out.notes = notes;
    return out;
  }
  /** Same loudness for every preview (about -18 dB RMS), peaks kept below -1 dB. */
  function level(buf) {
    var sum = 0, peak = 0, n = buf.length, ch, i, d;
    for (ch = 0; ch < buf.numberOfChannels; ch++) {
      d = buf.getChannelData(ch);
      for (i = 0; i < n; i++) { var v = d[i]; if (!isFinite(v)) d[i] = v = 0; sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); }
    }
    var rms = Math.sqrt(sum / (n * buf.numberOfChannels));
    buf.rawRmsDb = rms > 1e-9 ? 20 * Math.log10(rms) : -200;   // loudness before levelling (for volume matching)
    if (rms < 1e-6) return;
    var k = Math.min(0.125 / rms, 0.89 / peak);
    for (ch = 0; ch < buf.numberOfChannels; ch++) { d = buf.getChannelData(ch); for (i = 0; i < n; i++) d[i] *= k; }
  }

  var api = { render: render, level: level, AMPS: AMPS, DRIVES: DRIVES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMPreview = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
