// Device logic against a simulated Pocket Master (port of the upstream tests + new loadTone checks).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const JS = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www', 'js');
const P = require(path.join(JS, 'protocol.js'));
const DM = require(path.join(JS, 'device_map.js'));
const { PocketMaster } = require(path.join(JS, 'device.js'));
const { FakePedal } = require(path.join(JS, 'fake_pedal.js'));

async function mk(opts) {
  const fake = new FakePedal(DM, Object.assign({ plainNames: true }, opts));
  const dev = new PocketMaster(DM, fake, { sendGap: 0, dumpTimeout: 60, namesTimeout: 60, replyTimeout: 60 });
  await dev.connect();
  return { dev, fake };
}

test('connect + refresh decodes the dump', async () => {
  const { dev } = await mk();
  const st = dev.state;
  assert.strictEqual(st.preset, 'P04');
  assert.deepStrictEqual(st.chain, P.MODULES);
  assert.strictEqual(st.amp_mode, 'normal');
  assert.strictEqual(st.preset_volume, 75);
  assert.strictEqual(st.blocks.amp.model, 'TWD Deluxe');
  assert.strictEqual(st.blocks.drv.model, 'Scream');
  assert.strictEqual(st.blocks.drv.on, true);
  assert.strictEqual(st.blocks.fx2.on, false);
  assert.strictEqual(st.blocks.dly.params.Time, 500);
});

test('byte stream split into odd chunks still parses', async () => {
  const { dev } = await mk({ chunk: 7 });
  assert.strictEqual(dev.state.blocks.amp.model, 'TWD Deluxe');
  const names = await dev.readNames();
  assert.strictEqual(Object.keys(names).length, 100);
});

test('set model, params and aliases', async () => {
  const { dev } = await mk();
  assert.strictEqual(await dev.setModel('drive', 'jp dist'), 'drv: JP Dist ON');
  await dev.setParam('drv', 'gain', 63);
  await dev.setModel('delay', 'Analog');
  await dev.setParam('delay', 'time', 380.4);
  const st = await dev.refresh();
  assert.strictEqual(st.blocks.drv.model, 'JP Dist');
  assert.strictEqual(st.blocks.drv.params.Gain, 63);
  assert.strictEqual(st.blocks.dly.params.Time, 380);
  await assert.rejects(dev.setParam('dly', 'time', 5000));
  await assert.rejects(dev.setModel('amp', 'Nonexistent Amp'));
});

test('select and switch params', async () => {
  const { dev } = await mk();
  await dev.setModel('fx1', 'Touch Wah');
  await dev.setParam('fx1', 'Mode', 'Bass');
  await dev.setModel('fx2', 'Boost', true);
  await dev.setParam('fx2', '+3dB', 'off');
  const st = await dev.refresh();
  assert.strictEqual(st.blocks.fx1.params.Mode, 'Bass');
  assert.strictEqual(st.blocks.fx2.params['+3dB'], 'off');
  assert.strictEqual(st.blocks.fx2.on, true);
});

test('clone profile goes to module 9', async () => {
  const { dev, fake } = await mk();
  await dev.setModel('amp', 'User Profile 2');
  const frames = fake.sent.filter((f) => f.payload[0] === P.SET);
  assert.deepStrictEqual(Array.from(frames[frames.length - 3].payload), [P.SET, P.CMD_STATE].concat(P.u32(9), P.u32(1)));
  assert.deepStrictEqual(Array.from(frames[frames.length - 2].payload.slice(0, 6)), [P.SET, P.CMD_EFFECT].concat(P.u32(9)));
  const st = await dev.refresh();
  assert.strictEqual(st.amp_mode, 'clone');
  assert.strictEqual(st.blocks.amp.model, 'User Profile 2');
});

test('lost packets of a multi-packet reply are recovered by retrying', async () => {
  const { dev, fake } = await mk();
  fake.drop = [[3, 4]];
  const st = await dev.refresh();
  assert.strictEqual(st.blocks.amp.model, 'TWD Deluxe');
});

test('select preset, save with name, names read back', async () => {
  const { dev, fake } = await mk();
  await dev.select(P.presetIndex('F02'));
  assert.strictEqual(dev.state.preset, 'F02');
  await dev.setModel('amp', 'Brit 800');
  const r = await dev.save(P.presetIndex('P07'), 'My Lead');
  assert.strictEqual(r.ack, 'ok');
  assert.strictEqual(r.verified, true);
  assert.strictEqual(fake.slots[6].name, 'My Lead');
  assert.strictEqual(fake.slots[6].codes[3], DM.models.amp.find((m) => m.name === 'Brit 800').code);
});

test('loadTone applies a whole tone and verifies it by reading it back', async () => {
  const { dev, fake } = await mk();
  const spec = {
    chain: ['nr', 'fx1', 'drv', 'amp', 'ir', 'eq', 'fx2', 'dly', 'rvb'],
    blocks: {
      nr: { on: true, params: { THRE: 35 } },
      fx1: { on: false },
      drv: { model: 'Scream', on: true, params: { Gain: 12, Tone: 55, Vol: 80 } },
      amp: { model: 'Brit 50JP', on: true, params: { 'Gain 1': 70, 'Gain 2': 45, Bass: 40, Middle: 70, Treble: 60, Pres: 55, Vol: 60 } },
      ir: { model: 'BritGN 4x12', on: true },
      eq: { model: 'GT EQ 1', on: true, params: { '800Hz': 8, '4kHz': -6 } },
      fx2: { on: false },
      dly: { model: 'Tube', on: true, params: { Mix: 22, Time: 420, 'F.Back': 30 } },
      rvb: { model: 'Plate 1', on: true, params: { Mix: 18, Decay: 45 } }
    },
    preset_volume: 68
  };
  let last = 0;
  const r = await dev.loadTone(spec, (i, n) => { assert.ok(i <= n); last = i; });
  assert.ok(last > 20);
  assert.deepStrictEqual(r.diffs, []);
  const st = r.state;
  assert.strictEqual(st.blocks.amp.model, 'Brit 50JP');
  assert.strictEqual(st.blocks.amp.params['Gain 2'], 45);
  assert.strictEqual(st.blocks.eq.params['4kHz'], -6);
  assert.strictEqual(st.blocks.dly.params.Time, 420);
  assert.strictEqual(st.blocks.nr.params.THRE, 35);
  assert.strictEqual(st.blocks.fx1.on, false);
  assert.strictEqual(st.preset_volume, 68);
  // the pedal's own memory really holds it
  assert.strictEqual(fake.edit.volume, 68);
  assert.strictEqual(fake.edit.codes[8], DM.models.rvb.find((m) => m.name === 'Plate 1').code);
});

test('diffSpec reports values that did not arrive', async () => {
  const { dev } = await mk();
  const st = await dev.refresh();
  const diffs = dev.diffSpec({ blocks: { amp: { model: 'TWD Deluxe', params: { Gain: 99 } }, drv: { on: false } } }, st);
  assert.strictEqual(diffs.length, 2);
});

test('knob turns on the pedal update the mirror', async () => {
  const { dev, fake } = await mk();
  fake.reply([P.SET, P.CMD_PARAM].concat(P.u32(3), P.u32(0), P.f32(77)));
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(dev.state.blocks.amp.params.Gain, 77);
});

test('connect fails clearly when nothing answers', async () => {
  const silent = { list: async () => [{ id: 1, name: 'Some Keyboard' }], open: async () => {}, close() {}, send() {} };
  const dev = new PocketMaster(DM, silent, { sendGap: 0 });
  dev._probe = async () => false;
  await assert.rejects(dev.connect(), /did not answer/);
  const none = new PocketMaster(DM, { list: async () => [], open: async () => {}, close() {}, send() {} }, { sendGap: 0 });
  await assert.rejects(none.connect(), /No USB MIDI device/);
});

test('falls back to Bluetooth devices when no USB device is there', async () => {
  const fake = new FakePedal(DM, { plainNames: true, name: 'Sonic Master BLE' });
  const opened = [];
  const transport = {
    gap: 0, list: async () => [], listMore: async () => [{ id: 'ble:AA', name: 'Some Speaker', link: 'bluetooth' }, { id: 'ble:BB', name: 'Sonic Master BLE', link: 'bluetooth' }],
    open: async (id) => { opened.push(id); if (id !== 'ble:BB') throw new Error('no MIDI service'); },
    close() {}, send: (m) => fake.send(m)
  };
  const dev = new PocketMaster(DM, transport, { sendGap: 0, replyTimeout: 60, dumpTimeout: 60 });
  fake.onData = transport.onData;
  assert.strictEqual(await dev.connect(), 'Sonic Master BLE');
  assert.deepStrictEqual(opened, ['ble:BB']);            // the pedal's name is tried first
  assert.strictEqual(dev.link, 'bluetooth');
  assert.strictEqual(dev.state.blocks.amp.model, 'TWD Deluxe');
});
