/* Drum backing: a small synthesized drum machine (kick, snare, hats, ride) that plays in time with
 * a song's tempo. The phone plays it, so with the pedal on USB it comes out of the pedal's
 * headphone output next to your guitar. The pedal's own drum machine has no published controls. */
(function (g) {
  'use strict';
  // 16 steps per bar (8 for 12/8-ish shuffle feel handled by swing). k kick, s snare, h hat, o open hat, r ride, c crash on step 0 of bar 1
  var STYLES = {
    rock:    { label: 'Rock',    swing: 0,    k: 'x.......x.x.....', s: '....x.......x...', h: 'x.x.x.x.x.x.x.x.' },
    ballad:  { label: 'Ballad',  swing: 0,    k: 'x.........x.....', s: '....x.......x...', h: 'x...x...x...x...', ride: true },
    shuffle: { label: 'Shuffle / blues', swing: 0.62, k: 'x.......x.......', s: '....x.......x...', h: 'x.xxx.xxx.xxx.xx' },
    funk:    { label: 'Funk',    swing: 0.08, k: 'x..x..x...x..x..', s: '....x..x.x..x...', h: 'xxxxxxxxxxxxxxxx', o: '..............x.' },
    metal:   { label: 'Metal',   swing: 0,    k: 'xxxxxxxxxxxxxxxx', s: '....x.......x...', h: 'x...x...x...x...', ride: true },
    pop:     { label: 'Pop',     swing: 0,    k: 'x...x...x...x...', s: '....x.......x...', h: '..x...x...x...x.' },
    halftime:{ label: 'Half-time', swing: 0,  k: 'x.........x.....', s: '........x.......', h: 'x.x.x.x.x.x.x.x.' }
  };

  function Machine() { this.ctx = null; this.timer = null; this.playing = false; this.bpm = 100; this.style = 'rock'; this.volume = 0.7; this.onBeat = null; }
  var M = Machine.prototype;

  M._noise = function () {
    if (this._nb) return this._nb;
    var len = this.ctx.sampleRate, b = this.ctx.createBuffer(1, len, len), d = b.getChannelData(0), seed = 12345;
    for (var i = 0; i < len; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; d[i] = seed / 0x3fffffff - 1; }
    return (this._nb = b);
  };
  M._kick = function (t, v) {
    var c = this.ctx, o = c.createOscillator(), gn = c.createGain();
    o.frequency.setValueAtTime(150, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    gn.gain.setValueAtTime(0.0001, t); gn.gain.exponentialRampToValueAtTime(v, t + 0.004); gn.gain.exponentialRampToValueAtTime(0.0001, t + 0.42);
    o.connect(gn); gn.connect(this.out); o.start(t); o.stop(t + 0.45);
  };
  M._snare = function (t, v) {
    var c = this.ctx, n = c.createBufferSource(), f = c.createBiquadFilter(), gn = c.createGain();
    n.buffer = this._noise(); f.type = 'bandpass'; f.frequency.value = 1800; f.Q.value = 0.7;
    gn.gain.setValueAtTime(v * 0.8, t); gn.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
    n.connect(f); f.connect(gn); gn.connect(this.out); n.start(t, Math.random() * 0.5); n.stop(t + 0.22);
    var o = c.createOscillator(), og = c.createGain();
    o.frequency.setValueAtTime(220, t); o.frequency.exponentialRampToValueAtTime(160, t + 0.08);
    og.gain.setValueAtTime(v * 0.5, t); og.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
    o.connect(og); og.connect(this.out); o.start(t); o.stop(t + 0.12);
  };
  M._hat = function (t, v, open, ride) {
    var c = this.ctx, n = c.createBufferSource(), f = c.createBiquadFilter(), gn = c.createGain(), len = open ? 0.28 : ride ? 0.45 : 0.05;
    n.buffer = this._noise(); f.type = ride ? 'bandpass' : 'highpass'; f.frequency.value = ride ? 5200 : 7500; if (ride) f.Q.value = 2;
    gn.gain.setValueAtTime(v * (ride ? 0.22 : 0.3), t); gn.gain.exponentialRampToValueAtTime(0.0001, t + len);
    n.connect(f); f.connect(gn); gn.connect(this.out); n.start(t, Math.random() * 0.5); n.stop(t + len + 0.02);
  };
  M._crash = function (t, v) {
    var c = this.ctx, n = c.createBufferSource(), f = c.createBiquadFilter(), gn = c.createGain();
    n.buffer = this._noise(); f.type = 'highpass'; f.frequency.value = 4000;
    gn.gain.setValueAtTime(v * 0.35, t); gn.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
    n.connect(f); f.connect(gn); gn.connect(this.out); n.start(t); n.stop(t + 1.7);
  };

  /** Start (or restart with new settings). ctx: an AudioContext. */
  M.start = function (ctx, opts) {
    this.stop();
    opts = opts || {};
    this.ctx = ctx; this.bpm = Math.max(40, Math.min(240, Math.round(opts.bpm || this.bpm)));
    this.style = STYLES[opts.style] ? opts.style : this.style;
    if (opts.volume !== undefined) this.volume = opts.volume;
    this.out = ctx.createGain(); this.out.gain.value = this.volume;
    var comp = ctx.createDynamicsCompressor(); comp.threshold.value = -10; comp.ratio.value = 4;
    this.out.connect(comp); comp.connect(ctx.destination); this._comp = comp;
    this.step = 0; this.bar = 0; this.next = ctx.currentTime + 0.12; this.playing = true;
    var self = this;
    this.timer = setInterval(function () { self._schedule(); }, 25);
    this._schedule();
  };
  M._schedule = function () {
    var st = STYLES[this.style], c = this.ctx, sixteenth = 60 / this.bpm / 4;
    while (this.next < c.currentTime + 0.12) {
      var i = this.step, t = this.next;
      if (st.swing && i % 2 === 1) t += sixteenth * (st.swing > 0.5 ? (st.swing - 0.5) * 2 * 0.66 : st.swing);
      var accent = i % 4 === 0 ? 1 : 0.7;
      if (st.k[i] === 'x') this._kick(t, 0.9);
      if (st.s[i] === 'x') this._snare(t, 0.85);
      if (st.ride) { if (i % 2 === 0) this._hat(t, accent, false, true); }
      else if (st.o && st.o[i] === 'x') this._hat(t, accent, true);
      else if (st.h[i] === 'x') this._hat(t, accent * (i % 2 ? 0.7 : 1));
      if (i === 0 && this.bar % 8 === 0) this._crash(t, 0.8);
      if (i % 4 === 0 && this.onBeat) { var cb = this.onBeat, beat = i / 4, bar = this.bar; setTimeout(function () { cb(beat, bar); }, Math.max(0, (t - c.currentTime) * 1000)); }
      this.next += sixteenth;
      this.step = (this.step + 1) % 16;
      if (this.step === 0) this.bar++;
    }
  };
  M.stop = function () {
    if (this.timer) clearInterval(this.timer);
    this.timer = null; this.playing = false;
    if (this.out) { try { this.out.gain.setTargetAtTime(0, this.ctx.currentTime, 0.02); var o = this.out, cp = this._comp; setTimeout(function () { o.disconnect(); cp.disconnect(); }, 300); } catch (e) { /* closed */ } }
    this.out = null;
  };
  M.setVolume = function (v) { this.volume = v; if (this.out) this.out.gain.value = v; };

  /** Tap tempo helper: times in ms -> BPM or null. */
  function tapBpm(times) {
    if (times.length < 3) return null;
    var d = []; for (var i = 1; i < times.length; i++) d.push(times[i] - times[i - 1]);
    d = d.slice(-6).sort(function (a, b) { return a - b; });
    var mid = d[Math.floor(d.length / 2)];
    return mid > 0 ? Math.max(40, Math.min(240, Math.round(60000 / mid))) : null;
  }
  /** A style guess from what the AI / analyser says about the song. */
  function guessStyle(text, bpm) {
    text = String(text || '').toLowerCase();
    if (/metal|thrash|djent/.test(text)) return 'metal';
    if (/blues|shuffle|swing|texas/.test(text)) return 'shuffle';
    if (/funk|disco|nile/.test(text)) return 'funk';
    if (/ballad|slow|clean intro/.test(text) || (bpm && bpm < 75)) return 'ballad';
    if (/pop/.test(text)) return 'pop';
    return 'rock';
  }

  var api = { STYLES: STYLES, Machine: Machine, tapBpm: tapBpm, guessStyle: guessStyle };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMDrums = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
