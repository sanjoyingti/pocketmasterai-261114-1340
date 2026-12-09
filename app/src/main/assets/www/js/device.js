/* Connection to a Sonicake Pocket Master and the operations built on top of it.
 * Port of pocket-master-mcp's device.py: same commands, same order, same timing rules.
 *
 * transport = { list(): Promise<[{id, name}]>, open(id): Promise, close(): void,
 *               send(Uint8Array - one complete F0..F7 message): void, onData: fn(Uint8Array) }
 */
(function (g) {
  'use strict';
  var P = (typeof require !== 'undefined') ? require('./protocol.js') : g.PMProtocol;

  var PORT_HINTS = ['pocket', 'sonicake', 'sonic master', 'qme'];
  var BLOCK_ALIASES = {
    gate: 'nr', noisegate: 'nr', ng: 'nr', noise: 'nr',
    fx: 'fx1', effect1: 'fx1', pre: 'fx1', comp: 'fx1', wah: 'fx1',
    drive: 'drv', od: 'drv', dist: 'drv', distortion: 'drv', overdrive: 'drv', fuzz: 'drv',
    amplifier: 'amp', clone: 'amp',
    cab: 'ir', cabinet: 'ir', impulse: 'ir',
    equalizer: 'eq',
    effect2: 'fx2', mod: 'fx2', modulation: 'fx2', post: 'fx2',
    delay: 'dly', echo: 'dly',
    reverb: 'rvb', rev: 'rvb', verb: 'rvb'
  };

  function norm(s) { return String(s).toLowerCase().replace(/[\s\-_.()\/]/g, ''); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function now() { return Date.now(); }

  /** Collects the packets of multi-packet responses (same `total`, indexes 0..total-1). */
  function Reassembler(ttlMs) { this.pending = {}; this.started = {}; this.ttl = ttlMs || 1000; }
  Reassembler.prototype.feed = function (f, t) {
    if (f.total <= 1) return f;
    t = t === undefined ? now() : t;
    if (f.index === 0 || t - (this.started[f.total] === undefined ? t : this.started[f.total]) > this.ttl) {
      this.pending[f.total] = {};
      this.started[f.total] = t;
    }
    var parts = this.pending[f.total] || (this.pending[f.total] = {});
    if (this.started[f.total] === undefined) this.started[f.total] = t;
    parts[f.index] = f;
    if (Object.keys(parts).length === f.total) {
      delete this.pending[f.total]; delete this.started[f.total];
      var len = 0, i, ok = true;
      for (i = 0; i < f.total; i++) { len += parts[i].payload.length; ok = ok && parts[i].crcOk; }
      var payload = new Uint8Array(len), o = 0;
      for (i = 0; i < f.total; i++) { payload.set(parts[i].payload, o); o += parts[i].payload.length; }
      return { total: 1, index: 0, payload: payload, crcOk: ok,
               type: payload.length >= 2 ? payload[0] : null, command: payload.length >= 2 ? payload[1] : null };
    }
    return null;
  };

  function PocketMaster(deviceMap, transport, opts) {
    opts = opts || {};
    this.map = deviceMap;
    this.blocks = {};
    for (var i = 0; i < deviceMap.blocks.length; i++) this.blocks[deviceMap.blocks[i].key] = deviceMap.blocks[i];
    this.transport = transport;
    this.sendGap = opts.sendGap === undefined ? 20 : opts.sendGap;     // ms between messages
    this.replyTimeout = opts.replyTimeout || 1500;
    this.dumpTimeout = opts.dumpTimeout || 1500;
    this.namesTimeout = opts.namesTimeout || 2500;
    this.retries = opts.retries === undefined ? 2 : opts.retries;
    this.connected = false;
    this.portName = null;
    this.rx = [];              // [{seq, frame}] complete (reassembled) frames
    this.seq = 0;
    this.waiters = [];
    this.asm = new Reassembler();
    this.sx = null;            // SysEx bytes being collected from the byte stream
    this.current = null;       // current preset index
    this.modified = null;
    this.state = null;         // mirror of the edit buffer
    this.names = {};
    this.listeners = [];
    this._queue = Promise.resolve();
    var self = this;
    transport.onData = function (bytes) { self.feedBytes(bytes); };
    transport.onClosed = function () { self._dropped(); };
  }
  var D = PocketMaster.prototype;

  D.on = function (fn) { this.listeners.push(fn); };
  D._emit = function (what) {
    for (var i = 0; i < this.listeners.length; i++) { try { this.listeners[i](what); } catch (e) { /* ui error */ } }
  };
  /** Run operations one after another so two actions never interleave their messages. */
  D.exclusive = function (fn) {
    var run = this._queue.then(fn, fn);
    this._queue = run.then(function () {}, function () {});
    return run;
  };

  // ---------------------------------------------------------------- MIDI
  /** Raw MIDI byte stream -> SysEx messages (USB MIDI may deliver them in arbitrary chunks). */
  D.feedBytes = function (bytes) {
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      if (b === 0xF0) this.sx = [];
      else if (b === 0xF7) { if (this.sx) { var d = this.sx; this.sx = null; this._onSysex(d); } }
      else if (b >= 0xF8) { /* real-time byte, may appear anywhere */ }
      else if (b >= 0x80) this.sx = null;
      else if (this.sx) this.sx.push(b);
    }
  };
  D._onSysex = function (data) {
    var f;
    try { f = P.parseFrame(data); } catch (e) { return; }
    f = this.asm.feed(f);
    if (!f) return;
    var entry = { seq: ++this.seq, frame: f };
    this.rx.push(entry);
    if (this.rx.length > 500) this.rx.splice(0, this.rx.length - 500);
    try { this._track(f); } catch (e) { /* unknown notification */ }
    for (var i = this.waiters.length - 1; i >= 0; i--) {
      var w = this.waiters[i];
      if (entry.seq > w.since && w.pred(f)) { this.waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(f); }
    }
  };
  D._dropped = function () {
    if (!this.connected) return;
    this.connected = false; this.portName = null;
    this._emit('connection');
  };
  D._sysex = function (data) {
    if (!this.connected && !this._opening) return Promise.reject(new Error('Pocket Master is not connected'));
    var msg = new Uint8Array(data.length + 2);
    msg[0] = 0xF0; msg.set(data, 1); msg[msg.length - 1] = 0xF7;
    this.transport.send(msg);
    return sleep(Math.max(this.sendGap, this.transport.gap || 0));
  };
  D._waitFrame = function (since, pred, timeout) {
    for (var i = 0; i < this.rx.length; i++) {
      if (this.rx[i].seq > since && pred(this.rx[i].frame)) return Promise.resolve(this.rx[i].frame);
    }
    var self = this;
    return new Promise(function (resolve) {
      var w = { since: since, pred: pred, resolve: resolve };
      w.timer = setTimeout(function () {
        var k = self.waiters.indexOf(w);
        if (k >= 0) self.waiters.splice(k, 1);
        resolve(null);
      }, timeout);
      self.waiters.push(w);
    });
  };
  /** Send a query and return the first matching reply; the query is re-sent if no reply arrives. */
  D._request = async function (kind, pred, timeout, retries) {
    pred = pred || function (f) { return f.type !== P.ACK; };
    retries = retries === undefined ? this.retries : retries;
    for (var attempt = 0; attempt <= retries; attempt++) {
      var since = this.seq;
      await this._sysex(P.query(kind));
      var f = await this._waitFrame(since, pred, timeout || this.replyTimeout);
      if (f) return f;
    }
    return null;
  };
  D._send = async function (data, waitAck, timeout) {
    var since = this.seq;
    await this._sysex(data);
    if (!waitAck) return null;
    var f = await this._waitFrame(since, function (x) { return x.type === P.ACK && x.command === P.CMD_ACK; },
                                  timeout || 3000);
    return f ? (f.payload.length > 2 && f.payload[2] === 0) : null;
  };

  /** Find the Pocket Master among the MIDI devices, open it and read its state. */
  D.connect = function (hint) {
    var self = this;
    return this.exclusive(async function () {
      var hints = hint ? [hint] : PORT_HINTS, seen = [], lastErr = null;
      function ordered(ports) {
        var match = null, i, h;
        for (h = 0; h < hints.length && !match; h++) {
          for (i = 0; i < ports.length; i++) {
            if (String(ports[i].name).toLowerCase().indexOf(hints[h].toLowerCase()) >= 0) { match = ports[i]; break; }
          }
        }
        return match ? [match].concat(ports.filter(function (p) { return p !== match; })) : ports;
      }
      async function tryAll(ports) {
        var candidates = ordered(ports);
        for (var i = 0; i < candidates.length; i++) {
          seen.push(candidates[i].name);
          try {
            self._opening = true;
            await self.transport.open(candidates[i].id);
            if (await self._probe()) {
              self.connected = true; self._opening = false;
              self.portName = candidates[i].name;
              self.link = candidates[i].link || 'usb';
              try { await self._refresh(); } catch (e) { /* state is read again on demand */ }
              self._emit('connection');
              return true;
            }
          } catch (e) { lastErr = e; }
          self._opening = false;
          self._close();
        }
        return false;
      }
      self._close();
      // 1. wired devices; 2. whatever else the transport can find (Bluetooth scan)
      if (await tryAll(await self.transport.list())) return self.portName;
      if (self.transport.listMore) {
        var more = [];
        try { more = await self.transport.listMore(); } catch (e) { lastErr = e; }
        if (await tryAll(more)) return self.portName;
      }
      if (!seen.length) {
        throw new Error((self.transport.notFound || 'No USB MIDI device found. Plug the Pocket Master into the phone with a USB cable (OTG) and switch it on.') +
          (lastErr ? ' (' + lastErr.message + ')' : ''));
      }
      throw new Error('Pocket Master did not answer. Devices seen: ' + seen.join(', ') +
        (lastErr ? ' (' + lastErr.message + ')' : '') + '. Check that the unit is on and close to the phone.');
    });
  };
  /** True if something on the open port answers a "current preset" query with a valid frame. */
  D._probe = async function () {
    for (var attempt = 0; attempt < 3; attempt++) {
      var since = this.seq;
      await this._sysex(P.query(P.Q_CURRENT_INDEX));
      if (await this._waitFrame(since, function (f) { return f.crcOk; }, 700)) return true;
    }
    return false;
  };
  D._close = function () {
    try { this.transport.close(); } catch (e) { /* already closed */ }
    this.connected = false; this.portName = null;
  };
  D.disconnect = function () {
    var self = this;
    return this.exclusive(async function () { self._close(); self.state = null; self._emit('connection'); });
  };

  // ----------------------------------------------------- model / parameter maps
  D.block = function (name) {
    var key = BLOCK_ALIASES[norm(name)] || norm(name);
    if (!this.blocks[key]) throw new Error("unknown block '" + name + "'");
    return this.blocks[key];
  };
  D.models = function (key) { return this.map.models[key] || []; };
  /** Resolve a model name/id for a block -> {pool, model}; pool is 'clone' for captured-amp profiles. */
  D.findModel = function (key, model) {
    var pools = key === 'amp' ? ['amp', 'clone'] : [key], want = norm(model), p, i, ms;
    for (p = 0; p < pools.length; p++) {
      ms = this.models(pools[p]);
      for (i = 0; i < ms.length; i++) {
        if (norm(ms[i].name) === want || String(ms[i].id) === String(model).trim()) return { pool: pools[p], model: ms[i] };
      }
    }
    for (p = 0; p < pools.length; p++) {
      var hits = this.models(pools[p]).filter(function (m) { return want && norm(m.name).indexOf(want) >= 0; });
      if (hits.length === 1) return { pool: pools[p], model: hits[0] };
    }
    throw new Error("unknown model '" + model + "' for " + key);
  };
  D.modelByCode = function (module, code) {
    var i, ms;
    if (module === P.CLONE_MODULE) {
      ms = this.models('clone');
      for (i = 0; i < ms.length; i++) if ((ms[i].code & 0xFFFFFF) === (code & 0xFFFFFF)) return ms[i];
      return null;
    }
    var key = this._moduleKey(module);
    ms = this.models(key);
    if (ms.length === 1) return ms[0];
    for (i = 0; i < ms.length; i++) if ((ms[i].code >>> 0) === (code >>> 0)) return ms[i];
    return null;
  };
  D._moduleKey = function (module) {
    for (var i = 0; i < this.map.blocks.length; i++) if (this.map.blocks[i].module === module) return this.map.blocks[i].key;
    return 'm' + module;
  };

  PocketMaster.paramSpec = function (model, knob) {
    var want = norm(knob), i;
    for (i = 0; i < model.params.length; i++) if (norm(model.params[i].name) === want) return model.params[i];
    if (/^\d+$/.test(String(knob).trim())) {
      i = parseInt(knob, 10);
      if (i >= 1 && i <= model.params.length) return model.params[i - 1];
    }
    throw new Error(model.name + " has no parameter '" + knob + "'");
  };
  PocketMaster.encodeValue = function (p, value) {
    var v, i;
    if (p.type === 'switch') {
      if (typeof value === 'string') {
        v = value.trim().toLowerCase();
        if (['on', 'true', 'yes', '1'].indexOf(v) >= 0) return 1;
        if (['off', 'false', 'no', '0'].indexOf(v) >= 0) return 0;
        throw new Error(p.name + ' is a switch: use on/off');
      }
      return value ? 1 : 0;
    }
    if (p.type === 'select') {
      if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
        for (i = 0; i < p.options.length; i++) if (norm(p.options[i]) === norm(value)) return i;
        throw new Error(p.name + ' options: ' + p.options.join(', '));
      }
      i = parseInt(value, 10);
      if (!(i >= 0 && i < p.options.length)) throw new Error(p.name + ' options: ' + p.options.join(', '));
      return i;
    }
    v = Number(value);
    var lo = p.min === undefined ? 0 : p.min, hi = p.max === undefined ? 100 : p.max, step = p.step === undefined ? 1 : p.step;
    if (isNaN(v) || v < lo || v > hi) throw new Error(p.name + ' must be ' + lo + '..' + hi + ', got ' + value);
    if (step) v = Math.round((lo + Math.round((v - lo) / step) * step) * 10000) / 10000;
    return v;
  };
  PocketMaster.displayValue = function (p, v) {
    if (v === null || v === undefined) return null;
    if (p.type === 'switch') return v >= 0.5 ? 'on' : 'off';
    if (p.type === 'select') {
      var i = Math.round(v);
      return (i >= 0 && i < p.options.length) ? p.options[i] : i;
    }
    var step = p.step === undefined ? 1 : p.step;
    return Number.isInteger(step) ? Math.round(v) : Math.round(v * 100) / 100;
  };
  function defaults(model) {
    var out = {};
    model.params.forEach(function (q) { out[q.name] = PocketMaster.displayValue(q, q.default); });
    return out;
  }

  // ------------------------------------------------------------- state mirror
  /** Update the mirror from notifications the unit sends (knob turns, preset changes on the pedal). */
  D._track = function (f) {
    var p = f.payload, cmd = f.command, self = this;
    if (f.type !== P.SET && f.type !== P.GET) return;
    if (cmd === P.CMD_SELECT && p.length >= 3) {
      if (this.current !== p[2]) { this.current = p[2]; this._emit('preset'); }
    } else if (cmd === P.Q_MODIFIED && p.length >= 3) this.modified = !!p[2];
    if (!this.state) return;
    var blocks = this.state.blocks || (this.state.blocks = {}), mod, key;
    if (cmd === P.CMD_STATE && p.length >= 10) {
      mod = P.rdU32(p, 2); var val = P.rdU32(p, 6);
      if (mod === P.AMP_MODE_MODULE) this.state.amp_mode = val ? 'clone' : 'normal';
      else if (mod < 9) (blocks[this._moduleKey(mod)] || (blocks[this._moduleKey(mod)] = {})).on = !!val;
      this._emit('state');
    } else if (cmd === P.CMD_EFFECT && p.length >= 10) {
      mod = P.rdU32(p, 2);
      var m = this.modelByCode(mod, P.rdU32(p, p.length - 4));
      if (m && (mod < 9 || mod === P.CLONE_MODULE)) {
        key = mod === P.CLONE_MODULE ? 'amp' : this._moduleKey(mod);
        var entry = blocks[key] || (blocks[key] = {});
        entry.model = m.name; entry.params = defaults(m);
        this._emit('state');
      }
    } else if (cmd === P.CMD_PARAM && p.length >= 14) {
      mod = P.rdU32(p, 2); var alg = P.rdU32(p, 6);
      key = mod === P.CLONE_MODULE ? 'amp' : this._moduleKey(mod);
      var pool = mod === P.CLONE_MODULE ? 'clone' : key, name = (blocks[key] || {}).model;
      var mm = this.models(pool).filter(function (x) { return x.name === name; })[0];
      var q = mm ? mm.params.filter(function (x) { return x.alg === alg; })[0] : null;
      if (q) {
        (blocks[key].params || (blocks[key].params = {}))[q.name] = PocketMaster.displayValue(q, P.rdF32(p, 10));
        self._emit('state');
      }
    }
  };

  // ---------------------------------------------------------------- reading
  D._readCurrentIndex = async function () {
    var f = await this._request(P.Q_CURRENT_INDEX, function (x) { return x.command === P.CMD_SELECT && x.payload.length >= 3; });
    if (!f) f = await this._request(P.Q_CURRENT_INDEX);
    if (f && f.payload.length >= 3 && f.payload[2] < P.PRESET_COUNT) this.current = f.payload[2];
    return this.current;
  };
  D._readDump = async function () {
    var f = await this._request(P.Q_CURRENT_DUMP, function (x) { return x.payload.length > 200; }, this.dumpTimeout);
    if (!f) throw new Error('the Pocket Master did not send the preset data');
    return f.payload;
  };
  D.decodeDump = function (payload) {
    var d = P.dumpFields(payload), out = {}, self = this;
    var mask = d.mask === undefined ? null : d.mask;
    var clone = mask === null ? null : !!(mask & (1 << P.CLONE_MODULE));
    if (d.chain) out.chain = d.chain.map(function (m) { return P.MODULES[m]; });
    if (clone !== null) out.amp_mode = clone ? 'clone' : 'normal';
    if (d.volume !== undefined) out.preset_volume = d.volume;
    if (d.tempo !== undefined) out.tempo_bpm = d.tempo;
    var codes = d.codes || [], params = d.params || new Uint8Array(0), blocks = {};
    this.map.blocks.forEach(function (b) {
      var mod = b.module, src = (mod === 3 && clone) ? P.CLONE_MODULE : mod;
      var code = src < codes.length ? codes[src] : null;
      var model = code !== null ? self.modelByCode(src, code) : null, entry = {};
      if (mask !== null) entry.on = !!(mask & (1 << mod));
      if (!model) entry.model = code !== null ? 'unknown (code 0x' + code.toString(16) + ')' : 'unknown';
      else {
        entry.model = model.name; entry.params = {};
        model.params.forEach(function (q) {
          entry.params[q.name] = PocketMaster.displayValue(q, P.paramFromBlock(params, src, q.alg));
        });
      }
      blocks[b.key] = entry;
    });
    out.blocks = blocks;
    return out;
  };
  /** Read preset number + edit buffer from the unit into `state`. */
  D._refresh = async function () {
    var idx = await this._readCurrentIndex();
    var st = this.decodeDump(await this._readDump());
    if (idx !== null && idx !== undefined) {
      st.preset = P.presetLabel(idx);
      if (this.names[idx] !== undefined) st.name = this.names[idx];
    }
    this.state = st;
    this._emit('state');
    return st;
  };
  D.refresh = function () { var s = this; return this.exclusive(function () { return s._refresh(); }); };
  D._readNames = async function () {
    var f = await this._request(P.Q_PRESET_NAMES, function (x) { return x.payload.length > 100; }, this.namesTimeout);
    if (!f) throw new Error('the Pocket Master did not send the preset names');
    var names = P.presetNameRecords(f.payload), keys = Object.keys(names).map(Number);
    var seqOk = keys.every(function (k, i) { return k === i; });
    if (keys.length < P.PRESET_COUNT / 2 || !seqOk) {
      names = {};
      P.scanNames(f.payload).forEach(function (n, i) { names[i] = n[1]; });
    }
    this.names = {};
    for (var k in names) if (Number(k) < P.PRESET_COUNT) this.names[k] = names[k];
    if (this.state && this.current !== null && this.names[this.current] !== undefined) this.state.name = this.names[this.current];
    this._emit('names');
    return this.names;
  };
  /** Names of what the user loaded into the 5 User IR and 5 captured-amp slots. */
  D._readSlotNames = async function (kind) {
    var self = this, clone = kind === 'clone', q = clone ? P.Q_CLONE_NAMES : P.Q_IR_NAMES;
    var f = await this._request(q, function (x) { return x.type === P.GET && x.command === q && x.payload.length > 20; }, 1000, 1);
    if (!f) return null;
    var names = P.slotNames(f.payload, P.USER_SLOTS, clone ? P.CLONE_NAME_MAX : P.IR_NAME_MAX);
    (self.userSlots || (self.userSlots = { ir: [], clone: [] }))[clone ? 'clone' : 'ir'] = names;
    return names;
  };
  D._readUserSlots = async function () {
    try { await this._readSlotNames('ir'); } catch (e) { /* unknown */ }
    try { await this._readSlotNames('clone'); } catch (e) { /* unknown */ }
    return this.userSlots || { ir: [], clone: [] };
  };
  D.readUserSlots = function () { var s = this; return this.exclusive(function () { return s._readUserSlots(); }); };

  /** Write a User IR or captured-amp slot, exactly like the official app:
   *  start the edit session once, read the slot names, send every piece and wait for the pedal to
   *  confirm it (a lost confirmation is retried), wait for the pedal's "written" notice, read the
   *  names back to verify. If any piece is not confirmed the upload stops; the pedal only writes a
   *  slot after it received every piece, so an interrupted upload leaves the slot as it was. */
  D._uploadSlot = async function (kind, slot, name, blob, onProgress) {
    var clone = kind === 'clone', self = this;
    if (!this.connected) throw new Error('Pocket Master is not connected');
    if (!this.sessionStarted) {
      await this._request(P.Q_SESSION, function () { return true; }, 1000, 0);
      this.sessionStarted = true;
    }
    await this._readSlotNames(kind);
    var frames = P.uploadFrames(blob), start = this.seq, commit = clone ? P.COMMIT_CLONE : P.COMMIT_IR;
    for (var i = 0; i < frames.length; i++) {
      var ok = false;
      for (var attempt = 0; attempt < 10 && !ok; attempt++) {
        var since = this.seq;
        await this._sysex(frames[i]);
        ok = !!(await this._waitFrame(since, P.isAck, 1200));
      }
      if (!ok) {
        throw new Error('The pedal stopped confirming the upload (piece ' + (i + 1) + ' of ' + frames.length + '). ' +
          'Nothing was written: switch the pedal off and on, then try again.');
      }
      if (onProgress) onProgress(i + 1, frames.length);
    }
    var done = await this._waitFrame(start, function (f) { return P.hasSeq(f.payload, commit); }, 5000);
    var names = await this._readSlotNames(kind);
    var want = P.asciiName(name, clone ? P.CLONE_NAME_MAX : P.IR_NAME_MAX).map(function (c) { return String.fromCharCode(c); }).join('').replace(/\s+$/, '');
    var verified = !!names && names[slot] === want;
    if (!done && !verified) throw new Error('The pedal did not confirm that it saved the ' + (clone ? 'amp capture' : 'IR') + '. Switch it off and on, then try again.');
    this._emit('slots');
    return { slot: slot, name: want, committed: !!done, verified: verified };
  };
  D.uploadIr = function (slot, name, samples, onProgress) {
    var s = this;
    return this.exclusive(function () { return s._uploadSlot('ir', slot, name, P.irBlob(slot, name, samples), onProgress); });
  };
  D.uploadClone = function (slot, name, cloUploadBytes, onProgress) {
    var s = this;
    return this.exclusive(function () { return s._uploadSlot('clone', slot, name, P.cloneBlob(slot, name, cloUploadBytes), onProgress); });
  };
  D.readNames = function () { var s = this; return this.exclusive(function () { return s._readNames(); }); };

  // ---------------------------------------------------------------- editing
  D._currentModel = async function (key) {
    if (!this.state) await this._refresh();
    var self = this;
    function look() {
      var name = ((self.state.blocks || {})[key] || {}).model;
      var clone = key === 'amp' && self.state.amp_mode === 'clone';
      var model = self.models(clone ? 'clone' : key).filter(function (m) { return m.name === name; })[0];
      return model ? { module: clone ? P.CLONE_MODULE : self.blocks[key].module, model: model } : null;
    }
    var r = look();
    if (!r) { await this._refresh(); r = look(); }
    if (!r) throw new Error('current model of ' + key + ' is unknown');
    return r;
  };
  D._setModel = async function (block, model, on) {
    var b = this.block(block), key = b.key;
    if (on === undefined) on = true;          // null = leave the on/off state alone
    if (key === 'nr') throw new Error('NR has a single model (Gate)');
    var r = this.findModel(key, model), m = r.model;
    if (key === 'amp') {
      var clone = r.pool === 'clone';
      await this._send(P.ampMode(clone));
      await this._send(P.selectEffect(clone ? P.CLONE_MODULE : 3, m.code));
      if (this.state) this.state.amp_mode = clone ? 'clone' : 'normal';
    } else {
      await this._send(P.selectEffect(b.module, m.code));
    }
    if (on !== null && on !== undefined) await this._send(P.moduleState(b.module, !!on));
    if (this.state) {
      var entry = this.state.blocks[key] || (this.state.blocks[key] = {});
      entry.model = m.name; entry.params = defaults(m);
      if (on !== null && on !== undefined) entry.on = !!on;
    }
    return key + ': ' + m.name + (on === null || on === undefined ? '' : (on ? ' ON' : ' OFF'));
  };
  D._setBlock = async function (block, on) {
    var b = this.block(block);
    await this._send(P.moduleState(b.module, !!on));
    if (this.state) (this.state.blocks[b.key] || (this.state.blocks[b.key] = {})).on = !!on;
    return b.key + ': ' + (on ? 'ON' : 'OFF');
  };
  D._setParam = async function (block, param, value) {
    var b = this.block(block), cur = await this._currentModel(b.key);
    var p = PocketMaster.paramSpec(cur.model, param), v = PocketMaster.encodeValue(p, value);
    await this._send(P.setParam(cur.module, p.alg, v));
    var shown = PocketMaster.displayValue(p, v);
    if (this.state) {
      var e = this.state.blocks[b.key] || (this.state.blocks[b.key] = {});
      (e.params || (e.params = {}))[p.name] = shown;
    }
    return b.key + ' (' + cur.model.name + ').' + p.name + ' = ' + shown;
  };
  D._setChain = async function (order) {
    var self = this, ids = order.map(function (n) { return self.block(n).module; });
    await this._send(P.setChain(ids));
    if (this.state) this.state.chain = ids.map(function (i) { return P.MODULES[i]; });
    return 'chain: ' + ids.map(function (i) { return P.MODULES[i]; }).join(' > ');
  };
  D._setPresetVolume = async function (value) {
    await this._send(P.presetVolume(value));
    if (this.state) this.state.preset_volume = Math.trunc(value);
    return 'preset volume = ' + Math.trunc(value);
  };

  function wrap(name) {
    D[name] = function () {
      var s = this, a = arguments;
      return this.exclusive(async function () {
        var r = await s['_' + name].apply(s, a);
        s._emit('state');
        return r;
      });
    };
  }
  ['setModel', 'setBlock', 'setParam', 'setChain', 'setPresetVolume'].forEach(wrap);

  D.select = function (index) {
    var self = this;
    return this.exclusive(async function () {
      await self._send(P.selectPreset(index));
      self.current = index;
      await sleep(Math.max(250, self.sendGap));
      return self._refresh();
    });
  };
  /** Save the edit buffer to user slot 0..49; the name is read back to verify the write. */
  D.save = function (index, name) {
    var self = this;
    return this.exclusive(async function () {
      var ok = await self._send(P.savePreset(index, name), true);
      var result = { preset: P.presetLabel(index), name: name,
                     ack: ok === true ? 'ok' : (ok === false ? 'device reported failure' : 'no ack') };
      if (ok) { self.names[index] = name; self.current = index; self.modified = false; }
      try {
        var names = await self._readNames();
        result.verified = names[index] === name;
      } catch (e) { result.verified = false; result.verifyError = e.message; }
      if (self.state && result.verified) { self.state.preset = P.presetLabel(index); self.state.name = name; }
      self._emit('state');
      return result;
    });
  };

  /** Apply a tone spec {chain, blocks:{key:{on, model, params}}, preset_volume} to the edit buffer.
   *  Selecting a model resets its parameters, so parameters are always sent after the model. */
  D._applySpec = async function (spec, onProgress) {
    var out = [], steps = [], self = this, blocks = spec.blocks || {};
    if (spec.chain) steps.push(function () { return self._setChain(spec.chain); });
    Object.keys(blocks).forEach(function (block) {
      var bs = blocks[block];
      if (typeof bs === 'boolean') bs = { on: bs };
      if (bs.model) steps.push(function () { return self._setModel(block, bs.model, bs.on === undefined ? true : bs.on); });
      else if (bs.on !== undefined) steps.push(function () { return self._setBlock(block, !!bs.on); });
      var params = bs.params || bs.knobs || {};
      Object.keys(params).forEach(function (k) {
        steps.push(function () { return self._setParam(block, k, params[k]); });
      });
    });
    if (spec.preset_volume !== undefined && spec.preset_volume !== null) {
      steps.push(function () { return self._setPresetVolume(spec.preset_volume); });
    }
    for (var i = 0; i < steps.length; i++) {
      out.push(await steps[i]());
      if (onProgress) onProgress(i + 1, steps.length);
    }
    return out;
  };

  /** Compare a spec with the state read back from the unit -> list of differences (empty = exact). */
  D.diffSpec = function (spec, st) {
    var diffs = [], self = this, blocks = spec.blocks || {};
    if (spec.chain && st.chain) {
      var want = spec.chain.map(function (n) { return P.MODULES[self.block(n).module]; }).join('>');
      if (want !== st.chain.join('>')) diffs.push('chain is ' + st.chain.join('>') + ', wanted ' + want);
    }
    Object.keys(blocks).forEach(function (block) {
      var bs = blocks[block], key = self.block(block).key, got = (st.blocks || {})[key] || {};
      if (bs.on !== undefined && got.on !== undefined && !!bs.on !== !!got.on) diffs.push(key + ' is ' + (got.on ? 'on' : 'off'));
      var m = null;
      if (bs.model) {
        m = self.findModel(key, bs.model).model;
        if (got.model !== m.name) { diffs.push(key + ' model is ' + got.model + ', wanted ' + m.name); return; }
      } else if (bs.params) {
        m = self.models(key).concat(key === 'amp' ? self.models('clone') : [])
          .filter(function (x) { return x.name === got.model; })[0] || null;
      }
      if (m) {
        Object.keys(bs.params || {}).forEach(function (k) {
          var p = PocketMaster.paramSpec(m, k);
          var w = PocketMaster.displayValue(p, PocketMaster.encodeValue(p, bs.params[k]));
          var have = (got.params || {})[p.name];
          var same = (typeof w === 'number' && typeof have === 'number') ? Math.abs(w - have) < 0.011 : w === have;
          if (!same) diffs.push(key + '.' + p.name + ' is ' + have + ', wanted ' + w);
        });
      }
    });
    if (spec.preset_volume !== undefined && spec.preset_volume !== null && st.preset_volume !== undefined &&
        Math.trunc(spec.preset_volume) !== st.preset_volume) {
      diffs.push('preset volume is ' + st.preset_volume + ', wanted ' + Math.trunc(spec.preset_volume));
    }
    return diffs;
  };

  /** Load a whole tone onto the pedal, then read the edit buffer back and check every value.
   *  Values that did not arrive (USB hiccup) are sent once more. -> {state, diffs, sent} */
  D.loadTone = function (spec, onProgress) {
    var self = this;
    return this.exclusive(async function () {
      var sent = await self._applySpec(spec, onProgress);
      var st = await self._refresh(), diffs = self.diffSpec(spec, st);
      if (diffs.length) {
        sent = sent.concat(await self._applySpec(spec));
        st = await self._refresh(); diffs = self.diffSpec(spec, st);
      }
      return { state: st, diffs: diffs, sent: sent.length };
    });
  };

  var api = { PocketMaster: PocketMaster, Reassembler: Reassembler, norm: norm, BLOCK_ALIASES: BLOCK_ALIASES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMDevice = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
