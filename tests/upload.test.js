// User IR / amp-capture uploads must equal what the official app sends, byte for byte
// (recordings from PocketCake's test suite), before anything is ever written to a pedal.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const JS = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www', 'js');
const P = require(path.join(JS, 'protocol.js'));
const W = require(path.join(JS, 'wav.js'));
const fx = (n) => path.join(__dirname, 'fixtures', n);
const usb = (frame) => P.bytesToHex([0xF0].concat(frame, [0xF7])).toUpperCase();

test('IR upload reproduces the captured official upload', () => {
  const samples = new Int32Array(512); samples[0] = 8388351;           // impulse, as captured
  const blob = P.irBlob(2, 'impulse_51', samples);
  assert.strictEqual(blob.length, 2122);
  assert.strictEqual(P.bytesToHex(blob.slice(0, 20)).toUpperCase(), '1121000000000200100A696D70756C73655F3531');
  const frames = P.uploadFrames(blob).map(usb);
  assert.strictEqual(frames.length, 112);
  assert.strictEqual(frames[0], 'F0070E070000000103010102010000000000000000000200000100000A0609060D07000705060C07030605050F0305F7');
  assert.strictEqual(frames[1], 'F00C0C0700000101030301000000000000000000000000000000000000000000000000000000000000000000000000F7');
  assert.strictEqual(frames[110], 'F00E000700060E01030000000000000000000000000000000000000000000000000000000000000000000000000000F7');
  assert.strictEqual(frames[111], 'F005050700060F000D0000000000000000000000000000000000000000000000000000F7');
});

test('capture (.clo) upload reproduces both captured official uploads', () => {
  const golden = JSON.parse(fs.readFileSync(fx('clone_upload_golden.json'), 'utf8'));
  const slot2 = JSON.parse(fs.readFileSync(fx('clone_upload_slot2_golden.json'), 'utf8'));
  const prof = P.cloDecode(new Uint8Array(fs.readFileSync(fx('golden_ref.clo'))));
  assert.deepStrictEqual(Array.from(P.cloEncode(prof)), Array.from(fs.readFileSync(fx('golden_ref.clo'))));   // codec round-trips exactly
  const clo = P.cloEncode(prof, P.CLO_UPLOAD_TAPS);
  assert.strictEqual(clo.length, 2696);
  assert.deepStrictEqual(P.uploadFrames(P.cloneBlob(0, 'ref_wavene', clo)).map(usb), golden.upload_chunks);
  assert.deepStrictEqual(P.uploadFrames(P.cloneBlob(2, 'ref_wavene', clo)).map(usb), slot2.upload_chunks);
  assert.deepStrictEqual([usb(P.query(P.Q_CLONE_NAMES))], golden.trailer);   // the names re-read sent after it
});

test('slot range, name limits', () => {
  const s = new Int32Array(512);
  assert.throws(() => P.irBlob(5, 'x', s));
  assert.throws(() => P.irBlob(-1, 'x', s));
  assert.throws(() => P.irBlob(0, 'x', new Int32Array(100)));
  assert.strictEqual(String.fromCharCode(...P.irBlob(0, 'verylongname_beyond', s).slice(10, 20)), 'verylongna');
  assert.strictEqual(P.irBlob(0, 'Grünback 4x12', s).slice(10, 22).filter((b) => b).length, 10);   // non-ASCII dropped
});

function wav(rate, bits, channels, frames, fmt) {
  const bps = bits / 8, data = Buffer.alloc(frames.length * bps * channels);
  frames.forEach((v, i) => { for (let c = 0; c < channels; c++) {
    const o = (i * channels + c) * bps;
    if (bits === 16) data.writeInt16LE(Math.round(v * 32767), o);
    else if (bits === 24) data.writeIntLE(Math.round(v * 8388607), o, 3);
    else if (fmt === 3) data.writeFloatLE(v, o); else data.writeInt32LE(Math.round(v * 2147483647), o);
  } });
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(fmt || 1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * bps * channels, 28);
  h.writeUInt16LE(bps * channels, 32); h.writeUInt16LE(bits, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return new Uint8Array(Buffer.concat([h, data]));
}

test('WAV conversion: rates, bit depths, stereo, safety checks', () => {
  const imp = [0.5, -0.25, 0.125].concat(new Array(2000).fill(0));
  for (const [bits, fmt] of [[16], [24], [32, 3], [32, 1]]) {
    const r = W.toDevice(wav(44100, bits, 1, imp, fmt));
    assert.ok(Math.abs(r.samples[0] / 8388607 - 0.5) < 1e-3, bits + '');
    assert.ok(Math.abs(r.samples[1] / 8388607 + 0.25) < 1e-3);
    assert.strictEqual(r.samples.length, 512);
  }
  const r48 = W.toDevice(wav(48000, 24, 2, imp));
  assert.strictEqual(r48.rate, 48000);
  assert.ok(Math.abs(r48.samples[0] / 8388607 - 0.5) < 1e-3);
  assert.throws(() => W.toDevice(new Uint8Array(100)), /not a WAV/);
  assert.throws(() => W.toDevice(wav(44100, 16, 1, new Array(600).fill(0))), /silent/);
  const clip = W.toDevice(wav(44100, 32, 1, [4.0, -4.0].concat(new Array(600).fill(0)), 3));
  assert.strictEqual(clip.samples[0], 8388607); assert.strictEqual(clip.samples[1], -8388607);   // clamped to full scale
});

const DM = require(path.join(JS, 'device_map.js'));
const { PocketMaster } = require(path.join(JS, 'device.js'));
const { FakePedal } = require(path.join(JS, 'fake_pedal.js'));
async function mk(opts) {
  const fake = new FakePedal(DM, Object.assign({ plainNames: true }, opts));
  const dev = new PocketMaster(DM, fake, { sendGap: 0, dumpTimeout: 60, namesTimeout: 60, replyTimeout: 60 });
  await dev.connect();
  return { dev, fake };
}

test('IR upload on the simulated pedal: session, names, every piece confirmed, verified, then usable', async () => {
  const { dev, fake } = await mk({ chunk: 9 });
  const r = W.toDevice(wav(48000, 24, 1, [0.9, 0.3, -0.2].concat(new Array(3000).fill(0))));
  let last = 0;
  const res = await dev.uploadIr(3, 'Plexi GB57', r.samples, (i, n) => { last = i; assert.strictEqual(n, 112); });
  assert.deepStrictEqual(res, { slot: 3, name: 'Plexi GB57', committed: true, verified: true });
  assert.strictEqual(last, 112);
  assert.strictEqual(fake.irNames[3], 'Plexi GB57');
  assert.strictEqual(dev.userSlots.ir[3], 'Plexi GB57');
  assert.strictEqual(fake.sent.filter((f) => f.payload[0] === P.GET && f.payload[1] === P.Q_SESSION).length, 1);
  // the blob the pedal received is exactly what was meant to be written
  assert.deepStrictEqual(fake.irData[3], Array.from(P.irBlob(3, 'Plexi GB57', r.samples).slice(74)));
  // and the tone can now use it
  const t = await dev.loadTone({ blocks: { amp: { model: 'Brit 50JP' }, ir: { model: 'User IR 4', params: { Vol: 60 } } } });
  assert.deepStrictEqual(t.diffs, []);
  assert.strictEqual(t.state.blocks.ir.model, 'User IR 4');
});

test('lost confirmations are retried; a dead pedal stops the upload without a commit', async () => {
  const { dev, fake } = await mk();
  fake.dropAcks = [0, 50, 111];
  const res = await dev.uploadIr(0, 'Retry', new Int32Array(512).fill(1000));
  assert.ok(res.verified);
  const pieces = fake.sent.filter((f) => f.total === 112);
  assert.strictEqual(pieces.length, 115);
  const before = fake.irNames.slice();
  fake._piece = function () {};                 // the pedal stops answering
  dev.replyTimeout = 30;
  await assert.rejects(dev.uploadIr(1, 'Never', new Int32Array(512).fill(5)), /stopped confirming.*Nothing was written/);
  assert.deepStrictEqual(fake.irNames, before);
});

test('capture upload on the simulated pedal', async () => {
  const { dev, fake } = await mk();
  const prof = P.cloDecode(new Uint8Array(fs.readFileSync(fx('golden_ref.clo'))));
  const res = await dev.uploadClone(4, 'JCM800 Full Rig', P.cloEncode(prof, P.CLO_UPLOAD_TAPS));
  assert.deepStrictEqual(res, { slot: 4, name: 'JCM800 Full Rig', committed: true, verified: true });
  assert.strictEqual(fake.cloneData[4].length, 2696);
  const t = await dev.loadTone({ blocks: { amp: { model: 'User Profile 5', params: { Gain: 55 } } } });
  assert.deepStrictEqual(t.diffs, []);
  assert.strictEqual(t.state.amp_mode, 'clone');
});
