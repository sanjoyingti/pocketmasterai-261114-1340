/* A simulated Pocket Master that answers SysEx like the real unit (port of the upstream test double).
 * Used by the automated tests and by the app's Demo mode (no hardware attached). */
(function (g) {
  'use strict';
  var P = (typeof require !== 'undefined') ? require('./protocol.js') : g.PMProtocol;

  function defaultPreset(dm, name) {
    var st = { name: name, codes: {}, params: {}, mask: 0x19F, chain: [0, 1, 2, 3, 4, 5, 6, 7, 8], volume: 75 };
    dm.blocks.forEach(function (b) {
      var m = dm.models[b.key][0];
      st.codes[b.module] = m.code; st.params[b.module] = {};
      m.params.forEach(function (p) { st.params[b.module][p.alg] = Number(p.default); });
    });
    var c = dm.models.clone[0];
    st.codes[9] = c.code; st.params[9] = {};
    c.params.forEach(function (p) { st.params[9][p.alg] = Number(p.default); });
    return st;
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function rec(tag, data) { return [tag & 255, tag >> 8, data.length & 255, data.length >> 8].concat(Array.from(data)); }

  function FakePedal(dm, opts) {
    opts = opts || {};
    this.dm = dm; this.sent = []; this.onData = null; this.onClosed = null; this.opened = false;
    this.slots = [];
    var names = ['PoketMastr', 'Sweet OD', 'Chill CLN', 'Neo Soul', 'UK Metal', 'TwigiBlues', 'Rockstage', 'UKInvasion', 'G Force', 'Kyoto Solo'];
    for (var i = 0; i < P.PRESET_COUNT; i++) this.slots.push(defaultPreset(dm, opts.plainNames ? ((i === 0 || i === 9) ? '' : 'Slot ' + (i + 1)) : (names[i] || (i < 50 ? 'User ' + (i + 1) : 'Factory ' + (i - 49)))));
    this.current = 3;
    this.edit = clone(this.slots[this.current]);
    this.drop = [];            // per multi-packet reply: packet indexes to lose (like flaky USB MIDI)
    this.chunk = opts.chunk || 0;  // deliver the byte stream in pieces of this size (0 = whole messages)
    this.sync = !!opts.sync;
    this.name = opts.name || 'Pocket Master (demo)';
    this.irNames = ['', '', '', '', '']; this.cloneNames = ['', '', '', '', ''];
    this.irData = []; this.cloneData = []; this.upload = null; this.dropAcks = null;
  }
  var F = FakePedal.prototype;
  F.list = function () { return Promise.resolve([{ id: 'demo', name: this.name }]); };
  F.open = function () { this.opened = true; return Promise.resolve(); };
  F.close = function () { this.opened = false; };

  F._modelByCode = function (module, code) {
    var key = module === 9 ? 'clone' : this.dm.blocks.filter(function (b) { return b.module === module; })[0].key;
    var ms = this.dm.models[key];
    if (ms.length === 1) return ms[0];
    return ms.filter(function (m) { return module === 9 ? (m.code & 0xFFFFFF) === (code & 0xFFFFFF) : (m.code >>> 0) === (code >>> 0); })[0];
  };
  F._deliver = function (bytes) {
    var self = this, parts = [];
    if (this.chunk) for (var i = 0; i < bytes.length; i += this.chunk) parts.push(bytes.slice(i, i + this.chunk));
    else parts.push(bytes);
    var go = function () { parts.forEach(function (p) { if (self.onData) self.onData(new Uint8Array(p)); }); };
    if (this.sync) go(); else setTimeout(go, 0);
  };
  F.reply = function (payload, packets) {
    payload = Array.from(payload); packets = packets || 1;
    var size = Math.ceil(payload.length / packets), lost = (packets > 1 && this.drop.length) ? this.drop.shift() : [], out = [];
    for (var i = 0; i < packets; i++) {
      if (lost.indexOf(i) >= 0) continue;
      out.push(0xF0); out = out.concat(P.build(payload.slice(i * size, (i + 1) * size), packets, i)); out.push(0xF7);
    }
    this._deliver(out);
  };
  /** Same layout as a real dump (see tests/fixtures/dump_real_p34.json). */
  F.dump = function () {
    var st = this.edit, params = new Uint8Array(P.PARAM_STRIDE * 10), m, a;
    for (m in st.params) for (a in st.params[m]) params.set(P.f32(st.params[m][a]), P.PARAM_STRIDE * m + 4 * a);
    var codes = [];
    for (m = 0; m < 10; m++) codes = codes.concat(P.u32(st.codes[m]));
    var hdr = rec(1, P.u32(2)).concat(rec(2, [0x0a, 0x45, 0x4d, 0x51]));
    var g0 = rec(0x1001, P.u32(10)).concat(rec(0x1002, P.u32(8)), rec(0x1003, P.u32(2)));
    var g1 = rec(P.T_VOLUME, P.u32(st.volume)).concat(rec(P.T_TEMPO, P.u32(120)));
    var g2 = rec(P.T_STATES, P.u32(st.mask)).concat(rec(P.T_CHAIN, st.chain.concat([9])), rec(P.T_EFFECTS, codes), rec(P.T_PARAMS, params));
    var body = rec(0, g0).concat(rec(1, g1), rec(2, g2), rec(3, [0, 0, 0, 0, 0, 0, 0, 0]));
    return [P.GET, P.Q_CURRENT_DUMP, 0xFF, 0x00, hdr.length & 255, hdr.length >> 8].concat(hdr, body);
  };
  F.names = function () {
    var b = [P.GET, P.Q_PRESET_NAMES];
    this.slots.forEach(function (s, i) {
      b = b.concat(P.u32(i), s.name ? P.encodeName(s.name) : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]);
    });
    return b.concat([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  };
  F.slotReply = function (kind, names) {
    var b = [P.GET, kind, 0, 0, 0, 0, 0];
    names.forEach(function (n) { var rec = new Array(16).fill(0); P.asciiName(n, 15).forEach(function (c, i) { rec[i] = c; }); b = b.concat(rec); });
    this.reply(b);
  };
  /** One piece of a User IR / capture upload. */
  F._piece = function (f) {
    var up = this.upload;
    if (!up || up.total !== f.total || (f.index === 0 && Object.keys(up.parts).some(function (k) { return k !== '0'; }))) up = this.upload = { total: f.total, parts: {} };
    var dropped = this.dropped || (this.dropped = {});
    if (this.dropAcks && this.dropAcks.indexOf(f.index) >= 0 && !dropped[f.index]) { dropped[f.index] = 1; up.parts[f.index] = f.payload; return; }
    up.parts[f.index] = f.payload;
    this.reply([P.ACK, P.CMD_ACK, 0]);
    if (Object.keys(up.parts).length !== up.total) return;
    var blob = [];
    for (var i = 0; i < up.total; i++) blob = blob.concat(Array.from(up.parts[i]));
    this.upload = null;
    var slot = blob[6], name = '';
    for (var k = 10; k < 10 + (blob[1] === 0x25 ? 15 : 10) && blob[k]; k++) name += String.fromCharCode(blob[k]);
    if (blob[0] === 0x11 && blob[1] === 0x21) { this.irNames[slot] = name; this.irData[slot] = blob.slice(74); this.reply([0x12, 0x1B, 0x04, 0x00]); }
    else if (blob[0] === 0x11 && blob[1] === 0x25) { this.cloneNames[slot] = name; this.cloneData[slot] = blob.slice(74); this.reply([0x12, 0x1B, 0x03, 0x00]); }
  };
  /** Transport interface: receives one complete F0..F7 message. */
  F.send = function (msg) {
    if (msg[0] !== 0xF0 || msg[msg.length - 1] !== 0xF7) throw new Error('not a SysEx message');
    var f = P.parseFrame(Array.from(msg.slice(1, -1)));
    if (!f.crcOk) throw new Error('bad CRC sent to the pedal');
    this.sent.push(f);
    if (f.total > 1) { this._piece(f); return; }
    var p = f.payload, cmd = p[1], self = this;
    if (p[0] === P.GET) {
      if (cmd === P.Q_CURRENT_INDEX) this.reply([P.GET, P.CMD_SELECT, this.current, 0, 0, 0]);
      else if (cmd === P.Q_CURRENT_DUMP) this.reply(this.dump(), 26);
      else if (cmd === P.Q_PRESET_NAMES) this.reply(this.names(), 106);
      else if (cmd === P.Q_IR_NAMES) this.slotReply(cmd, this.irNames);
      else if (cmd === P.Q_CLONE_NAMES) this.slotReply(cmd, this.cloneNames);
      else if (cmd === P.Q_SESSION) this.reply([P.GET, P.Q_SESSION, 0, 0]);
      return;
    }
    var u = function (o) { return P.rdU32(p, o); };
    if (cmd === P.CMD_SELECT) { this.current = u(2); this.edit = clone(this.slots[this.current]); }
    else if (cmd === P.CMD_STATE) {
      var m = u(2);
      this.edit.mask = u(6) ? (this.edit.mask | (1 << m)) : (this.edit.mask & ~(1 << m));
    } else if (cmd === P.CMD_EFFECT) {
      var mod = u(2), code = u(10), model = this._modelByCode(mod, code);
      if (!model) throw new Error('pedal got an unknown effect code 0x' + code.toString(16) + ' for module ' + mod);
      this.edit.codes[mod] = code; this.edit.params[mod] = {};
      model.params.forEach(function (q) { self.edit.params[mod][q.alg] = Number(q.default); });
    } else if (cmd === P.CMD_PARAM) {
      (this.edit.params[u(2)] || (this.edit.params[u(2)] = {}))[u(6)] = P.rdF32(p, 10);
    } else if (cmd === P.CMD_CHAIN) this.edit.chain = Array.from(p.slice(2, 11));
    else if (cmd === P.CMD_PRESET_VOLUME) this.edit.volume = p[6];
    else if (cmd === P.CMD_SAVE) {
      var idx = u(2);
      this.slots[idx] = clone(this.edit);
      this.slots[idx].name = P.decodeName(p.slice(6, 16));
      this.current = idx;
      this.reply([P.ACK, P.CMD_ACK, 0]);
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = { FakePedal: FakePedal }; else g.PMFake = { FakePedal: FakePedal };
})(typeof globalThis !== 'undefined' ? globalThis : this);
