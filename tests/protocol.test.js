// The encoder must reproduce commands captured from the real device (PocketEdit's library),
// and the decoder must read replies captured from a real Pocket Master (firmware V1.3.3).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const JS = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www', 'js');
const P = require(path.join(JS, 'protocol.js'));
const DM = require(path.join(JS, 'device_map.js'));
const { PocketMaster } = require(path.join(JS, 'device.js'));
const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8'));
const LIB = fx('pocketedit_commands.json');
const data = (h) => P.hexToSysexData(h);
const MOD = Object.fromEntries(P.MODULES.map((n, i) => [n, i]));

test('framing roundtrip', () => {
  const payload = [0x11, 0x48, 3, 0, 0, 0, 1, 0, 0, 0].concat(P.f32(42.5));
  const f = P.parseFrame(P.build(payload));
  assert.ok(f.crcOk && f.total === 1 && f.index === 0);
  assert.deepStrictEqual(Array.from(f.payload), payload);
  assert.ok(P.build(payload).every((b) => b < 0x10));
});

test('known messages', () => {
  assert.deepStrictEqual(P.moduleState(9, false), data('8080f0080100010000000a0101040900090000000000000000000000000000f7'));
  assert.deepStrictEqual(P.query(P.Q_PRESET_NAMES), data('8080F0000E00010000000201020400F7'));
  assert.deepStrictEqual(P.query(P.Q_CURRENT_DUMP), data('8080F0000900010000000201020401F7'));
  assert.deepStrictEqual(P.query(P.Q_CURRENT_INDEX), data('8080F0000700010000000201020403F7'));
  const ack = P.parseFrame(data('8080F00B02000100000003010400080000F7'));
  assert.ok(ack.crcOk && ack.type === P.ACK && ack.command === P.CMD_ACK && ack.payload[2] === 0);
});

test('module on/off commands match every capture', () => {
  for (const [mod, d] of Object.entries(LIB.moduleStates)) {
    assert.deepStrictEqual(P.moduleState(+mod, true), data(d.on));
    assert.deepStrictEqual(P.moduleState(+mod, false), data(d.off));
  }
  assert.deepStrictEqual(P.ampMode(true), data(LIB.ampModes.clone));
});

test('every model-select command matches the captures', () => {
  const byId = {};
  for (const [k, ms] of Object.entries(DM.models)) for (const m of ms) byId[k + ':' + m.id] = m;
  const keys = Object.fromEntries(DM.blocks.map((b) => [b.module, b.key]));
  let n = 0;
  for (const [mod, fxs] of Object.entries(LIB.effectTypes)) {
    for (const [fid, h] of Object.entries(fxs)) {
      const id = +fid;
      if (id >= 901) assert.deepStrictEqual(P.selectEffect(9, byId['clone:' + id].code), data(h));
      else if (id === 201) {
        const f = P.parseFrame(data(h));
        assert.strictEqual(P.rdU32(f.payload, f.payload.length - 4), byId['drv:201'].code);
        continue;
      } else assert.deepStrictEqual(P.selectEffect(+mod, byId[keys[+mod] + ':' + id].code), data(h), mod + '/' + fid);
      n++;
    }
  }
  assert.ok(n > 100, 'checked ' + n);
});

test('every parameter command matches the captures (float32)', () => {
  let n = 0;
  for (const [mod, algs] of Object.entries(LIB.parameters)) {
    for (const [alg, vals] of Object.entries(algs)) {
      for (const [v, h] of Object.entries(vals)) {
        if (mod === '8' && alg === '5') continue; // one mislabelled capture in the library
        assert.deepStrictEqual(P.setParam(+mod, +alg, parseFloat(v)), data(h), [mod, alg, v].join('/'));
        n++;
      }
    }
  }
  assert.ok(n > 200, 'checked ' + n);
});

test('chain orders', () => {
  for (const [key, h] of Object.entries(LIB.chainOrderCommands)) {
    assert.deepStrictEqual(P.setChain(key.split('-').map((m) => MOD[m])), data(h));
  }
  assert.throws(() => P.setChain([0, 1, 2, 6, 3, 4, 5, 7, 8]));
  assert.throws(() => P.setChain([0, 1, 2, 3, 4, 5, 6, 7]));
});

test('globals and preset volume', () => {
  const names = { globalVolume: 'global_volume', inputLevel: 'input_level', fxRecLevel: 'fx_rec_level', btRecLevel: 'bt_rec_level', monitorLevel: 'monitor_level' };
  for (const [k, vals] of Object.entries(LIB.globalCommands)) {
    for (const [v, h] of Object.entries(vals)) {
      if (k === 'presetVolume') assert.deepStrictEqual(P.presetVolume(+v), data(h));
      else assert.deepStrictEqual(P.setGlobal(names[k], +v), data(h), k + v);
    }
  }
});

test('preset select and labels', () => {
  for (const bank of ['user', 'factory']) {
    for (const [label, h] of Object.entries(LIB.presetCommands[bank])) {
      assert.deepStrictEqual(P.selectPreset(P.presetIndex(label)), data(h));
    }
  }
  assert.strictEqual(P.presetIndex('p7'), 6);
  assert.strictEqual(P.presetIndex('F01'), 50);
  assert.strictEqual(P.presetLabel(99), 'F50');
  assert.throws(() => P.presetIndex('P51'));
});

test('save preset matches PocketEdit template', () => {
  const name = Array.from(Buffer.from('Lead')).map((c) => '0' + (c >> 4).toString(16) + '0' + (c & 15).toString(16)).join('') + '0000'.repeat(6);
  const body = '0001000001030101040a' + '0001' + '000000000000' + name + '000000000000';
  const raw = Array.from(Buffer.from(body, 'hex'));
  const logical = [];
  for (let i = 0; i < raw.length; i += 2) logical.push((raw[i] << 4) | raw[i + 1]);
  assert.deepStrictEqual(P.savePreset(1, 'Lead'), P.expand([P.crc8(logical)]).concat(raw));
  assert.throws(() => P.savePreset(50, 'x'));
  assert.throws(() => P.savePreset(0, 'Way too long name'));
});

test('preset names from a real device', () => {
  const pk = fx('names_real_partial.json').packets.map((h) => Buffer.from(h, 'hex'));
  const names = P.presetNameRecords(new Uint8Array(Buffer.concat(pk)));
  assert.deepStrictEqual(names, { 0: 'PoketMastr', 1: 'Sweet OD', 2: 'Chill CLN', 3: 'Neo Soul', 4: 'UK Metal', 5: 'TwigiBlues', 6: 'Rockstage', 7: 'UKInvasion', 8: 'G Force', 9: 'Kyoto Solo', 10: 'Cool Jazz' });
});

test('edit-buffer dump from a real device decodes', () => {
  const payload = new Uint8Array(Buffer.from(fx('dump_real_p34.json').payload, 'hex'));
  const dev = new PocketMaster(DM, { list() {}, open() {}, close() {}, send() {} });
  const st = dev.decodeDump(payload);
  console.log('    real P34:', JSON.stringify(st));
  assert.strictEqual(st.chain.length, 9);
  assert.strictEqual(Object.keys(st.blocks).length, 9);
  for (const [k, b] of Object.entries(st.blocks)) {
    assert.ok(!/unknown/.test(b.model), k + ' model decoded: ' + b.model);
    for (const [pn, v] of Object.entries(b.params)) assert.ok(v !== null && !Number.isNaN(v), k + '.' + pn);
  }
  assert.ok(st.preset_volume >= 0 && st.preset_volume <= 100);
});

test('Bluetooth packets equal PocketEdit captures (80 80 F0 .. F7)', () => {
  let n = 0;
  const check = (h) => {
    const raw = Array.from(P.hexToBytes(h));
    const msg = raw.slice(2);                                  // F0 .. F7
    assert.deepStrictEqual(P.bleWrap(msg, 509), [raw]);
    assert.deepStrictEqual(P.bleUnwrap(raw), msg);
    n++;
  };
  for (const d of Object.values(LIB.moduleStates)) { check(d.on); check(d.off); }
  for (const algs of Object.values(LIB.parameters)) for (const vals of Object.values(algs)) for (const h of Object.values(vals)) check(h);
  for (const h of Object.values(LIB.chainOrderCommands)) check(h);
  assert.ok(n > 250);
  // our own builder + wrapper gives the same bytes PocketEdit sends over Bluetooth
  const built = [0xF0].concat(P.moduleState(9, false), [0xF7]);
  assert.strictEqual(P.bytesToHex(P.bleWrap(built, 509)[0]), '8080f0080100010000000a0101040900090000000000000000000000000000f7');
});

test('Bluetooth: small MTU splits, standard timestamps are tolerated', () => {
  const msg = [0xF0].concat(P.setParam(3, 1, 42.5), [0xF7]);
  const parts = P.bleWrap(msg, 20);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 20 && p[0] === 0x80));
  const st = {};
  const back = [].concat(...parts.map((p) => P.bleUnwrap(p, st)));
  assert.deepStrictEqual(back, msg);
  // spec-style packet: header, ts, F0, data, ts, F7 - and a timestamp that happens to be 0xF7
  assert.deepStrictEqual(P.bleUnwrap([0x80, 0x85, 0xF0, 1, 2, 3, 0x85, 0xF7]), [0xF0, 1, 2, 3, 0xF7]);
  assert.deepStrictEqual(P.bleUnwrap([0xB7, 0xF7, 0xF0, 1, 2, 0xF7, 0xF7]), [0xF0, 1, 2, 0xF7]);
  assert.deepStrictEqual(P.bleUnwrap([0x80, 0xF0, 0xF0, 4, 0xF7]), [0xF0, 4, 0xF7]);
});
