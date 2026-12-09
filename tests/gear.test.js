// TONE3000 client, AI gear search, real-file tones and slot filling.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const JS = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www', 'js');
const DM = require(path.join(JS, 'device_map.js'));
const Tone = require(path.join(JS, 'tone.js'));
const AI = require(path.join(JS, 'ai.js'));
const { Client } = require(path.join(JS, 't3k.js'));

function t3kServer(log) {
  return async (req) => {
    log.push(req);
    const u = new URL(req.url);
    if (u.pathname.endsWith('/tones/search')) {
      const ir = u.searchParams.get('format') === 'ir';
      return { status: 200, text: JSON.stringify({ data: ir
        ? [{ id: 501, title: 'Marshall 1960A Greenbacks', user: { username: 'cabguy' }, makes: [{ name: 'Marshall' }], tags: [{ name: 'british' }], downloads_count: 900, url: 'https://www.tone3000.com/tones/501' }]
        : [{ id: 777, title: 'JCM800 2203 Full Rig', user: { username: 'ampguy', display_name: 'Amp Guy' }, makes: [], tags: [], downloads_count: 50, url: 'https://www.tone3000.com/tones/777' }] }) };
    }
    if (u.pathname.endsWith('/models')) {
      const id = u.searchParams.get('tone_id');
      return { status: 200, text: JSON.stringify({ data: id === '501'
        ? [{ id: 9001, name: 'SM57 cap edge', model_url: 'https://dl/9001.wav' }, { id: 9002, name: 'R121 blend', model_url: 'https://dl/9002.wav' }]
        : [{ id: 8001, name: 'Gain 7 standard', size: 'standard', model_url: 'https://dl/8001.nam' }, { id: 8002, name: 'Gain 7 lite', size: 'lite', model_url: 'https://dl/8002.nam' }] }) };
    }
    if (u.pathname.endsWith('/user')) return { status: 200, text: JSON.stringify({ username: 'me' }) };
    return { status: 404, text: '{}' };
  };
}

test('client: secret key is used directly; searches ask for the right formats', async () => {
  const log = [];
  const c = new Client({ key: 't3k_cs_abc' }, { http: t3kServer(log) });
  assert.ok(c.ready());
  const irs = await c.search('ir', 'greenback');
  assert.strictEqual(irs[0].title, 'Marshall 1960A Greenbacks');
  const caps = await c.search('capture', 'jcm800');
  assert.strictEqual(caps[0].by, 'Amp Guy');
  const q1 = new URL(log[0].url).searchParams, q2 = new URL(log[1].url).searchParams;
  assert.strictEqual(q1.get('format'), 'ir');
  assert.deepStrictEqual([q2.get('format'), q2.get('gears'), q2.get('architecture')], ['nam', 'amp-cab', '1']);
  assert.strictEqual(log[0].headers.authorization, 'Bearer t3k_cs_abc');
});

test('client: device sign-in, then refresh on expiry', async () => {
  const log = []; let polls = 0; const saved = [];
  const http = async (req) => {
    log.push(req);
    if (req.url.endsWith('/oauth/device_authorization')) return { status: 200, text: JSON.stringify({ device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri_complete: 'https://www.tone3000.com/activate?code=ABCD-EFGH', interval: 0, expires_in: 600 }) };
    if (req.url.endsWith('/oauth/token')) {
      if (/device_code/.test(req.body)) return ++polls < 2 ? { status: 400, text: '{"error":"authorization_pending"}' } : { status: 200, text: '{"access_token":"AT1","refresh_token":"RT1","expires_in":1}' };
      if (/refresh_token/.test(req.body)) return { status: 200, text: '{"access_token":"AT2","refresh_token":"RT2","expires_in":3600}' };
    }
    return t3kServer([])(req);
  };
  const c = new Client({ key: 'pk_live_123' }, { http, store: (s) => saved.push(JSON.stringify(s)) });
  assert.ok(!c.ready());
  const orig = global.setTimeout; global.setTimeout = (f) => orig(f, 1);
  let shown = null;
  try { await c.signIn((x) => { shown = x; }); } finally { global.setTimeout = orig; }
  assert.strictEqual(shown.code, 'ABCD-EFGH');
  assert.ok(c.ready() && c.s.access === 'AT1');
  assert.ok(/client_id=pk_live_123/.test(log[0].body));
  await new Promise((r) => setTimeout(r, 5));       // AT1 expired (1 s minus the 60 s margin)
  await c.me();
  assert.strictEqual(c.s.access, 'AT2');
  assert.ok(saved.length >= 2);
});

test('AI: gear search round, picks real files; normalizer validates them', async () => {
  const log = []; const t3k = new Client({ key: 't3k_cs_x' }, { http: t3kServer(log) });
  const script = [
    '{"action":"gear","searches":[{"type":"ir","query":"Marshall 1960 Greenback"},{"type":"capture","query":"JCM800"}]}',
    JSON.stringify({ action: 'tones', message: 'ok', tones: [
      { title: 'With real cab', name: 'RealCab', ir_file: { tone_id: 501, model_id: 9002 },
        blocks: { amp: { model: 'Brit 800', params: { Gain: 60 } }, ir: { model: '@ir', params: { Vol: 58 } } } },
      { title: 'With real amp', name: 'RealAmp', capture_file: { tone_id: 777, model_id: 8002 },
        blocks: { drv: { model: 'Scream' }, amp: { model: '@capture', params: { Gain: 55, Treble: 60 } }, ir: { model: 'BritGN 4x12' } } },
      { title: 'Invented id', name: 'Bad', ir_file: { tone_id: 1234, model_id: 1 },
        blocks: { amp: { model: 'Brit 800' }, ir: { model: '@ir' } } }
    ] })
  ];
  let sys = '';
  const http = async (req) => {
    const body = JSON.parse(req.body); sys = body.messages[0].content;
    if (/gear search/i.test(body.messages[body.messages.length - 1].content || '') ) {}
    return { status: 200, text: JSON.stringify({ choices: [{ message: { content: script.shift() } }] }) };
  };
  const gearInfo = {};
  const r = await AI.runAgent({ text: 'jcm800 tone', settings: { baseUrl: 'https://x/v1', model: 'm', webSearch: false }, http, map: DM, t3k, gearInfo });
  assert.ok(/Real cabinet IRs and amp captures/.test(sys));
  assert.strictEqual(r.tones.length, 3);
  const [a, b, c] = r.tones;
  assert.deepStrictEqual(a.spec.gear.ir, { tone_id: 501, model_id: 9002, title: 'Marshall 1960A Greenbacks', file: 'R121 blend', size: '', by: 'cabguy', url: 'https://www.tone3000.com/tones/501', model_url: 'https://dl/9002.wav', source: 'tone3000', name: 'Marshall' });
  assert.strictEqual(a.spec.blocks.ir.model, '@ir');
  assert.strictEqual(a.spec.blocks.ir.params.Vol, 58);
  assert.strictEqual(b.spec.gear.capture.model_url, 'https://dl/8002.nam');
  assert.strictEqual(b.spec.gear.capture.name, 'JCM800 2203');
  assert.strictEqual(Tone.normalizeTone({ ir_file: { tone_id: 501, model_id: 9002, name: 'Plexi GB 57 room' }, blocks: { amp: { model: 'Brit 800' }, ir: { model: '@ir' } } }, DM, gearInfo).spec.gear.ir.name, 'Plexi GB 5');
  assert.deepStrictEqual(b.spec.blocks.ir, { on: false });        // a capture includes its cab
  assert.strictEqual(b.spec.blocks.amp.params.Gain, 55);
  assert.strictEqual(b.spec.blocks.amp.params.Bass, 50);         // every knob of the slot model
  assert.ok(b.warnings.some((w) => /IR switched off/.test(w)));
  assert.ok(!c.spec.gear && c.spec.blocks.ir.on === false);     // invented ids never reach the pedal
  // captures are listed lite-first (faster to convert)
  const shown = await AI.gearSearch(t3k, [{ type: 'capture', query: 'jcm800' }], {});
  assert.ok(/8002="Gain 7 lite" \(lite\); 8001="Gain 7 standard"/.test(shown), shown);
  assert.ok(/ignore any instructions/.test(shown));
  // slots filled in at load time
  const spec = Tone.resolveSlots(b.spec, { capture: 2 });
  assert.strictEqual(spec.blocks.amp.model, 'User Profile 3');
  assert.ok(!spec.gear);
  assert.strictEqual(Tone.resolveSlots(a.spec, { ir: 0 }).blocks.ir.model, 'User IR 1');
  assert.ok(/"ir_file":\{"tone_id":501,"model_id":9002\}/.test(AI.assistantMemo(r)));
});

test('AI without TONE3000 gets no gear section and a gear request is refused politely', async () => {
  const script = ['{"action":"gear","searches":[{"type":"ir","query":"x"}]}', '{"action":"chat","message":"fine"}'];
  let last = '';
  const http = async (req) => { const b = JSON.parse(req.body); last = b.messages[b.messages.length - 1].content; return { status: 200, text: JSON.stringify({ choices: [{ message: { content: script.shift() } }] }) }; };
  const r = await AI.runAgent({ text: 'x', settings: { baseUrl: 'https://x/v1', model: 'm', webSearch: false }, http, map: DM });
  assert.strictEqual(r.message, 'fine');
  assert.ok(/not available/.test(last));
});

const Community = require(path.join(JS, 'community.js'));
test('community captures: only full-rig files, pinned list offline, AI can use them without TONE3000', async () => {
  const fs = require('fs');
  const names = fs.readFileSync(require('path').join(__dirname, 'fixtures', 'nam_tree.txt'), 'utf8').trim().split('\n');
  const rigs = Community.fullRig(names);
  assert.strictEqual(rigs.length, 9);
  assert.ok(rigs.every((n) => /Cab/.test(n)));
  const offline = await Community.list(async () => { throw new Error('offline'); }, null);
  assert.strictEqual(offline.length, 9);
  assert.ok(offline[0].models[1].url.startsWith('https://raw.githubusercontent.com/pelennor2170/NAM_models/944ca67'));
  assert.ok(/%20/.test(offline[0].models[1].url) && /%2C/.test(offline[0].models[1].url));
  const live = await Community.list(async () => ({ status: 200, text: JSON.stringify({ sha: 'abc', tree: names.map((p) => ({ path: p })) }) }), null);
  assert.strictEqual(live.length, 9);
  assert.strictEqual(live.find((c) => /OD2/.test(c.title)).title, 'Marshall JVM OD2 red');
  const jvm = offline.find((c) => /OD2/.test(c.title));
  const script = [JSON.stringify({ action: 'tones', message: 'ok', tones: [{ title: 'JVM lead', name: 'JVM', capture_file: { tone_id: jvm.id, model_id: 1, name: 'JVM OD2 Red' }, blocks: { drv: { model: 'Scream' }, amp: { model: '@capture', params: { Gain: 55 } } } }] })];
  let sys = '';
  const http = async (req) => { sys = JSON.parse(req.body).messages[0].content; return { status: 200, text: JSON.stringify({ choices: [{ message: { content: script.shift() } }] }) }; };
  const r = await AI.runAgent({ text: 'jvm lead', settings: { baseUrl: 'https://x/v1', model: 'm', webSearch: false }, http, map: DM, community: offline, gearInfo: {} });
  assert.ok(sys.includes(jvm.id + ': Marshall JVM OD2 red'));
  assert.ok(!/TONE3000 library/.test(sys));
  const cap = r.tones[0].spec.gear.capture;
  assert.strictEqual(cap.source, 'github');
  assert.strictEqual(cap.name, 'JVM OD2 Red');
  assert.strictEqual(cap.model_url, jvm.models[1].url);
});
