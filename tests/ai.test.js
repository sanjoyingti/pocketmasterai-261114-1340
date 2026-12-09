// Tone AI: prompt, JSON handling, search parsing, validation, and the whole path
// "user message -> AI -> web search -> ranked tones -> pedal" against a simulated pedal.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const JS = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www', 'js');
const P = require(path.join(JS, 'protocol.js'));
const DM = require(path.join(JS, 'device_map.js'));
const { PocketMaster } = require(path.join(JS, 'device.js'));
const { FakePedal } = require(path.join(JS, 'fake_pedal.js'));
const Tone = require(path.join(JS, 'tone.js'));
const AI = require(path.join(JS, 'ai.js'));

test('catalog lists every selectable model and the prompt stays a sane size', () => {
  const cat = Tone.catalogText(DM);
  for (const key of Tone.KEYS) for (const m of Tone.selectable(DM, key)) assert.ok(cat.includes('"' + m.name + '"'), m.name);
  assert.ok(!/User IR|User Profile/.test(cat));
  const sys = AI.systemPrompt(DM, { search: true });
  console.log('    system prompt:', sys.length, 'chars');
  assert.ok(sys.length < 16000);
});

test('every model the pedal has gets a real-gear hint', () => {
  for (const key of Tone.KEYS) for (const m of Tone.selectable(DM, key)) assert.ok(Tone.hintFor(key, m.name), key + ' ' + m.name);
});

test('extractJson copes with fences, thinking and trailing commas', () => {
  assert.deepStrictEqual(AI.extractJson('```json\n{"action":"chat","message":"hi"}\n```'), { action: 'chat', message: 'hi' });
  assert.deepStrictEqual(AI.extractJson('<think>{"x":1}</think> Sure! {"action":"search","queries":["a",],}'), { action: 'search', queries: ['a'] });
  assert.deepStrictEqual(AI.extractJson('{"m":"brace } in \\"string\\""}'), { m: 'brace } in "string"' });
  assert.strictEqual(AI.extractJson('no json here'), null);
});

test('normalizeTone repairs sloppy AI output into a valid, complete spec', () => {
  const t = Tone.normalizeTone({
    title: 'Cliffs of Dover – lead', name: 'Dövér Lead Tone!!',
    match: 140,
    chain: ['gate', 'delay', 'drive', 'amp', 'cab', 'reverb'],
    blocks: {
      gate: { params: { Threshold: 30 } },
      drive: { model: 'tube screamer', params: { Drive: 12, Tone: '55%', Level: 180 } },
      amp: { model: 'Brit 50 JP', params: { Gain: 72, Mid: 68, Presence: 50, Sparkle: 9 } },
      cab: 'BritGN 4x12',
      eq: { on: false, model: 'GT EQ 1' },
      fx2: { model: 'Shimmer Machine' },
      delay: { model: 'Tube', params: { Time: 5000, Feedback: 25, Mix: 20 } },
      reverb: { model: 'plate1', params: { Mix: 15 } },
      looper: { on: true }
    },
    preset_volume: '72'
  }, DM);
  assert.strictEqual(t.name, 'Dvr Lead T');
  assert.strictEqual(t.match, 100);
  assert.deepStrictEqual(t.spec.chain, ['nr', 'dly', 'fx1', 'drv', 'amp', 'ir', 'eq', 'rvb', 'fx2']);
  assert.strictEqual(t.spec.blocks.nr.params.THRE, 30);
  assert.strictEqual(t.spec.blocks.drv.model, 'Scream');       // "tube screamer" is not on the pedal by that name
  assert.strictEqual(t.spec.blocks.drv.params.Gain, 12);
  assert.strictEqual(t.spec.blocks.drv.params.Tone, 55);
  assert.strictEqual(t.spec.blocks.drv.params.Vol, 100);       // clamped
  assert.strictEqual(t.spec.blocks.amp.model, 'Brit 50JP');
  assert.strictEqual(t.spec.blocks.amp.params['Gain 1'], 72);
  assert.strictEqual(t.spec.blocks.amp.params.Middle, 68);
  assert.strictEqual(t.spec.blocks.amp.params['Gain 2'], 50);  // untouched knob = model default, sent explicitly
  assert.strictEqual(t.spec.blocks.ir.model, 'BritGN 4x12');
  assert.deepStrictEqual(t.spec.blocks.eq, { on: false });
  assert.deepStrictEqual(t.spec.blocks.fx2, { on: false });    // invented model -> off, with a warning
  assert.deepStrictEqual(t.spec.blocks.fx1, { on: false });    // not mentioned -> off
  assert.strictEqual(t.spec.blocks.dly.params.Time, 1000);
  assert.strictEqual(t.spec.blocks.dly.params['F.Back'], 25);
  assert.strictEqual(t.spec.blocks.rvb.model, 'Plate 1');
  assert.strictEqual(t.spec.preset_volume, 72);
  assert.ok(t.warnings.some((w) => /Shimmer Machine/.test(w)));
  assert.ok(t.warnings.some((w) => /Sparkle/.test(w)));
  assert.ok(P.setChain(t.spec.chain.map((k) => DM.blocks.find((b) => b.key === k).module)));
});

test('"tube screamer" resolves through the hint-free matcher only when unambiguous', () => {
  assert.strictEqual(Tone.matchModel(DM, 'drv', 'Scream').name, 'Scream');
  assert.strictEqual(Tone.matchModel(DM, 'amp', 'brit800').name, 'Brit 800');
  assert.strictEqual(Tone.matchModel(DM, 'amp', 'Marshall Super Lead 1959'), null);
});

test('Bing result page parses', () => {
  const r = AI.parseBing(fs.readFileSync(path.join(__dirname, 'fixtures', 'bing_sample.html'), 'utf8'));
  assert.ok(r.length >= 3);
  for (const x of r) { assert.ok(/^https?:\/\//.test(x.url) && !/bing\.com/.test(x.url), x.url); assert.ok(x.title); }
});

test('DuckDuckGo result pages parse', () => {
  const html = '<div class="result"><h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdover%3Fa%3D1&amp;rut=abc">Eric Johnson &amp; <b>Cliffs</b> rig</a></h2><a class="result__snippet" href="x">Strat into a <b>Marshall</b> plexi&#x27;s lead channel</a></div>' +
    '<div class="result"><a class="result__a" href="https://gear.example.org/ej">EJ gear</a><a class="result__snippet" href="y">Fuzz Face, Echoplex</a></div>';
  assert.deepStrictEqual(AI.parseDDG(html), [
    { title: 'Eric Johnson & Cliffs rig', url: 'https://example.com/dover?a=1', snippet: "Strat into a Marshall plexi's lead channel" },
    { title: 'EJ gear', url: 'https://gear.example.org/ej', snippet: 'Fuzz Face, Echoplex' }]);
  const lite = "<a rel=\"nofollow\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2F1\" class='result-link'>One</a><td class='result-snippet'>first</td>";
  assert.deepStrictEqual(AI.parseDDGLite(lite), [{ title: 'One', url: 'https://a.example/1', snippet: 'first' }]);
});

// --- a scripted "AI server" + "web" -------------------------------------------------
function world(script) {
  const calls = [];
  const http = async (req) => {
    calls.push(req);
    if (/duckduckgo\.com\/html/.test(req.url)) {
      return { status: 200, text: '<a class="result__a" href="https://tones.example/dover">Cliffs of Dover tone guide</a><a class="result__snippet">Eric Johnson: Strat, Tube Driver, 100W Marshall, Echoplex. Tempo 190 BPM.</a>' +
        '<a class="result__a" href="https://gear.example/ej">Eric Johnson rig rundown</a><a class="result__snippet">Dirty lead: Fuzz Face into Marshall plexi with 4x12 greenbacks.</a>' };
    }
    if (/tones\.example|gear\.example/.test(req.url)) {
      return { status: 200, text: '<html><script>evil()</script><p>For the lead tone the Marshall amp gain was high, treble low, with a tape echo delay and a touch of plate reverb.</p><p>Buy socks.</p></html>' };
    }
    if (/\/chat\/completions$/.test(req.url) || /\/messages$/.test(req.url)) {
      const body = JSON.parse(req.body), out = script.shift();
      if (out === undefined) throw new Error('script exhausted');
      if (typeof out === 'object' && out.status) return out;
      const text = typeof out === 'function' ? out(body, req) : out;
      return /\/messages$/.test(req.url)
        ? { status: 200, text: JSON.stringify({ content: [{ type: 'text', text }] }) }
        : { status: 200, text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }) };
    }
    return { status: 404, text: 'not found' };
  };
  return { http, calls };
}
const TONES = JSON.stringify({
  action: 'tones', message: 'Eric Johnson used a Strat into a Tube Driver and a 100W Marshall with an Echoplex.',
  tones: [
    { title: 'Cliffs of Dover - main lead', name: 'DoverLead', match: 84, summary: 'Violin-like lead.', guitar: 'Neck pickup, tone rolled back.',
      chain: ['nr', 'fx1', 'drv', 'amp', 'ir', 'eq', 'fx2', 'dly', 'rvb'],
      blocks: { nr: { params: { THRE: 25 } }, drv: { model: 'Scream', params: { Gain: 18, Tone: 45, Vol: 78 } },
        amp: { model: 'Brit 50JP', params: { 'Gain 1': 72, 'Gain 2': 35, Bass: 45, Middle: 72, Treble: 42, Pres: 40, Vol: 60 } },
        ir: { model: 'BritGN 4x12', params: { Vol: 55 } }, eq: { model: 'GT EQ 1', params: { '800Hz': 6, '4kHz': -8 } },
        dly: { model: 'Tube', params: { Mix: 20, Time: 316, 'F.Back': 26 } }, rvb: { model: 'Plate 1', params: { Mix: 14, Decay: 42 } } },
      preset_volume: 70 },
    { title: 'Cliffs of Dover - clean intro', name: 'DoverClean', match: 80, summary: 'Glassy clean.',
      blocks: { fx1: { model: 'COMP 1', params: { Sustain: 30 } }, amp: { model: 'Dark Twin', params: { Gain: 28, Bright: 'on' } }, ir: { model: 'Double 2x12' },
        fx2: { model: 'A-Chorus', params: { Depth: 30, Rate: 0.8 } }, rvb: { model: 'Spring', params: { Mix: 25 } } }, preset_volume: 72 },
    { title: 'Broken one', name: 'x', blocks: { amp: { model: 'Dumble Overdrive Special' } } }
  ]
});
const SETTINGS = { format: 'openai', baseUrl: 'https://llm.example/v1/', apiKey: 'sk-test', model: 'some-model', webSearch: true };

test('agent: searches the web by itself, then returns ranked, validated tones', async () => {
  const w = world(['{"action":"search","queries":["Eric Johnson Cliffs of Dover amp settings","Cliffs of Dover BPM"]}', '```json\n' + TONES + '\n```']);
  const seen = [];
  const r = await AI.runAgent({ text: 'find the guitar tone for cliffs of dover by eric johnson', history: [], settings: SETTINGS, http: w.http, map: DM, onStatus: (s) => seen.push(s) });
  assert.strictEqual(r.tones.length, 2);                        // the invented-amp tone is dropped
  assert.strictEqual(r.tones[0].title, 'Cliffs of Dover - main lead');
  assert.strictEqual(r.tones[0].spec.blocks.dly.params.Time, 316);
  assert.strictEqual(r.tones[1].spec.blocks.fx2.params.Rate, 0.8);
  assert.ok(r.sources.length >= 2 && r.sources[0].url === 'https://tones.example/dover');
  assert.ok(seen.some((s) => /Searching the web/.test(s)));
  const llm = w.calls.filter((c) => /chat\/completions/.test(c.url));
  assert.strictEqual(llm.length, 2);
  assert.strictEqual(llm[0].url, 'https://llm.example/v1/chat/completions');
  assert.strictEqual(llm[0].headers.authorization, 'Bearer sk-test');
  const second = JSON.parse(llm[1].body).messages;
  const fed = second[second.length - 1].content;
  assert.ok(/SEARCH RESULTS/.test(fed) && /Tube Driver/.test(fed) && /PAGE EXCERPT: .*tape echo/.test(fed));
  assert.ok(!/evil\(\)|socks/.test(fed));
});

test('agent: invalid JSON is retried once; search off never searches', async () => {
  const w = world(['Sure! Here are some tones for you.', TONES]);
  const r = await AI.runAgent({ text: 'best blues tone of the 80s', settings: Object.assign({}, SETTINGS, { webSearch: false }), http: w.http, map: DM });
  assert.strictEqual(r.tones.length, 2);
  assert.ok(!w.calls.some((c) => /duckduckgo|bing/.test(c.url)));
  assert.ok(/Web search is switched off/.test(JSON.parse(w.calls[0].body).messages[0].content));
});

test('agent: Anthropic format and custom base URL with a pasted endpoint', async () => {
  const w = world([(body, req) => { assert.strictEqual(req.headers['x-api-key'], 'k'); assert.ok(body.system && body.max_tokens); return '{"action":"chat","message":"Hello"}'; }]);
  const r = await AI.runAgent({ text: 'hi', settings: { format: 'anthropic', baseUrl: 'proxy.example/v1/messages', apiKey: 'k', model: 'm' }, http: w.http, map: DM });
  assert.strictEqual(r.message, 'Hello');
  assert.strictEqual(w.calls[0].url, 'https://proxy.example/v1/messages');
});

test('agent: API errors become plain messages', async () => {
  await assert.rejects(AI.runAgent({ text: 'x', settings: SETTINGS, http: world([{ status: 401, text: '{"error":{"message":"bad key"}}' }]).http, map: DM }), /rejected the key.*bad key/);
  await assert.rejects(AI.runAgent({ text: 'x', settings: { baseUrl: '', model: '' }, http: async () => ({}), map: DM }), /Open Settings/);
  await assert.rejects(AI.runAgent({ text: 'x', settings: SETTINGS, http: async () => { throw new Error('timeout'); }, map: DM }), /Could not reach the AI/);
});

test('end to end: chosen tone lands on the pedal exactly, then saves to a slot', async () => {
  const w = world(['{"action":"search","queries":["cliffs of dover tone"]}', TONES]);
  const r = await AI.runAgent({ text: 'cliffs of dover', settings: SETTINGS, http: w.http, map: DM });
  const fake = new FakePedal(DM, { chunk: 5 });
  const dev = new PocketMaster(DM, fake, { sendGap: 0, dumpTimeout: 80, namesTimeout: 80, replyTimeout: 80 });
  await dev.connect();
  for (const tone of r.tones) {
    const res = await dev.loadTone(tone.spec);
    assert.deepStrictEqual(res.diffs, [], tone.title);
    for (const key of Tone.KEYS) {
      const want = tone.spec.blocks[key], got = res.state.blocks[key];
      assert.strictEqual(got.on, want.on, key);
      if (want.on) {
        if (want.model) assert.strictEqual(got.model, want.model);
        assert.deepStrictEqual(got.params, want.params, tone.title + ' ' + key);
      }
    }
  }
  const saved = await dev.save(11, r.tones[1].name);
  assert.ok(saved.verified);
  assert.strictEqual(fake.slots[11].name, 'DoverClean');
  // follow-up memory keeps full specs so "more gain on the second one" can work
  const memo = JSON.parse(AI.assistantMemo(r));
  assert.strictEqual(memo.tones[1].blocks.amp.model, 'Dark Twin');
});

test('imported user IRs / captured amps are offered to the AI and can be selected', () => {
  const sys = AI.systemPrompt(DM, { search: true, userSlots: { ir: ['EJ Plexi', '', '', '', ''], clone: ['', 'Dumble ODS', '', '', ''] } });
  assert.ok(/"User IR 1" = .*"EJ Plexi"/.test(sys) && /"User Profile 2" = .*"Dumble ODS"/.test(sys));
  assert.ok(!/User IR 2/.test(sys));
  assert.ok(/Do not use "User IR"/.test(AI.systemPrompt(DM, { search: true })));
  const t = Tone.normalizeTone({ title: 'x', blocks: { amp: { model: 'User Profile 2', params: { Gain: 60 } }, ir: { model: 'User IR 1' } } }, DM);
  assert.strictEqual(t.spec.blocks.amp.model, 'User Profile 2');
  assert.strictEqual(t.spec.blocks.ir.model, 'User IR 1');
});
