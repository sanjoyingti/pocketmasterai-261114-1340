// Quick tweaks, backup/restore, sharing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const JS = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www', 'js');
const P = require(path.join(JS, 'protocol.js'));
const DM = require(path.join(JS, 'device_map.js'));
const Tone = require(path.join(JS, 'tone.js'));
const T = require(path.join(JS, 'tweaks.js'));
const PR = require(path.join(JS, 'presets.js'));
const QR = require(path.join(JS, 'vendor', 'qrcode.js'));
const { PocketMaster } = require(path.join(JS, 'device.js'));
const { FakePedal } = require(path.join(JS, 'fake_pedal.js'));
async function mk() {
  const fake = new FakePedal(DM, {});
  const dev = new PocketMaster(DM, fake, { sendGap: 0, dumpTimeout: 60, namesTimeout: 60, replyTimeout: 60 });
  await dev.connect();
  return { dev, fake };
}
const tone = () => Tone.normalizeTone({ title: 'Lead', name: 'Lead', blocks: { nr: { params: { THRE: 98 } }, drv: { model: 'Scream', params: { Gain: 20 } },
  amp: { model: 'Brit 50JP', params: { 'Gain 1': 95, 'Gain 2': 40, Treble: 60 } }, ir: { model: 'BritGN 4x12' }, dly: { model: 'Tube', params: { Mix: 20, Time: 380 } } }, preset_volume: 98 }, DM);

test('tweaks stay in range, change the right knobs, never touch the original', () => {
  const t = tone(), before = JSON.stringify(t.spec);
  const up = T.apply(DM, t.spec, 'gain_up');
  assert.strictEqual(JSON.stringify(t.spec), before);
  assert.strictEqual(up.spec.blocks.amp.params['Gain 1'], 100);          // clamped
  assert.strictEqual(up.spec.blocks.amp.params['Gain 2'], 50);
  assert.strictEqual(up.spec.blocks.nr.params.THRE, 100);
  assert.strictEqual(T.apply(DM, t.spec, 'louder').spec.preset_volume, 100);
  const dark = T.apply(DM, t.spec, 'dark').spec.blocks.amp.params;
  assert.strictEqual(dark.Treble, 52);
  const dl = T.apply(DM, t.spec, 'delay_up').spec.blocks.dly.params;
  assert.deepStrictEqual([dl.Mix, dl['F.Back']], [26, 35]);
  const rv = T.apply(DM, t.spec, 'verb_up').spec.blocks.rvb;            // reverb was off -> switched on with a model
  assert.ok(rv.on && rv.model === 'Room');
  assert.ok(T.apply(DM, t.spec, 'verb_down').note);
  // every tweak on every amp gives a spec the pedal accepts
  for (const amp of DM.models.amp.concat(DM.models.clone)) {
    const s = Tone.normalizeTone({ title: 'x', blocks: { amp: { model: amp.name }, ir: { model: 'BritGN 4x12' } } }, DM).spec;
    for (const x of T.LIST) {
      const r = T.apply(DM, s, x.id);
      for (const k of Object.keys(r.spec.blocks)) {
        const b = r.spec.blocks[k]; if (!b.on || !b.params) continue;
        const m = (DM.models[k] || []).concat(k === 'amp' ? DM.models.clone : []).find((mm) => mm.name === b.model) || (k === 'nr' ? DM.models.nr[0] : null);
        for (const [pn, v] of Object.entries(b.params)) {
          const p = m.params.find((q) => q.name === pn); assert.ok(p, amp.name + ' ' + x.id + ' ' + pn);
          if (typeof v === 'number') assert.ok(v >= p.min && v <= p.max, amp.name + ' ' + x.id + ' ' + pn + '=' + v);
        }
      }
    }
  }
});

test('tweaked tone loads on the pedal exactly', async () => {
  const { dev } = await mk();
  const s = T.apply(DM, T.apply(DM, tone().spec, 'tight').spec, 'verb_up').spec;
  const r = await dev.loadTone(s);
  assert.deepStrictEqual(r.diffs, []);
  assert.strictEqual(r.state.blocks.rvb.model, 'Room');
});

test('backup reads every user preset; restore writes them back exactly', async () => {
  const { dev, fake } = await mk();
  // make two presets distinctive
  await dev.loadTone(tone().spec); await dev.save(4, 'MyLead');
  await dev.loadTone(T.apply(DM, tone().spec, 'verb_up').spec); await dev.save(9, 'Wet');
  const start = dev.current;
  let last = 0;
  const data = await PR.backup(dev, (i, n) => { last = i; });
  assert.strictEqual(last, 50);
  assert.strictEqual(data.presets.length, 50);
  assert.strictEqual(dev.current, start);                                  // back where it was
  assert.strictEqual(data.presets[4].name, 'MyLead');
  assert.strictEqual(data.presets[4].spec.blocks.amp.model, 'Brit 50JP');
  assert.strictEqual(data.presets[9].spec.blocks.rvb.model, 'Room');
  const json = JSON.stringify(data);
  // wreck both slots, then restore them from the backup
  await dev.loadTone(Tone.normalizeTone({ title: 'x', blocks: { amp: { model: 'Jazz 120' } } }, DM).spec);
  await dev.save(4, 'Oops'); await dev.save(9, 'Oops2');
  const rep = await PR.restore(dev, JSON.parse(json), [4, 9]);
  assert.deepStrictEqual(rep.map((r) => [r.slot, r.ok]), [[4, true], [9, true]]);
  assert.strictEqual(fake.slots[4].name, 'MyLead');
  assert.strictEqual(fake.slots[9].codes[8], DM.models.rvb.find((m) => m.name === 'Room').code);
  assert.deepStrictEqual(fake.slots[4].params[3], (() => { const st = JSON.parse(JSON.stringify(fake.slots[4].params[3])); return st; })());
  await dev.select(4);
  assert.strictEqual(dev.state.blocks.amp.params['Gain 1'], 95);
});

test('share code round-trips, fits a QR code, rejects junk', () => {
  const t = tone();
  t.spec.gear = undefined; delete t.spec.gear;
  const code = PR.encode(DM, { title: t.title, name: t.name, summary: 'Singing lead', spec: t.spec });
  assert.ok(code.startsWith('pmtone:') && code.length < 900, code.length + '');
  const back = PR.decode(DM, 'Try my tone: ' + code + ' (made with Tone AI)');
  assert.strictEqual(back.name, 'Lead');
  for (const k of Object.keys(t.spec.blocks)) {
    assert.strictEqual(back.spec.blocks[k].on, t.spec.blocks[k].on, k);
    if (t.spec.blocks[k].on) assert.deepStrictEqual(back.spec.blocks[k].params, t.spec.blocks[k].params, k);
  }
  assert.deepStrictEqual(back.spec.chain, t.spec.chain);
  assert.strictEqual(back.spec.preset_volume, 98);
  const svg = PR.qrSvg(code, QR);
  assert.ok(svg.startsWith('<svg'));
  assert.throws(() => PR.decode(DM, 'hello'), /not a shared tone/);
  assert.throws(() => PR.decode(DM, 'pmtone:AAAAAAAAAAAA'), /damaged/);
});

// ---------------------------------------------------------------- 1.5: matching, levelling, voice, drums, song analysis prompt
const MT = require('../app/src/main/assets/www/js/match.js');
const DRM = require('../app/src/main/assets/www/js/drums.js');
const AIX = require('../app/src/main/assets/www/js/ai.js');

test('EQ match moves toward the target, stays in range, adds an EQ block when off', () => {
  const t = tone();
  t.spec.blocks.eq = { on: false };
  const target = MT.BANDS.map((hz) => (hz >= 3000 ? 6 : 0));      // song is brighter
  const measured = MT.BANDS.map(() => 0);
  const r = MT.eqMatch(DM, t.spec, target, measured);
  assert.strictEqual(r.spec.blocks.eq.on, true);
  assert.strictEqual(r.spec.blocks.eq.model, 'GT EQ 1');
  assert.ok(r.spec.blocks.eq.params['4kHz'] > 0 && r.spec.blocks.eq.params['4kHz'] <= 25, r.spec.blocks.eq.params['4kHz']);
  assert.strictEqual(r.spec.blocks.eq.params['125Hz'], 0);
  assert.ok(r.changes.some((c) => c.model === 'GT EQ 1'));
  assert.strictEqual(t.spec.blocks.eq.on, false, 'original untouched');
  // repeated passes never leave the safe range
  let s = r.spec;
  for (let i = 0; i < 10; i++) s = MT.eqMatch(DM, s, MT.BANDS.map(() => 30), measured).spec;
  for (const p of DM.models.eq[0].params) if (/Hz$/.test(p.name)) assert.ok(Math.abs(s.blocks.eq.params[p.name]) <= 40, p.name);
  const same = MT.eqMatch(DM, s, measured, measured);
  assert.strictEqual(same.changes.length, 0);
});

test('volume levelling evens out loudness and clamps', () => {
  const v = MT.levelVolumes([{ rmsDb: -20, volume: 70 }, { rmsDb: -14, volume: 70 }, { rmsDb: -17, volume: 60 }, null, { rmsDb: -90, volume: 50 }]);
  assert.strictEqual(v[2], 60);              // the median stays
  assert.ok(v[0] > 70 && v[1] < 70);
  assert.strictEqual(v[3], null); assert.strictEqual(v[4], 50);
  const big = MT.levelVolumes([{ rmsDb: -60, volume: 90 }, { rmsDb: -10, volume: 20 }, { rmsDb: -30, volume: 50 }]);
  big.forEach((x) => assert.ok(x >= 10 && x <= 95));
});

test('voice commands', () => {
  const P = MT.parseCommand;
  assert.deepStrictEqual(P('next preset'), { cmd: 'next' });
  assert.deepStrictEqual(P('Previous patch.'), { cmd: 'prev' });
  assert.deepStrictEqual(P('preset 12'), { cmd: 'preset', index: 11 });
  assert.deepStrictEqual(P('go to preset five'), { cmd: 'preset', index: 4 });
  assert.deepStrictEqual(P('more gain'), { cmd: 'tweak', id: 'gain_up' });
  assert.deepStrictEqual(P('a bit darker please'), { cmd: 'tweak', id: 'dark' });
  assert.deepStrictEqual(P('less reverb'), { cmd: 'tweak', id: 'verb_down' });
  assert.deepStrictEqual(P('load the second one'), { cmd: 'load', index: 1 });
  assert.deepStrictEqual(P('start the drums'), { cmd: 'drums', on: true });
  assert.deepStrictEqual(P('tempo 120'), { cmd: 'tempo', bpm: 120 });
  assert.deepStrictEqual(P('stop listening'), { cmd: 'stop' });
  assert.strictEqual(P('find the tone for Hotel California solo by the Eagles').cmd, 'ask');
  assert.strictEqual(P('play Sweet Child by Guns N Roses').cmd, 'ask');
});

test('drum helpers', () => {
  assert.strictEqual(DRM.tapBpm([0, 500, 1000, 1500]), 120);
  assert.strictEqual(DRM.tapBpm([0, 500]), null);
  assert.strictEqual(DRM.guessStyle('Texas blues shuffle'), 'shuffle');
  assert.strictEqual(DRM.guessStyle('Master of Puppets thrash'), 'metal');
  for (const k of Object.keys(DRM.STYLES)) for (const r of ['k', 's', 'h']) assert.strictEqual(DRM.STYLES[k][r].length, 16, k + r);
});

test('song measurements reach the AI prompt; tones keep their part', () => {
  const data = { bandsDb: MT.BANDS.map(() => 0), centroidHz: 1800, gainScore: 70, gainClass: 'high gain', delayMs: 380, delayLevel: 0.3, delayFeedback: 0.4, reverb: 'not measurable here', stereoWidth: 0.2, tempoBpm: 120, guitarShareDb: -6 };
  const sys = AIX.systemPrompt(DM, { analysis: { part: 'lead', song: 'November Rain', range: '4:20-4:50', data } });
  assert.ok(/Measured from the song recording/.test(sys));
  assert.ok(/high gain \(score 70/.test(sys) && /380 ms/.test(sys) && /120 BPM/.test(sys) && /not measurable/.test(sys));
  assert.ok(!/Measured from the song/.test(AIX.systemPrompt(DM, {})));
  const t = Tone.normalizeTone({ title: 'Solo', part: 'Solo', blocks: { amp: { model: 'Brit 800' } } }, DM);
  assert.strictEqual(t.part, 'Solo');
});

const UPD = require('../app/src/main/assets/www/js/update.js');
test('update checks: version order, release parsing, repo names', async () => {
  assert.strictEqual(UPD.compare('1.10.0', '1.9.9'), 1);
  assert.strictEqual(UPD.compare('v1.6.0', '1.6'), 0);
  assert.strictEqual(UPD.compare('1.5.0', '1.6.0'), -1);
  assert.strictEqual(UPD.cleanRepo('https://github.com/me/app.git'), 'me/app');
  assert.strictEqual(UPD.cleanRepo('rubbish'), '');
  const rel = { tag_name: 'v1.7.0', body: 'New stuff', html_url: 'https://github.com/x/y/releases/v1.7.0', assets: [{ name: 'notes.txt' }, { name: 'PocketMaster-ToneAI-1.7.0.apk', size: 123, browser_download_url: 'https://github.com/x/y/releases/download/v1.7.0/a.apk' }] };
  const other = { tag_name: 'build-14', assets: [{ name: 'app-release.apk', size: 9, browser_download_url: 'https://x/other.apk' }] };
  const http = async (req) => { assert.ok(/repos\/x\/y\/releases\?per_page=30$/.test(req.url)); return { status: 200, text: JSON.stringify([other, rel, Object.assign({}, rel, { tag_name: 'v1.5.0' })]) }; };
  const r = await UPD.check(http, 'x/y', '1.6.0');
  assert.strictEqual(r.status, 'newer'); assert.strictEqual(r.release.version, '1.7.0'); assert.strictEqual(r.release.size, 123);
  assert.strictEqual((await UPD.check(http, 'x/y', '1.7.0')).status, 'current');
  assert.strictEqual((await UPD.check(async () => ({ status: 404, text: '' }), '', '1.6.0')).status, 'none');
  assert.strictEqual(UPD.parseRelease({ tag_name: 'v2', assets: [] }), null);
  assert.strictEqual(UPD.parseRelease(other), null);
  assert.strictEqual((await UPD.check(async () => ({ status: 200, text: JSON.stringify([other]) }), 'x/y', '1.6.0')).status, 'none');
  assert.strictEqual(UPD.parseRelease(Object.assign({}, rel, { prerelease: true })), null);
});

const YTB = require('../app/src/main/assets/www/js/youtube.js');
test('YouTube links become a song name for the Tone AI', async () => {
  for (const u of ['https://www.youtube.com/watch?v=8SbUC-UaAxE', 'youtu.be/8SbUC-UaAxE?si=abc', 'https://m.youtube.com/watch?feature=share&v=8SbUC-UaAxE', 'https://music.youtube.com/watch?v=8SbUC-UaAxE&list=x', 'https://youtube.com/shorts/8SbUC-UaAxE'])
    assert.strictEqual(YTB.find('lead tone ' + u).id, '8SbUC-UaAxE', u);
  assert.strictEqual(YTB.find('November Rain'), null);
  assert.strictEqual(YTB.cleanTitle("Guns N' Roses - November Rain (Official Music Video) [HD]"), "Guns N' Roses - November Rain");
  const http = async (req) => { assert.ok(req.url.startsWith('https://www.youtube.com/oembed?format=json&url=')); return { status: 200, text: JSON.stringify({ title: 'November Rain', author_name: "Guns N' Roses - Topic" }) }; };
  const r = await YTB.rewrite(http, 'lead tone https://youtu.be/8SbUC-UaAxE');
  assert.strictEqual(r.info.title, "Guns N' Roses - November Rain");
  assert.ok(/^lead tone - song: "Guns N' Roses - November Rain"/.test(r.text), r.text);
  await assert.rejects(YTB.rewrite(async () => ({ status: 404, text: '' }), 'https://youtu.be/8SbUC-UaAxE'), /does not know/);
});
