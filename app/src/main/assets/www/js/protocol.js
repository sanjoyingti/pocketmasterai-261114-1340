/* Wire format of the Sonicake Pocket Master SysEx protocol (USB MIDI).
 *
 * This is a line-by-line port of pocket-master-mcp's protocol.py, which in turn is based on the
 * reverse-engineering work in PocketEdit (github.com/suckyble/PocketEdit).
 *
 * Every message is F0 <body> F7. The body is a logical frame in which every byte is sent
 * nibble-expanded (0xAB -> 0x0A 0x0B):
 *     logical frame = [crc, total, index, length, payload[length]]
 * crc = CRC-8/SMBus (poly 0x07, init 0) over total..payload.
 */
(function (g) {
  'use strict';
  var P = {};

  P.SET = 0x11; P.GET = 0x12; P.ACK = 0x14;
  P.CMD_GLOBAL = 0x11; P.CMD_PRESET_VOLUME = 0x42; P.CMD_SELECT = 0x43; P.CMD_CHAIN = 0x44;
  P.CMD_EFFECT = 0x47; P.CMD_PARAM = 0x48; P.CMD_STATE = 0x49; P.CMD_SAVE = 0x4A; P.CMD_ACK = 0x08;
  P.Q_GLOBALS = 0x10; P.Q_IR_NAMES = 0x20; P.Q_CLONE_NAMES = 0x24; P.Q_PRESET_NAMES = 0x40;
  P.Q_CURRENT_DUMP = 0x41; P.Q_CURRENT_INDEX = 0x43; P.Q_MODIFIED = 0x45;

  P.MODULES = ['NR', 'FX1', 'DRV', 'AMP', 'IR', 'EQ', 'FX2', 'DLY', 'RVB'];
  P.CLONE_MODULE = 9; P.AMP_MODE_MODULE = 9; P.FIXED_BLOCK = [2, 3, 4, 5];
  P.USER_PRESETS = 50; P.FACTORY_PRESETS = 50; P.PRESET_COUNT = 100; P.NAME_LEN = 10;

  P.T_STATES = 0x3001; P.T_CHAIN = 0x3002; P.T_EFFECTS = 0x3003; P.T_PARAMS = 0x3004;
  P.T_VOLUME = 0x2001; P.T_TEMPO = 0x2002; P.PARAM_STRIDE = 32;

  P.crc8 = function (data) {
    var crc = 0;
    for (var i = 0; i < data.length; i++) {
      crc ^= data[i];
      for (var k = 0; k < 8; k++) crc = (crc & 0x80) ? (((crc << 1) ^ 0x07) & 0xFF) : ((crc << 1) & 0xFF);
    }
    return crc;
  };

  P.expand = function (data) {
    var out = [];
    for (var i = 0; i < data.length; i++) out.push((data[i] >> 4) & 0x0F, data[i] & 0x0F);
    return out;
  };

  P.collapse = function (data) {
    if (data.length % 2) throw new Error('nibble-expanded data must have an even length');
    var out = new Uint8Array(data.length / 2);
    for (var i = 0; i < data.length; i += 2) {
      if (data[i] > 0x0F || data[i + 1] > 0x0F) throw new Error('not nibble-expanded data');
      out[i / 2] = (data[i] << 4) | data[i + 1];
    }
    return out;
  };

  function pack(fn, v) {
    var dv = new DataView(new ArrayBuffer(4));
    dv[fn](0, v, true);
    return [dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)];
  }
  P.u32 = function (v) { return pack('setUint32', v >>> 0); };
  P.i32 = function (v) { return pack('setInt32', Math.trunc(v)); };
  P.f32 = function (v) { return pack('setFloat32', Number(v)); };
  P.rdU32 = function (b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; };
  P.rdU16 = function (b, o) { return b[o] | (b[o + 1] << 8); };
  P.rdF32 = function (b, o) {
    return new DataView(new Uint8Array([b[o], b[o + 1], b[o + 2], b[o + 3]]).buffer).getFloat32(0, true);
  };

  /** SysEx data bytes (without F0/F7) for a payload. */
  P.build = function (payload, total, index) {
    if (payload.length > 255) throw new Error('payload too long for one packet');
    var body = [total === undefined ? 1 : total, index || 0, payload.length].concat(Array.from(payload));
    return P.expand([P.crc8(body)].concat(body));
  };

  /** Parse SysEx data (without F0/F7) -> {total, index, payload, crcOk, kind, command}. */
  P.parseFrame = function (data) {
    var b = P.collapse(Array.from(data));
    if (b.length < 4) throw new Error('frame too short');
    var payload = b.slice(4);
    var f = { total: b[1], index: b[2], payload: payload,
              crcOk: P.crc8(b.slice(1)) === b[0] && b[3] === payload.length };
    f.command = payload.length >= 2 ? payload[1] : null;
    f.type = payload.length >= 2 ? payload[0] : null;
    return f;
  };

  P.hexToBytes = function (h) {
    h = String(h).replace(/\s+/g, '');
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  };
  P.bytesToHex = function (b) {
    var s = '';
    for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return s;
  };

  /** '8080F0....F7' (PocketEdit/BLE notation) -> SysEx data without F0/F7. */
  P.hexToSysexData = function (h) {
    var raw = Array.from(P.hexToBytes(h));
    if (raw[0] === 0x80 && raw[1] === 0x80) raw = raw.slice(2);
    if (raw[0] === 0xF0) raw = raw.slice(1);
    if (raw[raw.length - 1] === 0xF7) raw = raw.slice(0, -1);
    return raw;
  };

  // --- command builders ----------------------------------------------------
  P.query = function (kind) { return P.build([P.GET, kind]); };

  P.selectPreset = function (index) {
    if (!(index >= 0 && index < P.PRESET_COUNT)) throw new Error('preset index must be 0..99');
    return P.build([P.SET, P.CMD_SELECT].concat(P.u32(index)));
  };
  P.moduleState = function (module, on) {
    return P.build([P.SET, P.CMD_STATE].concat(P.u32(module), P.u32(on ? 1 : 0)));
  };
  P.ampMode = function (clone) { return P.moduleState(P.AMP_MODE_MODULE, clone); };
  P.selectEffect = function (module, code) {
    return P.build([P.SET, P.CMD_EFFECT].concat(P.u32(module), P.u32(module), P.u32(code)));
  };
  P.setParam = function (module, alg, value) {
    return P.build([P.SET, P.CMD_PARAM].concat(P.u32(module), P.u32(alg), P.f32(value)));
  };
  P.validateChain = function (order) {
    var sorted = order.slice().sort(function (a, b) { return a - b; });
    for (var i = 0; i < 9; i++) if (sorted[i] !== i || order.length !== 9) {
      throw new Error('chain must contain each of the 9 modules exactly once');
    }
    var k = order.indexOf(2);
    if (order[k + 1] !== 3 || order[k + 2] !== 4 || order[k + 3] !== 5) {
      throw new Error('DRV, AMP, IR and EQ form a fixed block and must stay together in this order');
    }
  };
  P.setChain = function (order) {
    P.validateChain(order);
    return P.build([P.SET, P.CMD_CHAIN].concat(order, [P.AMP_MODE_MODULE]));
  };
  P.presetVolume = function (value) {
    value = Math.trunc(value);
    if (!(value >= 0 && value <= 100)) throw new Error('preset volume must be 0..100');
    return P.build([P.SET, P.CMD_PRESET_VOLUME, 0x01, 0x20, 0x01, 0x00, value]);
  };
  P.GLOBALS = { // name: [group, sub-id, min, max]
    global_volume: [2, 2, 0, 100], input_level: [1, 3, -20, 20], fx_rec_level: [1, 4, -20, 20],
    monitor_level: [2, 4, -20, 20], bt_rec_level: [5, 4, -20, 20]
  };
  P.setGlobal = function (name, value) {
    var gl = P.GLOBALS[name];
    if (!gl) throw new Error("unknown global setting '" + name + "'");
    value = Math.trunc(value);
    if (!(value >= gl[2] && value <= gl[3])) throw new Error(name + ' must be ' + gl[2] + '..' + gl[3]);
    return P.build([P.SET, P.CMD_GLOBAL, gl[0], gl[1], 0, 0].concat(P.i32(value)));
  };
  P.encodeName = function (name) {
    if (!name || name.length > P.NAME_LEN) throw new Error('preset names are 1..10 characters');
    var out = [];
    for (var i = 0; i < name.length; i++) {
      var c = name.charCodeAt(i);
      if (c < 0x20 || c > 0x7E) throw new Error('preset names must be plain ASCII (letters, digits, punctuation)');
      out.push(c);
    }
    while (out.length < P.NAME_LEN) out.push(0);
    return out;
  };
  P.savePreset = function (index, name) {
    if (!(index >= 0 && index < P.USER_PRESETS)) throw new Error('only user presets P01..P50 can be written');
    return P.build([P.SET, P.CMD_SAVE].concat(P.u32(index), P.encodeName(name), [0, 0, 0]));
  };

  // --- preset labels ---------------------------------------------------------
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  P.presetLabel = function (index) {
    return index < P.USER_PRESETS ? 'P' + pad2(index + 1) : 'F' + pad2(index - P.USER_PRESETS + 1);
  };
  P.presetIndex = function (label) {
    var s = String(label).trim().toUpperCase(), n;
    if (/^[PU]\d+$/.test(s)) { n = parseInt(s.slice(1), 10); if (n >= 1 && n <= 50) return n - 1; }
    else if (/^F\d+$/.test(s)) { n = parseInt(s.slice(1), 10); if (n >= 1 && n <= 50) return 50 + n - 1; }
    else if (/^\d+$/.test(s) && parseInt(s, 10) < 100) return parseInt(s, 10);
    throw new Error("bad preset '" + label + "': use P01..P50 (user), F01..F50 (factory)");
  };

  // --- decoding ----------------------------------------------------------------
  P.decodeName = function (b) {
    var out = '';
    for (var i = 0; i < Math.min(b.length, P.NAME_LEN); i++) {
      if (b[i] === 0) break;
      out += (b[i] >= 0x20 && b[i] <= 0x7E) ? String.fromCharCode(b[i]) : '?';
    }
    return out.replace(/\s+$/, '');
  };
  function isNameBlock(b) {
    if (b.length !== P.NAME_LEN || b[0] === 0) return false;
    var padding = false;
    for (var i = 0; i < b.length; i++) {
      if (padding) { if (b[i] !== 0) return false; }
      else if (b[i] === 0) padding = true;
      else if (b[i] < 0x20 || b[i] > 0x7E) return false;
    }
    return true;
  }
  P.scanNames = function (payload) {
    var out = [], i = 0;
    while (i + P.NAME_LEN <= payload.length) {
      var block = payload.slice(i, i + P.NAME_LEN);
      if (isNameBlock(block)) { out.push([i, P.decodeName(block)]); i += P.NAME_LEN; } else i++;
    }
    return out;
  };
  P.NAME_RECORD = 20;
  /** Decode the reply to Q_PRESET_NAMES -> {slot index: name}. */
  P.presetNameRecords = function (payload) {
    var out = {}, start = (payload[0] === P.GET && payload[1] === P.Q_PRESET_NAMES) ? 2 : 0;
    for (var o = start; o <= payload.length - P.NAME_RECORD; o += P.NAME_RECORD) {
      var idx = P.rdU32(payload, o);
      if (idx >= P.PRESET_COUNT) break;
      out[idx] = P.decodeName(payload.slice(o + 4, o + P.NAME_RECORD));
    }
    return out;
  };
  P.slotNames = function (payload, count, maxLen) {
    var out = [], ml = maxLen || 10;
    for (var i = 0; i < (count || 5); i++) {
      if (payload.length < 17 + 16 * i) break;
      var raw = payload.slice(7 + 16 * i, Math.min(payload.length, 7 + 16 * i + ml)), name = '';
      for (var k = 0; k < raw.length && raw[k]; k++) name += (raw[k] >= 0x20 && raw[k] <= 0x7E) ? String.fromCharCode(raw[k]) : '?';
      out.push(name.replace(/\s+$/, ''));
    }
    return out;
  };
  P.parseRecords = function (buf, start, end) {
    var out = [], o = start;
    while (o + 4 <= end) {
      var tag = P.rdU16(buf, o), ln = P.rdU16(buf, o + 2);
      if (o + 4 + ln > end) break;
      out.push({ offset: o, tag: tag, data: buf.slice(o + 4, o + 4 + ln) });
      o += 4 + ln;
    }
    return out;
  };
  /** Flatten the dump into {tag: data}. Header records get tags 0xF000 | tag. */
  P.parseDump = function (payload) {
    if (payload[0] !== P.GET || payload[1] !== P.Q_CURRENT_DUMP || payload.length < 6) {
      throw new Error('not an edit-buffer dump');
    }
    var hdrLen = P.rdU16(payload, 4), tags = {};
    P.parseRecords(payload, 6, 6 + hdrLen).forEach(function (r) { tags[0xF000 | r.tag] = r.data; });
    P.parseRecords(payload, 6 + hdrLen, payload.length).forEach(function (grp) {
      P.parseRecords(grp.data, 0, grp.data.length).forEach(function (r) { tags[r.tag] = r.data; });
    });
    return tags;
  };
  P.dumpFields = function (payload) {
    var t = P.parseDump(payload), out = { tags: t }, i;
    if (t[P.T_EFFECTS]) {
      out.codes = [];
      for (i = 0; i + 4 <= t[P.T_EFFECTS].length; i += 4) out.codes.push(P.rdU32(t[P.T_EFFECTS], i));
    }
    if (t[P.T_PARAMS]) out.params = t[P.T_PARAMS];
    if (t[P.T_STATES]) out.mask = P.rdU32(t[P.T_STATES], 0);
    if (t[P.T_CHAIN]) {
      var ch = Array.from(t[P.T_CHAIN].slice(0, 9)), s = ch.slice().sort(function (a, b) { return a - b; });
      if (s.length === 9 && s.every(function (v, k) { return v === k; })) out.chain = ch;
    }
    if (t[P.T_VOLUME]) out.volume = P.rdU32(t[P.T_VOLUME], 0);
    if (t[P.T_TEMPO]) out.tempo = P.rdU32(t[P.T_TEMPO], 0);
    return out;
  };
  P.paramFromBlock = function (block, module, alg) {
    var o = P.PARAM_STRIDE * module + 4 * alg;
    return block.length >= o + 4 ? P.rdF32(block, o) : null;
  };

  // --- User IR / User Profile (amp capture) slot writes -------------------------------------
  // Byte layouts from PocketCake (github.com/aisk/PocketCake, MIT), checked there against
  // captures of the official app. A blob is cut into 19-byte pieces, each sent as one frame
  // (total = piece count, index = piece number); the pedal ACKs every piece and, when the
  // flash write is done, sends a commit notice (12 1B 04 for IRs, 12 1B 03 for captures).
  P.Q_SESSION = 0x30;
  P.UPLOAD_PIECE = 19;
  P.IR_TAPS = 512; P.IR_RATE = 44100; P.IR_FULL = (1 << 23) - 1;
  P.USER_SLOTS = 5;
  P.IR_NAME_MAX = 10; P.CLONE_NAME_MAX = 15;
  P.COMMIT_IR = [0x12, 0x1B, 0x04]; P.COMMIT_CLONE = [0x12, 0x1B, 0x03];

  function slotCheck(slot) { if (!(slot >= 0 && slot < P.USER_SLOTS)) throw new Error('user slot must be 1..5'); }
  P.asciiName = function (name, max) {
    var out = [];
    String(name || '').split('').forEach(function (c) { var k = c.charCodeAt(0); if (k >= 0x20 && k < 0x7F && out.length < max) out.push(k); });
    return out;
  };
  /** Split a blob into upload frames (SysEx data without F0/F7). */
  P.uploadFrames = function (blob) {
    var total = Math.ceil(blob.length / P.UPLOAD_PIECE), out = [];
    if (total > 255) throw new Error('upload too large');
    for (var i = 0; i < total; i++) out.push(P.build(Array.from(blob.slice(i * P.UPLOAD_PIECE, (i + 1) * P.UPLOAD_PIECE)), total, i));
    return out;
  };
  /** 512 int24 samples (44.1 kHz) -> User IR upload blob. */
  P.irBlob = function (slot, name, samples) {
    slotCheck(slot);
    if (samples.length !== P.IR_TAPS) throw new Error('an IR must have exactly 512 samples');
    var blob = new Uint8Array(74 + P.IR_TAPS * 4);
    blob[0] = 0x11; blob[1] = 0x21; blob[6] = slot; blob[8] = 0x10; blob[9] = 0x0A;
    blob.set(P.asciiName(name, P.IR_NAME_MAX), 10);
    var dv = new DataView(blob.buffer);
    for (var i = 0; i < P.IR_TAPS; i++) dv.setInt32(74 + i * 4, Math.max(-P.IR_FULL, Math.min(P.IR_FULL, samples[i] | 0)), true);
    return blob;
  };
  /** .clo capture bytes -> User Profile upload blob. */
  P.cloneBlob = function (slot, name, clo) {
    slotCheck(slot);
    var blob = new Uint8Array(74 + clo.length);
    blob[0] = 0x11; blob[1] = 0x25; blob[6] = slot; blob[9] = 0x0F;
    blob.set(P.asciiName(name, P.CLONE_NAME_MAX), 10);
    blob.set(clo, 74);
    return blob;
  };
  P.hasSeq = function (payload, seq) {
    outer: for (var i = 0; i + seq.length <= payload.length; i++) {
      for (var k = 0; k < seq.length; k++) if (payload[i + k] !== seq[k]) continue outer;
      return true;
    }
    return false;
  };
  P.isAck = function (f) { return f.type === P.ACK && f.command === P.CMD_ACK; };

  // .clo capture container (8840 bytes; the upload variant keeps 512 of the 2048 post-filter taps)
  P.CLO_SIZE = 8840; P.CLO_UPLOAD_TAPS = 512;
  P.cloEncode = function (prof, tapsB) {
    tapsB = tapsB || 2048;
    var size = 648 + tapsB * 4, buf = new Uint8Array(size), dv = new DataView(buf.buffer), i;
    dv.setUint32(0, 0x49535456, true); dv.setUint32(4, size, true); dv.setUint32(20, size - 136, true); dv.setFloat64(24, 1.0, true);
    for (i = 0; i < 5 && i < prof.biquad.length; i++) dv.setFloat64(64 + i * 8, prof.biquad[i], true);
    for (i = 0; i < 4 && i < prof.gains.length; i++) dv.setFloat32(104 + i * 4, prof.gains[i], true);
    dv.setUint32(124, 128, true); dv.setUint32(128, 128, true); dv.setUint32(132, tapsB, true);
    for (i = 0; i < 128 && i < prof.arrayA.length; i++) dv.setFloat32(136 + i * 4, prof.arrayA[i], true);
    for (i = 0; i < tapsB && i < prof.arrayB.length; i++) dv.setFloat32(648 + i * 4, prof.arrayB[i], true);
    dv.setUint16(8, P.crc16modbus(buf, 12, size), false);
    return buf;
  };
  P.cloDecode = function (bytes) {
    if (bytes.length !== P.CLO_SIZE) throw new Error('a .clo file has ' + P.CLO_SIZE + ' bytes');
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), i;
    if (dv.getUint32(0, true) !== 0x49535456) throw new Error('not a .clo file');
    if (dv.getUint16(8, false) !== P.crc16modbus(bytes, 12, P.CLO_SIZE)) throw new Error('.clo checksum mismatch');
    var o = { biquad: [], gains: [], arrayA: [], arrayB: [] };
    for (i = 0; i < 5; i++) o.biquad.push(dv.getFloat64(64 + i * 8, true));
    for (i = 0; i < 4; i++) o.gains.push(dv.getFloat32(104 + i * 4, true));
    for (i = 0; i < 128; i++) o.arrayA.push(dv.getFloat32(136 + i * 4, true));
    for (i = 0; i < 2048; i++) o.arrayB.push(dv.getFloat32(648 + i * 4, true));
    return o;
  };

  P.crc16modbus = function (bytes, from, to) {
    var crc = 0xFFFF;
    for (var i = from || 0; i < (to === undefined ? bytes.length : to); i++) {
      crc ^= bytes[i];
      for (var k = 0; k < 8; k++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xA001) : (crc >>> 1);
    }
    return crc;
  };

  // --- Bluetooth LE (BLE-MIDI characteristic) ----------------------------------------
  // The pedal uses the BLE-MIDI service but a simplified packet: 80 80 F0 <data> F7 (no timestamp
  // before F7), exactly what PocketEdit sends and receives. So the app frames packets itself.
  P.BLE_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
  P.BLE_CHARACTERISTIC = '7772e5db-3868-4112-a1a9-f2669d106bf3';
  /** One complete F0..F7 message -> BLE packets (one packet when it fits in maxLen bytes). */
  P.bleWrap = function (msg, maxLen) {
    msg = Array.from(msg); maxLen = Math.max(8, maxLen || 512);
    if (msg.length + 2 <= maxLen) return [[0x80, 0x80].concat(msg)];
    var out = [[0x80, 0x80].concat(msg.slice(0, maxLen - 2))], o = maxLen - 2;
    while (o < msg.length) { out.push([0x80].concat(msg.slice(o, o + maxLen - 1))); o += maxLen - 1; }
    return out;
  };
  /** One BLE notification -> plain MIDI bytes. Accepts the pedal's simplified packets and
   *  standard BLE-MIDI (timestamp bytes before F0 / F7). SysEx data here is always < 0x10. */
  P.bleUnwrap = function (pkt, st) {
    st = st || {};                       // st.open: a SysEx continues from the previous packet
    var out = [];
    for (var i = 1; i < pkt.length; i++) {
      var b = pkt[i];
      if (b < 0x80) out.push(b);
      else if (b === 0xF0) { if (pkt[i + 1] === 0xF0) continue; st.open = true; out.push(b); }
      else if (b === 0xF7) { if (!st.open || pkt[i + 1] === 0xF7) continue; st.open = false; out.push(b); }
      // any other byte >= 0x80 is a timestamp
    }
    return out;
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = P; else g.PMProtocol = P;
})(typeof globalThis !== 'undefined' ? globalThis : this);
