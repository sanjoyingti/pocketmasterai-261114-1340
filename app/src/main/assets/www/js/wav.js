/* WAV impulse response -> the pedal's User IR format (mono, 44.1 kHz, 512 int24 samples).
 * Same conversion as PocketCake's WavIr (MIT). */
(function (g) {
  'use strict';
  function tag(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

  function parse(bytes) {
    bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (bytes.length < 12 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') throw new Error('not a WAV file');
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var format = 1, channels = 1, rate = 44100, bits = 16, dataOff = -1, dataSize = 0, off = 12;
    while (off + 8 <= bytes.length) {
      var id = tag(bytes, off), size = dv.getUint32(off + 4, true), body = off + 8;
      if (id === 'fmt ' && body + 16 <= bytes.length) {
        format = dv.getUint16(body, true); channels = dv.getUint16(body + 2, true);
        rate = dv.getUint32(body + 4, true); bits = dv.getUint16(body + 14, true);
        if (format === 0xFFFE && body + 26 <= bytes.length) format = dv.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE
      } else if (id === 'data') { dataOff = body; dataSize = size; }
      off = body + size + (size & 1);
    }
    if (dataOff < 0) throw new Error('WAV has no audio data');
    if (rate < 8000 || rate > 192000) throw new Error('unsupported WAV sample rate ' + rate);
    if ([8, 16, 24, 32].indexOf(bits) < 0) throw new Error('unsupported WAV bit depth ' + bits);
    var bps = bits / 8, frame = bps * Math.max(1, channels);
    var n = Math.floor(Math.max(0, Math.min(bytes.length - dataOff, dataSize)) / frame), mono = new Float64Array(n);
    for (var f = 0; f < n; f++) {
      var sum = 0, b = dataOff + f * frame;
      for (var ch = 0; ch < channels; ch++) {
        var p = b + ch * bps, v;
        if (bits === 8) v = (bytes[p] - 128) / 128;
        else if (bits === 16) v = dv.getInt16(p, true) / 32768;
        else if (bits === 24) { var x = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16); v = ((x & 0x800000) ? x - 0x1000000 : x) / 8388608; }
        else v = format === 3 ? dv.getFloat32(p, true) : dv.getInt32(p, true) / 2147483648;
        sum += v;
      }
      mono[f] = sum / channels;
    }
    return { rate: rate, mono: mono };
  }
  function resample(src, from, to) {
    if (from === to || !src.length) return src;
    var n = Math.round(src.length * to / from), out = new Float64Array(n);
    for (var i = 0; i < n; i++) {
      var pos = i * from / to, lo = Math.floor(pos), fr = pos - lo;
      var a = lo < src.length ? src[lo] : 0, b = lo + 1 < src.length ? src[lo + 1] : 0;
      out[i] = a + (b - a) * fr;
    }
    return out;
  }
  /** WAV bytes -> {samples: Int32Array(512), peak, rate, length}. */
  function toDevice(bytes) {
    var a = parse(bytes), r = resample(a.mono, a.rate, 44100), out = new Int32Array(512), full = (1 << 23) - 1, peak = 0;
    for (var i = 0; i < 512; i++) {
      var s = i < r.length ? r[i] : 0;
      if (!isFinite(s)) throw new Error('the WAV contains invalid samples');
      peak = Math.max(peak, Math.abs(s));
      var q = Math.round(s * full);           // C# MidpointRounding.AwayFromZero
      if (Math.abs(s * full - Math.trunc(s * full)) === 0.5) q = s < 0 ? Math.floor(s * full) : Math.ceil(s * full);
      out[i] = Math.max(-full, Math.min(full, q));
    }
    if (peak < 1e-4) throw new Error('the IR is silent');
    return { samples: out, peak: peak, rate: a.rate, length: a.mono.length };
  }
  var api = { parse: parse, resample: resample, toDevice: toDevice };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMWav = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
