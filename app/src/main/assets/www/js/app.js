/* Screens: Tone AI (chat), Pedal (live state + editing), Settings (custom AI API). */
(function () {
  'use strict';
  var P = window.PMProtocol, Dev = window.PMDevice, Tone = window.PMTone, AI = window.PMAI, Plat = window.PMPlatform, W = window.PMWav, PV = window.PMPreview;
  var MAP = window.DEVICE_MAP, PocketMaster = Dev.PocketMaster;
  var $ = function (id) { return document.getElementById(id); };

  /** h('div', {class:'x', onclick: fn}, child, 'text', [more]) */
  function h(tag, attrs) {
    var el = document.createElement(tag), k;
    for (k in (attrs || {})) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (arguments.length > 2) { for (var j = 1; j < arguments.length; j++) add(el, arguments[j]); return; }
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(function (x) { add(el, x); });
    else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  }
  function load(key, def) { try { var v = JSON.parse(localStorage.getItem(key)); return v === null ? def : v; } catch (e) { return def; } }
  function store(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } }

  // ------------------------------------------------------------------ state
  var settings = Object.assign({ preset: 'openai', format: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: '', model: '',
    webSearch: true, autoLoad: false, demo: !Plat.native, learn: false, learnOut: null, autoUpdate: true, updateRepo: '' }, load('pm.settings', {}));
  if (!Plat.native) settings.demo = true;
  var chat = load('pm.chat', []);          // [{role, text, tones, sources, notes, memo, error}]
  var gearCache = load('pm.gear', {});      // TONE3000 packs the AI has seen (id -> files)
  var slotBook = load('pm.slots', { ir: {}, clone: {} });   // slots this app wrote: slot -> {model_id, name, at}
  var t3k = new window.PMT3K.Client(load('pm.t3k', {}), { http: Plat.http, download: Plat.download, store: function (st) { store('pm.t3k', st); } });
  var busy = false, statusText = '', tab = 'chat';
  var toneUi = {};                         // "msg:tone" -> {state, text, progress, open, diffs}
  var trialFrom = null;                    // preset index the pedal was on before trying AI tones
  var loadedKey = null, openBlock = null, connecting = false, modelList = null, testResult = null;
  var dev = null;

  function makeDevice() {
    if (dev) { try { dev.transport.close(); } catch (e) { /* closed */ } }
    var transport = settings.demo ? new window.PMFake.FakePedal(MAP) : Plat.nativeTransport();
    dev = new PocketMaster(MAP, transport, settings.demo ? { sendGap: 4 } : {});
    dev.on(function (what) {
      renderConn();
      if (tab === 'device' && !dragging) renderDevice();
    });
    renderConn();
  }
  function saveSettings() { store('pm.settings', settings); }
  function saveChat() { store('pm.chat', chat.slice(-40)); }

  // ------------------------------------------------------------------ toast + sheet
  var toastTimer = null;
  function toast(msg, bad) {
    var t = $('toast');
    t.textContent = msg; t.className = bad ? 'bad' : ''; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, bad ? 6000 : 2600);
  }
  function openSheet(content) { sheetOnClose = null; var s = $('sheet'); s.textContent = ''; add(s, content); $('sheet-wrap').hidden = false; }
  var sheetOnClose = null;
  function closeSheet() { $('sheet-wrap').hidden = true; var f = sheetOnClose; sheetOnClose = null; if (f) f(); }
  $('sheet-bg').addEventListener('click', closeSheet);
  window.__back = function () {           // Android back button: close sheet, else leave chat tab, else exit
    if (!$('sheet-wrap').hidden) { closeSheet(); return true; }
    if (tab !== 'chat') { showTab('chat'); return true; }
    return false;
  };

  // ------------------------------------------------------------------ connection
  function renderConn() {
    var c = $('conn'), on = dev && dev.connected;
    c.className = 'conn' + (on ? ' on' : '') + (connecting ? ' busy' : '');
    var trying = on && loadedKey && trialFrom !== null;
    $('conn-text').textContent = connecting ? 'Connecting…' : trying ? 'Not saved' : (on ? (settings.demo ? 'Demo pedal' : (dev.state && dev.state.preset ? dev.state.preset + ' · ' : '') + (dev.link === 'bluetooth' ? 'Bluetooth' : 'USB')) : 'Not connected');
  }
  async function connect(quiet) {
    if (connecting) return false;
    if (dev.connected) return true;
    connecting = true; renderConn();
    try {
      await dev.connect();
      if (!quiet) toast('Connected to ' + dev.portName + (dev.link === 'bluetooth' ? ' over Bluetooth' : ' over USB'));
      dev.readNames().catch(function () {});
      dev.readUserSlots().catch(function () {});
      return true;
    } catch (e) {
      if (!quiet) toast(e.message, true);
      return false;
    } finally { connecting = false; renderConn(); if (tab === 'device') renderDevice(); }
  }
  $('conn').addEventListener('click', function () {
    if (dev.connected) showTab('device'); else connect(false);
  });
  Plat.onMidiChanged(function () { if (!settings.demo && !dev.connected) setTimeout(function () { connect(true); }, 600); });

  // ------------------------------------------------------------------ tabs
  function showTab(name) {
    if (name !== 'chat' && preview) { stopSource(); preview = null; }
    tab = name;
    ['chat', 'song', 'device', 'settings'].forEach(function (t) { $('tab-' + t).classList.toggle('active', t === name); });
    Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (b) { b.classList.toggle('active', b.dataset.tab === name); });
    $('title').textContent = { chat: 'Tone AI', song: 'Song', device: 'Pedal', settings: 'Settings' }[name];
    if (name === 'device') { renderDevice(); renderExtras(); if (dev.connected) dev.refresh().catch(function () {}); }
    if (name === 'song') renderSong();
    if (name === 'settings') renderSettings();
    updateClear();
  }
  Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (b) {
    b.addEventListener('click', function () { showTab(b.dataset.tab); });
  });

  // ------------------------------------------------------------------ chat
  var SUGGEST = [
    ['Cliffs of Dover - Eric Johnson', 'A specific song: the app finds the rig and builds it'],
    ['Best blues guitar tones of the 80s', 'A style or era: ranked list to choose from'],
    ['Comfortably Numb second solo', 'One part of a song'],
    ['Clean funk tone like Nile Rodgers', 'In the style of a player']
  ];
  function ui(key) { return toneUi[key] || (toneUi[key] = {}); }

  function toneCard(t, mi, ti) {
    var key = mi + ':' + ti, u = ui(key), spec = t.spec;
    var card = h('div', { class: 'tone' + (loadedKey === key ? ' loaded' : '') });
    add(card, h('div', { class: 'tone-head' },
      h('div', { class: 'rank' + (ti === 0 ? ' top' : '') }, ti + 1),
      h('div', { class: 'tone-title' }, t.title),
      t.match !== null && t.match !== undefined ? h('div', { class: 'match' }, '~' + t.match + '%') : null));
    if (t.summary) add(card, h('div', { class: 'tone-sum' }, t.summary));
    add(card, h('div', { class: 'path' }, Tone.pathText(spec) || 'direct'));
    var gear = t.spec.gear || {};
    [['ir', 'Real cabinet IR'], ['capture', 'Real amp capture']].forEach(function (g) {
      var f = gear[g[0]];
      if (f) add(card, h('div', { class: 'gearline' }, h('b', null, g[1] + ': '), f.title, f.file && f.file !== f.title ? ' · ' + f.file : '',
        f.by ? h('span', null, ' by ' + f.by) : null,
        f.url ? h('button', { class: 'linkbtn', type: 'button', onclick: function () { Plat.openUrl(f.url); } }, f.source === 'github' ? 'GitHub' : 'TONE3000') : null));
    });
    if (t.guitar) add(card, h('div', { class: 'tip' }, h('b', null, 'On the guitar: '), t.guitar));
    if (u.open) {
      var det = h('div', { class: 'details' });
      spec.chain.forEach(function (k) {
        var b = spec.blocks[k];
        var vals = b.on ? Object.keys(b.params || {}).map(function (n) { return n + ' ' + b.params[n]; }).join(' · ') : '';
        add(det, h('div', { class: 'drow' + (b.on ? '' : ' off') }, h('div', { class: 'k' }, k.toUpperCase()),
          h('div', { class: 'v' }, b.on ? [h('b', null, b.model || 'Gate'), ' ', h('span', null, vals)] : 'off')));
      });
      if (spec.preset_volume !== undefined) add(det, h('div', { class: 'drow' }, h('div', { class: 'k' }, 'VOL'), h('div', { class: 'v' }, h('span', null, 'preset volume ' + spec.preset_volume))));
      (t.warnings || []).forEach(function (w) { add(det, h('div', { class: 'warn' }, w)); });
      add(card, det);
    }
    if (u.state === 'loading') {
      add(card, h('div', { class: 'tone-state' }, h('span', { class: 'spin' }), u.text || 'Loading…'));
      add(card, h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.round((u.progress || 0) * 100) + '%' })));
    } else if (u.state === 'ok') {
      add(card, h('div', { class: 'tone-state ok' }, '✓ ' + u.text));
    } else if (u.state === 'bad') {
      add(card, h('div', { class: 'tone-state bad' }, u.text));
    }
    var pv = previewOf(key);
    if (pv) add(card, previewPanel(key, t, pv));
    if (u.tweak) {
      add(card, h('div', { class: 'tweaks' }, Tw.LIST.map(function (x) {
        return h('button', { class: 'pill', type: 'button', onclick: function () { tweakTone(mi, ti, x.id); } }, x.label);
      }), t.orig ? h('button', { class: 'pill on', type: 'button', onclick: function () { tweakTone(mi, ti, 'reset'); } }, 'Reset') : null));
      if ((t.tweaked || []).length) add(card, h('div', { class: 'note' }, 'Changed: ' + t.tweaked.slice(-6).join(', ') + (loadedKey === key ? '. Changes go to the pedal straight away.' : '. Load it to hear the changes on the pedal.')));
    }
    var msg = chat[mi];
    var loading = u.state === 'loading';
    add(card, h('div', { class: 'tone-actions' },
      h('button', { class: 'btn' + (pv ? ' on' : ''), type: 'button', onclick: function () { pv ? stopPreview(true) : startPreview(key, t); } }, pv ? 'Close preview' : '▶ Preview'),
      h('button', { class: 'btn primary', type: 'button', disabled: loading, onclick: function () { loadTone(mi, ti); } },
        loadedKey === key ? 'Load again' : 'Load on pedal'),
      loadedKey === key && u.state === 'ok' ? h('button', { class: 'btn', type: 'button', onclick: function () { saveSheet(t.name); } }, 'Save to slot…') : null,
      loadedKey === key && u.state === 'ok' && trialFrom !== null ? h('button', { class: 'btn', type: 'button', onclick: undoTrial }, 'Back to ' + P.presetLabel(trialFrom)) : null,
      loadedKey === key && u.state === 'ok' && msg.analysis ? h('button', { class: 'btn', type: 'button', onclick: function () { pedalMatch(mi, ti); } }, 'Match with my pedal') : null,
      h('button', { class: 'btn' + (u.tweak ? ' on' : ''), type: 'button', onclick: function () { u.tweak = !u.tweak; renderChat(true); } }, 'Tweak'),
      h('button', { class: 'btn ghost', type: 'button', onclick: function () { shareSheet(t); } }, 'Share'),
      h('button', { class: 'btn ghost', type: 'button', onclick: function () { u.open = !u.open; renderChat(true); } }, u.open ? 'Hide settings' : 'Show settings')));
    return card;
  }

  function renderChat(keepScroll) {
    var box = $('chat'), sc = $('chat-scroll'), top = sc.scrollTop;
    box.textContent = '';
    if (!chat.length && !busy) {
      add(box, h('div', { class: 'empty' },
        h('h1', null, 'What tone are you after?'),
        h('p', null, 'Name a song, a player or a style. I look up the rig, rebuild it from the Pocket Master’s amps and effects, and load it on the pedal when you pick one.'),
        h('div', { class: 'chips' }, SUGGEST.map(function (s) {
          return h('button', { class: 'chip', type: 'button', onclick: function () { send(s[0]); } }, s[0], h('small', null, s[1]));
        }))));
    }
    chat.forEach(function (m, mi) {
      if (m.role === 'user') { add(box, h('div', { class: 'msg user' }, m.text, m.fromSong ? h('div', { class: 'note' }, 'Measured from your song file') : null, m.yt ? h('div', { class: 'note' }, 'YouTube: ' + m.yt) : null)); return; }
      if (m.error) { add(box, h('div', { class: 'msg err' }, m.text)); return; }
      if (m.text) add(box, h('div', { class: 'msg ai' }, m.text));
      (m.tones || []).forEach(function (t, ti) { add(box, toneCard(t, mi, ti)); });
      var parts = (m.tones || []).filter(function (t) { return t.part; }).length;
      if (parts >= 2) add(box, packPanel(m, mi));
      if ((m.notes || []).indexOf('search') >= 0) add(box, h('div', { class: 'note' }, 'The web search returned nothing this time, so these come from the AI’s own knowledge.'));
      if (m.sources && m.sources.length) {
        add(box, h('div', { class: 'sources' }, 'Looked at:', m.sources.slice(0, 5).map(function (s) {
          var host = s.url.replace(/^https?:\/\/(www\.)?/, '').split('/')[0];
          return h('button', { type: 'button', onclick: function () { Plat.openUrl(s.url); } }, host);
        })));
      }
    });
    if (busy) add(box, h('div', { class: 'status' }, h('span', { class: 'spin' }), statusText || 'Thinking…'));
    if (chat.length && !busy) add(box, h('div', null, h('button', { class: 'btn ghost small', type: 'button', onclick: askClear }, 'Clear chat')));
    $('send').disabled = busy;
    updateClear();
    if (keepScroll) sc.scrollTop = top; else sc.scrollTop = sc.scrollHeight;
  }
  function clearChat() { stopSource(); preview = null; chat = []; toneUi = {}; loadedKey = null; saveChat(); renderChat(); }
  function updateClear() { $('clear').hidden = !(tab === 'chat' && chat.length && !busy); }
  function askClear() {
    openSheet([h('h3', null, 'Clear the chat?'),
      h('p', null, 'All messages and tone lists are removed from the app. Whatever is on the pedal or saved in its slots stays.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', type: 'button', onclick: function () { closeSheet(); clearChat(); } }, 'Clear chat'),
        h('button', { class: 'btn', type: 'button', onclick: closeSheet }, 'Cancel'))]);
  }
  $('clear').addEventListener('click', askClear);

  function historyForAI() {
    var out = [];
    chat.forEach(function (m) {
      if (m.error) return;
      if (m.role === 'user') out.push({ role: 'user', content: m.aiText || m.text });
      else out.push({ role: 'assistant', content: m.memo || JSON.stringify({ action: 'chat', message: m.text || '' }) });
    });
    return out;
  }
  function pedalContext() {
    if (!dev.connected || !dev.state || !dev.state.blocks) return null;
    var st = dev.state, blocks = {};
    Object.keys(st.blocks).forEach(function (k) { blocks[k] = st.blocks[k].on ? { model: st.blocks[k].model, params: st.blocks[k].params } : { on: false }; });
    return { preset: st.preset, name: st.name, chain: (st.chain || []).map(function (c) { return c.toLowerCase(); }), blocks: blocks, preset_volume: st.preset_volume };
  }

  async function send(text, extra) {
    extra = extra || {};
    text = String(text || '').trim();
    if (!text || busy) return;
    if (!AI.cleanBase(settings.baseUrl) || !settings.model) {
      toast('Set up the AI first: base URL, API key and model.', true);
      showTab('settings');
      return;
    }
    var history = historyForAI();
    var um = { role: 'user', text: text, fromSong: extra.analysis ? true : undefined };
    chat.push(um);
    busy = true; statusText = 'Thinking about the rig…';
    $('input').value = ''; autoGrow();
    renderChat();
    var aiText = text;
    try {
      if (YT.find(text)) {
        statusText = 'Looking up the YouTube link…'; renderChat();
        var yt = await YT.rewrite(Plat.http, text);
        um.yt = yt.info.title; um.aiText = aiText = yt.text; saveChat();
        statusText = 'Thinking about the rig for ' + yt.info.title + '…'; renderChat();
      }
      var r = await AI.runAgent({ text: aiText, history: history, settings: settings, http: Plat.http, map: MAP, deviceState: pedalContext(), userSlots: dev.connected ? dev.userSlots : null, t3k: t3k, gearInfo: gearCache, community: await communityList(), analysis: extra.analysis,
        onStatus: function (s) { statusText = s; renderChat(); } });
      chat.push({ role: 'assistant', text: r.message, tones: r.tones, sources: r.sources, notes: r.notes, memo: AI.assistantMemo(r), analysis: extra.analysis ? extra.analysis.data : undefined });
      store('pm.gear', gearCache);
      busy = false; saveChat(); renderChat();
      if (settings.autoLoad && r.tones.length) loadTone(chat.length - 1, 0);
      return r;
    } catch (e) {
      chat.push({ role: 'assistant', error: true, text: e.message || String(e) });
      busy = false; saveChat(); renderChat();
    }
  }

  // ------------------------------------------------------------------ preview on the phone
  var audioCtx = null, riffs = {}, rendered = {}, preview = null;   // preview: {key, riff, dry, state, src, notes, error}
  var RIFFS = ['riff1.wav', 'riff2.wav'];
  function previewOf(key) { return preview && preview.key === key ? preview : null; }
  function ctxNow() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('This phone cannot play audio from the app.');
    if (!audioCtx) audioCtx = new AC({ sampleRate: 44100 });
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }
  async function riffBuffer(i) {
    if (!riffs[i]) riffs[i] = await ctxNow().decodeAudioData(await Plat.readAudio(RIFFS[i]));
    return riffs[i];
  }
  function stopSource() { if (preview && preview.src) { try { preview.src.stop(); } catch (e) { /* already stopped */ } preview.src = null; } }
  function stopPreview(close) { stopSource(); if (close) preview = null; else if (preview) preview.state = 'stopped'; renderChat(true); }
  function startPreview(key, t) {
    stopSource();
    preview = { key: key, riff: preview && preview.riff || 0, dry: false, state: 'rendering' };
    playPreview(t);
  }
  async function playPreview(t) {
    var pv = preview;
    if (!pv) return;
    stopSource();
    pv.state = 'rendering'; pv.error = null; renderChat(true);
    try {
      var ctx = ctxNow(), id = pv.key + '|' + pv.riff + '|' + (pv.dry ? 'dry' : pv.real ? 'real' : JSON.stringify(t.spec));
      var buf = rendered[id];
      if (!buf && pv.real) {
        var pcm = SG.learned(learnKey(t, pv.riff));
        if (!pcm) { pv.real = false; throw new Error('No pedal recording for this riff yet.'); }
        var bytes = Uint8Array.from(atob(pcm), function (c) { return c.charCodeAt(0); });
        var i16 = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
        buf = ctx.createBuffer(1, i16.length, 44100);
        var ch = buf.getChannelData(0); for (var q = 0; q < i16.length; q++) ch[q] = i16[q] / 32768;
        buf.notes = ['recorded from your pedal'];
        rendered[id] = buf;
      }
      if (!buf) {
        buf = await PV.render(window.OfflineAudioContext || window.webkitOfflineAudioContext, await riffBuffer(pv.riff), t.spec, pv.dry);
        var keys = Object.keys(rendered); if (keys.length > 6) delete rendered[keys[0]];
        rendered[id] = buf;
      }
      if (preview !== pv) return;
      var src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination);
      src.onended = function () { if (preview === pv && pv.src === src) { pv.src = null; pv.state = 'stopped'; renderChat(true); } };
      pv.src = src; pv.notes = buf.notes || []; pv.state = 'playing';
      src.start();
    } catch (e) { pv.state = 'stopped'; pv.error = e.message || String(e); }
    renderChat(true);
  }
  function previewPanel(key, t, pv) {
    var gear = t.spec.gear || {};
    return h('div', { class: 'preview' },
      h('div', { class: 'row wrap' },
        pv.state === 'rendering' ? h('div', { class: 'tone-state' }, h('span', { class: 'spin' }), 'Preparing the sound…')
          : h('button', { class: 'btn small primary', type: 'button', onclick: function () { if (pv.state === 'playing') stopPreview(false); else playPreview(t); } }, pv.state === 'playing' ? '■ Stop' : '▶ Play'),
        h('div', { class: 'pills', style: 'margin:0' },
          RIFFS.map(function (r, i) { return h('button', { class: 'pill' + (pv.riff === i ? ' on' : ''), type: 'button', onclick: function () { pv.riff = i; playPreview(t); } }, 'Riff ' + (i + 1)); }),
          h('button', { class: 'pill' + (pv.dry ? ' on' : ''), type: 'button', onclick: function () { pv.dry = !pv.dry; pv.real = false; playPreview(t); } }, 'Guitar only'),
          settings.learn && SG.learned(learnKey(t, pv.riff)) ? h('button', { class: 'pill' + (pv.real ? ' on' : ''), type: 'button', onclick: function () { pv.real = !pv.real; pv.dry = false; playPreview(t); } }, 'Real pedal') : null)),
      settings.learn && loadedKey === key && ui(key).state === 'ok' ? h('div', { class: 'row wrap' },
        h('button', { class: 'btn small', type: 'button', disabled: !!learnBusy, onclick: function () { learnRecord(key, t, pv); } }, learnBusy ? learnBusy : 'Record the real pedal (riff ' + (pv.riff + 1) + ')'), h('span', { class: 'exp' }, 'experimental')) : null,
      pv.error ? h('div', { class: 'warn' }, pv.error) : null,
      h('div', { class: 'note' }, 'An approximation played by the phone, to compare tones before loading. The pedal’s own amps and effects sound more detailed.' +
        (gear.ir ? ' The real cabinet IR is imitated here.' : '') + (gear.capture ? ' The real amp capture is imitated here.' : '') +
        ((pv.notes || []).length ? ' ' + pv.notes.join('; ') + '.' : '') + ' Headphones recommended.'));
  }

  /** The user picked a tone: connect if needed, send every setting, read it back and verify. */
  async function loadTone(mi, ti) {
    var key = mi + ':' + ti, t = chat[mi].tones[ti], u = ui(key);
    if (u.state === 'loading') return;
    u.state = 'loading'; u.text = dev.connected ? 'Sending to the pedal…' : 'Connecting to the pedal…'; u.progress = 0;
    renderChat(true);
    if (!(await connect(true))) {
      u.state = 'bad';
      u.text = settings.demo ? 'Could not start the demo pedal.' : 'Pedal not found. Switch the Pocket Master on and connect it by USB cable, or turn Bluetooth on (phone and pedal), then tap Load again.';
      renderChat(true);
      return;
    }
    try {
      if (trialFrom === null && dev.current !== null && dev.current !== undefined) trialFrom = dev.current;
      var spec = t.spec;
      if (spec.gear) {
        var slots = await installGear(spec.gear, function (text, f) {
          u.text = text; u.progress = f; renderChat(true);
        });
        if (!slots) { u.state = null; renderChat(true); return; }
        spec = Tone.resolveSlots(spec, slots);
        u.slots = slots;
      } else u.slots = null;
      var last = 0;
      var res = await dev.loadTone(spec, function (i, n) {
        u.progress = i / n; u.text = 'Sending to the pedal… ' + i + '/' + n;
        var now = Date.now();
        if (now - last > 90 || i === n) { last = now; renderChat(true); }
      });
      loadedKey = key;
      Object.keys(toneUi).forEach(function (k) { if (k !== key && toneUi[k].state !== 'loading') toneUi[k].state = null; });
      if (!res.diffs.length) { u.state = 'ok'; u.text = 'Playing on the pedal now. Not saved yet: play your guitar to try it. All ' + res.sent + ' settings checked.'; }
      else { u.state = 'bad'; u.text = 'Loaded, but the pedal reports ' + res.diffs.length + ' setting(s) differently: ' + res.diffs.slice(0, 3).join('; '); }
    } catch (e) {
      u.state = 'bad'; u.text = 'Loading failed: ' + (e.message || e);
    }
    renderChat(true);
    renderConn();
  }

  // ------------------------------------------------------------------ real IRs / captures
  var communityCache = null;
  async function communityList() {
    if (!communityCache) {
      try { communityCache = await window.PMCommunity.list(Plat.http, { get: function () { return load('pm.community', null); }, set: function (v) { store('pm.community', v); } }); }
      catch (e) { communityCache = window.PMCommunity.pinned(); }
    }
    return communityCache;
  }
  /** Download, convert and write a tone's TONE3000 files into User slots. -> {ir, capture} slot
   *  indexes, or null if the user cancelled. A slot holding the same file is reused untouched. */
  async function installGear(gear, progress) {
    var out = {};
    ['ir', 'capture'].forEach(function (k) {
      if (gear[k] && gear[k].source !== 'github' && !t3k.ready()) throw new Error('This tone uses a file from TONE3000. Connect TONE3000 in Settings first.');
    });
    progress('Checking the pedal\'s User slots…', 0);
    await dev.readUserSlots();
    var kinds = ['ir', 'capture'].filter(function (k) { return gear[k]; });
    for (var i = 0; i < kinds.length; i++) {
      var kind = kinds[i], f = gear[kind], book = slotBook[kind === 'ir' ? 'ir' : 'clone'];
      var names = (dev.userSlots || {})[kind === 'ir' ? 'ir' : 'clone'] || [];
      var label = kind === 'ir' ? 'IR' : 'amp capture';
      var maxName = kind === 'ir' ? P.IR_NAME_MAX : P.CLONE_NAME_MAX;
      var slotName = String(f.name || Tone.slotName(f.title, maxName)).slice(0, maxName).trim() || (kind === 'ir' ? 'AI IR' : 'AI Capture');
      // same file already in a slot (and still there)?
      var reuse = Object.keys(book).filter(function (k) { return book[k].model_id === f.model_id && names[k] === book[k].name; })[0];
      if (reuse !== undefined) { out[kind] = Number(reuse); continue; }
      var slot = await chooseSlot(kind, names, book);
      if (slot === null) return null;
      progress('Downloading the ' + label + (f.source === 'github' ? ' from GitHub…' : ' from TONE3000…'), 0.05);
      var bytes;
      if (f.source === 'github') {
        var dl = await Plat.download(f.model_url, {}, 90000);
        if (dl.status !== 200) throw new Error('Could not download the capture from GitHub (' + dl.status + ').');
        bytes = dl.bytes;
      } else bytes = await t3k.download(f.model_url);
      var write;
      if (kind === 'ir') {
        var ir = W.toDevice(bytes);
        write = function (cb) { return dev.uploadIr(slot, slotName, ir.samples, cb); };
      } else {
        var json = new TextDecoder('utf-8').decode(bytes);
        progress('Converting the amp capture for the pedal (about a minute)…', 0.1);
        var arr = await Plat.convertNam(json, function (stage, fr) { progress(stage + '… ' + Math.round(fr * 100) + '%', 0.1 + 0.6 * fr); });
        var clo = P.cloEncode({ biquad: arr.q, gains: arr.g, arrayA: arr.a, arrayB: arr.b }, P.CLO_UPLOAD_TAPS);
        write = function (cb) { return dev.uploadClone(slot, slotName, clo, cb); };
      }
      var base = kind === 'ir' ? 0.1 : 0.7, span = kind === 'ir' ? 0.85 : 0.28;
      var res = await write(function (n, total) { progress('Writing the ' + label + ' to User ' + (kind === 'ir' ? 'IR ' : 'Profile ') + (slot + 1) + '… ' + n + '/' + total, base + span * n / total); });
      book[slot] = { model_id: f.model_id, name: res.name, title: f.title, at: Date.now() };
      store('pm.slots', slotBook);
      out[kind] = slot;
    }
    return out;
  }
  /** Empty slot first, then the oldest slot this app wrote; a slot with the user's own file is only
   *  replaced after asking. -> slot index or null (cancelled). */
  function chooseSlot(kind, names, book) {
    var i;
    for (i = 0; i < P.USER_SLOTS; i++) if (!names[i]) return Promise.resolve(i);
    var mine = Object.keys(book).filter(function (k) { return names[k] === book[k].name; })
      .sort(function (a, b) { return book[a].at - book[b].at; });
    if (mine.length) return Promise.resolve(Number(mine[0]));
    var what = kind === 'ir' ? 'User IR' : 'User Profile';
    return new Promise(function (resolve) {
      var done = false;
      function pick(v) { if (done) return; done = true; closeSheet(); resolve(v); }
      var grid = h('div', { class: 'slots' });
      for (var k = 0; k < P.USER_SLOTS; k++) (function (k) {
        add(grid, h('button', { class: 'slot', type: 'button', onclick: function () { pick(k); } }, h('b', null, (kind === 'ir' ? 'IR' : 'UP') + (k + 1)), h('span', null, names[k] || 'empty')));
      })(k);
      openSheet([h('h3', null, 'Which ' + what + ' slot may be replaced?'),
        h('p', null, 'All 5 ' + what + ' slots hold files you imported yourself. Pick one for this tone; its file is replaced on the pedal. Presets that use that slot will sound different.'),
        grid, h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn', type: 'button', onclick: function () { pick(null); } }, 'Cancel'))]);
      sheetOnClose = function () { pick(null); };
    });
  }

  /** Throw away the tone being tried: reload the saved preset the pedal was on before. */
  async function undoTrial() {
    if (trialFrom === null) return;
    var idx = trialFrom;
    try {
      await dev.select(idx);
      trialFrom = null; loadedKey = null;
      Object.keys(toneUi).forEach(function (k) { if (toneUi[k].state === 'ok') toneUi[k].state = null; });
      toast('Back to ' + P.presetLabel(idx) + (dev.names[idx] ? ' ' + dev.names[idx] : '') + '. The tried tone was not saved.');
    } catch (e) { toast(e.message, true); }
    renderChat(true); renderConn();
  }

  // ------------------------------------------------------------------ slots (save / select)
  function slotGrid(from, to, onPick, markCurrent) {
    var grid = h('div', { class: 'slots' });
    for (var i = from; i < to; i++) (function (i) {
      var name = dev.names[i];
      add(grid, h('button', { class: 'slot' + (markCurrent && dev.current === i ? ' cur' : '') + (name ? '' : ' empty'), type: 'button', onclick: function () { onPick(i); } },
        h('b', null, P.presetLabel(i)), h('span', null, name || 'empty')));
    })(i);
    return grid;
  }
  async function ensureNames() {
    if (Object.keys(dev.names).length < 50) { try { await dev.readNames(); } catch (e) { /* shown as empty */ } }
  }
  async function saveSheet(defaultName) {
    if (!(await connect(false))) return;
    await ensureNames();
    var name = h('input', { type: 'text', maxlength: 10, value: Tone.asciiName(defaultName || (dev.state && dev.state.name) || 'My Tone') });
    openSheet([
      h('h3', null, 'Save to a preset slot'),
      h('p', null, 'This stores what is on the pedal right now. The slot you pick is overwritten.'),
      h('div', { class: 'field' }, h('label', null, 'Preset name (up to 10 letters)'), name),
      h('div', { class: 'bank' }, 'User presets'),
      slotGrid(0, 50, async function (i) {
        var nm = Tone.asciiName(name.value) || 'My Tone';
        closeSheet();
        try {
          var r = await dev.save(i, nm);
          if (r.verified) { toast('Saved as ' + r.preset + ' ' + nm); trialFrom = null; renderChat(true); }
          else toast('The pedal did not confirm the save (' + r.ack + ').', true);
        } catch (e) { toast('Save failed: ' + e.message, true); }
        if (tab === 'device') renderDevice();
      }, true)
    ]);
  }
  async function presetSheet() {
    if (!(await connect(false))) return;
    await ensureNames();
    var pick = async function (i) {
      closeSheet();
      try { await dev.select(i); loadedKey = null; trialFrom = null; } catch (e) { toast(e.message, true); }
      renderDevice(); renderConn();
    };
    openSheet([h('h3', null, 'Presets'), h('p', null, 'Tap a preset to switch the pedal to it.'),
      h('div', { class: 'bank' }, 'User'), slotGrid(0, 50, pick, true),
      h('div', { class: 'bank' }, 'Factory'), slotGrid(50, 100, pick, true)]);
  }

  // ------------------------------------------------------------------ pedal tab
  var dragging = false;
  ['pointerup', 'pointercancel'].forEach(function (ev) {
    document.addEventListener(ev, function () { setTimeout(function () { dragging = false; }, 80); });
  });
  function act(promise) { promise.then(function () { if (tab === 'device') renderDevice(); }, function (e) { toast(e.message, true); if (tab === 'device') renderDevice(); }); }
  function knob(key, p, value) {
    if (p.type === 'switch') {
      return h('div', { class: 'knob' }, h('label', null, p.name), h('div', null),
        h('button', { class: 'switch' + (value === 'on' ? ' on' : ''), type: 'button', onclick: function () { act(dev.setParam(key, p.name, value === 'on' ? 'off' : 'on')); } }));
    }
    if (p.type === 'select') {
      return h('div', { class: 'knob', style: 'grid-template-columns:74px 1fr' }, h('label', null, p.name),
        h('select', { onchange: function (e) { act(dev.setParam(key, p.name, e.target.value)); } },
          p.options.map(function (o) { return h('option', { value: o, selected: o === value }, o); })));
    }
    var out = h('output', null, value + (p.unit ? ' ' + p.unit : ''));
    return h('div', { class: 'knob' }, h('label', null, p.name),
      h('input', { type: 'range', min: p.min, max: p.max, step: p.step, value: value,
        onpointerdown: function () { dragging = true; },
        oninput: function (e) { out.textContent = e.target.value + (p.unit ? ' ' + p.unit : ''); },
        onchange: function (e) { dragging = false; act(dev.setParam(key, p.name, parseFloat(e.target.value))); } }),
      out);
  }
  function renderDevice() {
    var box = $('device');
    box.textContent = '';
    if (!dev.connected) {
      add(box, h('div', { class: 'card' }, h('h2', null, 'Pocket Master'),
        h('p', null, settings.demo
          ? 'Demo mode is on: a simulated pedal stands in for the real one.'
          : 'Switch the Pocket Master on. Connect it with a USB cable, or just turn on Bluetooth on the phone and the pedal: the app looks for USB first, then Bluetooth. Close the Sonicake app first, the pedal talks to one app at a time.'),
        h('button', { class: 'btn primary', type: 'button', disabled: connecting, onclick: function () { connect(false); } }, connecting ? 'Connecting…' : 'Connect')));
      return;
    }
    var st = dev.state;
    if (!st || !st.blocks) {
      add(box, h('div', { class: 'card' }, h('p', null, 'Reading the pedal…'),
        h('button', { class: 'btn', type: 'button', onclick: function () { act(dev.refresh()); } }, 'Read again')));
      return;
    }
    add(box, h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { class: 'preset-big' }, st.preset || '--'), h('div', { class: 'grow' }, h('div', { class: 'preset-name' }, st.name || (settings.demo ? 'Demo pedal' : dev.portName)))),
      h('div', { class: 'chainline' }, (st.chain || []).join(' › ')),
      h('div', { class: 'row wrap', style: 'margin-top:12px' },
        h('button', { class: 'btn small', type: 'button', onclick: presetSheet }, 'Presets'),
        h('button', { class: 'btn small', type: 'button', onclick: function () { saveSheet(); } }, 'Save to slot…'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: function () { act(dev.refresh()); } }, 'Re-read'))));
    var card = h('div', { class: 'card' });
    (st.chain || P.MODULES).forEach(function (label) {
      var key = label.toLowerCase(), b = st.blocks[key] || {}, open = openBlock === key;
      var clone = key === 'amp' && st.amp_mode === 'clone';
      var pool = (MAP.models[key] || []).concat(key === 'amp' ? MAP.models.clone : []);
      var model = pool.filter(function (m) { return m.name === b.model; })[0];
      var hint = Tone.hintFor(key, b.model);
      var blk = h('div', { class: 'blk' + (b.on ? '' : ' off') });
      add(blk, h('div', { class: 'blk-head' },
        h('div', { class: 'blk-key', onclick: function () { openBlock = open ? null : key; renderDevice(); } }, label),
        h('div', { class: 'blk-model', onclick: function () { openBlock = open ? null : key; renderDevice(); } }, b.model || '?', hint ? h('small', null, hint) : null),
        h('button', { class: 'switch' + (b.on ? ' on' : ''), type: 'button', onclick: function () { act(dev.setBlock(key, !b.on)); } })));
      if (open) {
        var body = h('div', { class: 'blk-body' });
        if (key !== 'nr') {
          add(body, h('select', { onchange: function (e) { act(dev.setModel(key, e.target.value, null)); } },
            pool.map(function (m) { return h('option', { value: m.name, selected: m.name === b.model }, m.name + (Tone.hintFor(key, m.name) ? '  -  ' + Tone.hintFor(key, m.name) : '')); })));
        }
        if (model) model.params.forEach(function (p) { add(body, knob(key, p, (b.params || {})[p.name])); });
        add(blk, body);
      }
      add(card, blk);
    });
    add(box, card);
    if (st.preset_volume !== undefined) {
      var out = h('output', null, st.preset_volume);
      add(box, h('div', { class: 'card' }, h('div', { class: 'knob' }, h('label', null, 'Preset vol'),
        h('input', { type: 'range', min: 0, max: 100, step: 1, value: st.preset_volume,
          onpointerdown: function () { dragging = true; }, oninput: function (e) { out.textContent = e.target.value; },
          onchange: function (e) { dragging = false; act(dev.setPresetVolume(parseInt(e.target.value, 10))); } }), out)));
    }
  }

  // ================================================================== 1.5: tweaks, sharing, packs, setlists, voice, song, drums
  var YT = window.PMYouTube;
  var Tw = window.PMTweaks, PS = window.PMPresets, DR = window.PMDrums, MT = window.PMMatch, SG = Plat.song;
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function fmtTime(x) { x = Math.max(0, x || 0); var m = Math.floor(x / 60), r = Math.floor(x % 60); return m + ':' + (r < 10 ? '0' : '') + r; }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function hash(str) { var a = 5381, i; for (i = 0; i < str.length; i++) a = ((a << 5) + a + str.charCodeAt(i)) | 0; return (a >>> 0).toString(16); }
  function aiReady() { return AI.cleanBase(settings.baseUrl) && settings.model; }
  function lastToneMsg() { for (var i = chat.length - 1; i >= 0; i--) if (chat[i].tones && chat[i].tones.length) return i; return -1; }
  function describe(ch) {
    return ch.filter(function (c) { return c.param; }).slice(0, 3).map(function (c) { return (c.block === 'preset' ? 'preset volume' : c.block.toUpperCase() + ' ' + c.param) + ' ' + c.value; }).join(', ');
  }

  // ---------------------------------------------------------------- quick tweaks
  /** Send changes to the pedal: single knobs one by one; a new block/model as a full verified load. */
  async function applyChanges(spec, changes, slots) {
    var big = changes.some(function (c) { return c.model || c.on; });
    if (big) return (await dev.loadTone(slots ? Tone.resolveSlots(spec, slots) : spec)).diffs;
    for (var i = 0; i < changes.length; i++) {
      var c = changes[i];
      if (c.block === 'preset') await dev.setPresetVolume(c.value);
      else await dev.setParam(c.block, c.param, c.value);
    }
    return [];
  }
  async function tweakTone(mi, ti, id) {
    var key = mi + ':' + ti, t = chat[mi].tones[ti], u = ui(key), r;
    if (id === 'reset') { if (!t.orig) return; r = { spec: t.orig, changes: null }; }
    else { r = Tw.apply(MAP, t.spec, id); if (!r.changes.length) { toast(r.note); return; } }
    if (!t.orig) t.orig = clone(t.spec);
    t.spec = clone(r.spec);
    if (id === 'reset') { delete t.orig; t.tweaked = []; } else t.tweaked = (t.tweaked || []).concat([Tw.label(id)]);
    saveChat();
    if (loadedKey === key && dev.connected) {
      try {
        var diffs = r.changes ? await applyChanges(t.spec, r.changes, u.slots) : (await dev.loadTone(u.slots ? Tone.resolveSlots(t.spec, u.slots) : t.spec)).diffs;
        u.state = diffs.length ? 'bad' : 'ok';
        u.text = diffs.length ? 'The pedal reports: ' + diffs.slice(0, 2).join('; ')
          : (id === 'reset' ? 'Back to the AI’s settings, playing on the pedal.' : Tw.label(id) + ' (' + describe(r.changes) + '), playing on the pedal now. Not saved yet.');
      } catch (e) { u.state = 'bad'; u.text = 'Could not change the pedal: ' + e.message; }
    } else toast(id === 'reset' ? 'Settings reset' : Tw.label(id) + ': ' + describe(r.changes));
    if (previewOf(key)) playPreview(t); else renderChat(true);
  }

  // ---------------------------------------------------------------- share / import
  function shareSheet(t) {
    var text = PS.encode(MAP, t), svg = '';
    try { svg = PS.qrSvg(text, window.qrcode); } catch (e) { svg = ''; }
    var qr = h('div', { class: 'qr' }); qr.innerHTML = svg;
    openSheet([h('h3', null, 'Share “' + t.title + '”'),
      h('p', null, 'Another phone with this app can scan the code with its camera, or open the shared text, to get exactly these settings.' + (t.spec.gear ? ' The real IR / capture file is downloaded again on that phone.' : '')),
      svg ? qr : null,
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary', type: 'button', onclick: function () { Plat.share(t.title, t.title + ' (Pocket Master tone)\n' + text).then(function (r) { if (r === 'copied') toast('Copied to the clipboard'); }); } }, 'Share as text'),
        h('button', { class: 'btn', type: 'button', onclick: function () {
          Plat.saveFile((Tone.asciiName(t.name) || 'tone').replace(/\s+/g, '_') + '.pmtone', 'text/plain', text).then(function (ok) { if (ok === true) toast('Saved'); }, function (e) { toast(e.message, true); });
        } }, 'Save as file'),
        h('button', { class: 'btn ghost', type: 'button', onclick: closeSheet }, 'Close'))]);
  }
  function importShared(text) {
    try {
      var d = PS.decode(MAP, text);
      var tone = { title: d.title, name: d.name, summary: d.summary, guitar: '', part: '', match: null, spec: d.spec, warnings: [], usable: true };
      chat.push({ role: 'assistant', text: 'Shared tone received. Preview it, or load it on the pedal.', tones: [tone], memo: JSON.stringify({ action: 'tones', message: 'shared tone', tones: [{ title: d.title, name: d.name, chain: d.spec.chain, blocks: d.spec.blocks }] }) });
      saveChat(); closeSheet(); showTab('chat'); renderChat();
      return true;
    } catch (e) { toast(e.message, true); return false; }
  }
  function importSheet() {
    var box = h('textarea', { class: 'list', placeholder: 'Paste a shared tone (pmtone:…)' });
    openSheet([h('h3', null, 'Import a shared tone'),
      h('p', null, 'Paste the text someone shared, or open a .pmtone file. Scanning a tone QR code with the phone camera opens it here too.'), box,
      h('div', { class: 'row wrap', style: 'margin-top:10px' },
        h('button', { class: 'btn primary', type: 'button', onclick: function () { importShared(box.value); } }, 'Import'),
        h('button', { class: 'btn', type: 'button', onclick: function () { Plat.openFile().then(function (txt) { if (txt) importShared(txt); }); } }, 'Open file…'),
        h('button', { class: 'btn ghost', type: 'button', onclick: closeSheet }, 'Cancel'))]);
  }
  Plat.onSharedTone(function (text) { importShared(text); });
  Plat.onSharedLink(function (text) {
    var link = YT.find(text);
    if (!link) return;
    showTab('chat');
    $('input').value = 'Find the guitar tone: ' + link.url; autoGrow();
    toast('YouTube link received. Add “lead” or “rhythm” if you like, then send.');
    $('input').focus();
  });

  // ---------------------------------------------------------------- save tones to slots (packs, setlists)
  async function saveToneTo(t, slot, name, volume, progress) {
    var spec = t.spec;
    if (spec.gear) {
      var slots = await installGear(spec.gear, progress);
      if (!slots) throw new Error('cancelled');
      spec = Tone.resolveSlots(spec, slots);
    }
    if (volume !== null && volume !== undefined) { spec = clone(spec); spec.preset_volume = volume; }
    var res = await dev.loadTone(spec, function (i, n) { progress('Sending to the pedal ' + i + '/' + n, i / n); });
    var saved = await dev.save(slot, Tone.asciiName(name) || 'AI Tone');
    if (dev.names) dev.names[slot] = Tone.asciiName(name) || 'AI Tone';
    return { ok: !res.diffs.length && saved.verified, diffs: res.diffs };
  }
  /** Same loudness for every tone (estimated with the phone's preview engine). -> volumes */
  async function estimateVolumes(tones) {
    var items = [];
    for (var i = 0; i < tones.length; i++) {
      try {
        var buf = await PV.render(window.OfflineAudioContext || window.webkitOfflineAudioContext, await riffBuffer(0), tones[i].spec, false);
        items.push({ rmsDb: buf.rawRmsDb, volume: tones[i].spec.preset_volume === undefined ? 70 : tones[i].spec.preset_volume });
      } catch (e) { items.push(null); }
    }
    return MT.levelVolumes(items);
  }
  function startSlotSheet(count, title, text, onPick) {
    return ensureNames().then(function () {
      var grid = h('div', { class: 'slots' });
      for (var i = 0; i <= 50 - count; i++) (function (i) {
        add(grid, h('button', { class: 'slot' + (dev.names[i] ? '' : ' empty'), type: 'button', onclick: function () { closeSheet(); onPick(i); } },
          h('b', null, P.presetLabel(i) + (count > 1 ? '–' + P.presetLabel(i + count - 1).replace(/^P/, '') : '')), h('span', null, dev.names[i] || 'empty')));
      })(i);
      openSheet([h('h3', null, title), h('p', null, text), grid, h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn', type: 'button', onclick: closeSheet }, 'Cancel'))]);
    });
  }

  // song pack: every part of one song into consecutive slots
  var packRuns = {};
  function packPanel(m, mi) {
    var run = packRuns[mi], tones = m.tones.filter(function (t) { return t.part; });
    var box = h('div', { class: 'card', style: 'margin:0' }, h('h2', null, 'Song pack'),
      h('p', null, tones.length + ' parts: ' + tones.map(function (t) { return t.part; }).join(' · ') + '. Save them to slots next to each other, in song order, with even volumes.'));
    if (run && run.state === 'running') {
      add(box, h('div', { class: 'tone-state' }, h('span', { class: 'spin' }), run.text), h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.round(run.progress * 100) + '%' })));
    } else {
      if (run && run.log) add(box, h('div', { class: 'log' }, run.log.map(function (l) { return h('div', { class: l.ok ? 'ok' : 'bad' }, l.text); })));
      add(box, h('div', { class: 'row wrap', style: 'margin-top:8px' },
        h('button', { class: 'btn primary small', type: 'button', onclick: function () { packFlow(mi); } }, run ? 'Save again…' : 'Save as song pack…'),
        run && run.slots && SG.pedalAudio() ? h('button', { class: 'btn small', type: 'button', onclick: function () { measureLevels(run.slots, function (txt) { run.text = txt; run.state = 'running'; run.progress = 0; renderChat(true); }).then(function (log) { run.state = 'done'; run.log = log; renderChat(true); }); } }, 'Even out volumes by listening') : null));
    }
    return box;
  }
  async function packFlow(mi) {
    var m = chat[mi], tones = m.tones.filter(function (t) { return t.part; });
    if (!(await connect(false))) return;
    startSlotSheet(tones.length, 'Where should the song pack go?', 'Pick the first slot. ' + tones.length + ' slots in a row are overwritten.', async function (start) {
      var run = packRuns[mi] = { state: 'running', text: 'Matching volumes…', progress: 0, log: [] };
      renderChat(true);
      try {
        var vols = await estimateVolumes(tones);
        for (var i = 0; i < tones.length; i++) {
          var t = tones[i], slot = start + i;
          var r = await saveToneTo(t, slot, t.name, vols[i], function (txt, f) { run.text = t.part + ' → ' + P.presetLabel(slot) + ': ' + txt; run.progress = (i + f) / tones.length; renderChat(true); });
          run.log.push({ ok: r.ok, text: P.presetLabel(slot) + ' ' + t.name + ' (' + t.part + ')' + (r.ok ? ' ✓' : ' - check: ' + r.diffs.slice(0, 1).join('')) });
        }
        run.slots = tones.map(function (t, i) { return start + i; });
        trialFrom = null; loadedKey = null;
        toast('Song pack saved to ' + P.presetLabel(start) + '–' + P.presetLabel(start + tones.length - 1));
      } catch (e) { run.log.push({ ok: false, text: e.message === 'cancelled' ? 'Stopped.' : 'Failed: ' + e.message }); }
      run.state = 'done'; renderChat(true); renderConn();
    });
  }

  /** Listen to each preset over USB while the player strums, then even out the preset volumes. */
  async function measureLevels(slots, status) {
    var log = [];
    if (!SG.pedalAudio()) { toast('Connect the pedal with the USB cable: the app listens to it over USB audio.', true); return log; }
    if (!(await Plat.askMic())) { toast('Allow the microphone permission so the app can hear the pedal.', true); return log; }
    var items = [];
    for (var i = 0; i < slots.length; i++) {
      await dev.select(slots[i]);
      for (var c = 3; c > 0; c--) { status('Next: ' + P.presetLabel(slots[i]) + '. Strum the same chord in ' + c + '…'); await sleep(1000); }
      status('Strum now: ' + P.presetLabel(slots[i]));
      try {
        var r = JSON.parse(await SG.job('pedal', { seconds: 4 }));
        items.push({ rmsDb: r.rmsDb, volume: dev.state.preset_volume });
      } catch (e) { items.push(null); log.push({ ok: false, text: P.presetLabel(slots[i]) + ': ' + e.message }); }
    }
    var vols = MT.levelVolumes(items);
    for (i = 0; i < slots.length; i++) {
      if (!items[i] || vols[i] === items[i].volume) continue;
      status('Saving the new volume of ' + P.presetLabel(slots[i]) + '…');
      await dev.select(slots[i]);
      await dev.setPresetVolume(vols[i]);
      var sv = await dev.save(slots[i], dev.names[slots[i]] || P.presetLabel(slots[i]));
      log.push({ ok: sv.verified, text: P.presetLabel(slots[i]) + ' volume ' + items[i].volume + ' → ' + vols[i] });
    }
    if (!log.length) log.push({ ok: true, text: 'The volumes already match.' });
    return log;
  }

  // ---------------------------------------------------------------- pedal tab extras: backup, setlist, voice
  var setlist = Object.assign({ text: '', level: true }, load('pm.setlist', {})), slRun = null, backupRun = null;
  function renderExtras() {
    var box = $('device-extra');
    box.textContent = '';
    add(box, setlistCard(), voiceCard(), backupCard());
  }
  function backupCard() {
    return h('div', { class: 'card' }, h('h2', null, 'Backup and sharing'),
      h('p', null, 'Back up all 50 user presets to a file on the phone, and put them back later. Backing up only reads the pedal.'),
      backupRun ? h('div', null, h('div', { class: 'tone-state' }, h('span', { class: 'spin' }), backupRun.text), h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.round(backupRun.f * 100) + '%' })),
        h('button', { class: 'btn ghost small', type: 'button', onclick: function () { backupRun.stop = true; } }, 'Stop')) :
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn small primary', type: 'button', onclick: doBackup }, 'Back up presets'),
        h('button', { class: 'btn small', type: 'button', onclick: doRestore }, 'Restore…'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: importSheet }, 'Import a shared tone')));
  }
  async function doBackup() {
    if (!(await connect(false))) return;
    backupRun = { text: 'Reading presets…', f: 0 }; renderExtras();
    try {
      var data = await PS.backup(dev, function (i, n) { backupRun.text = 'Reading ' + P.presetLabel(i - 1) + '…'; backupRun.f = i / n; renderExtras(); }, function () { return backupRun.stop; });
      backupRun = null; renderExtras();
      var d = new Date(), stamp = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
      var ok = await Plat.saveFile('PocketMaster-backup-' + stamp + '.json', 'application/json', JSON.stringify(data));
      if (ok === true) toast('Backup saved (' + data.presets.length + ' presets)');
    } catch (e) { backupRun = null; renderExtras(); toast(e.message, true); }
  }
  async function doRestore() {
    var txt = await Plat.openFile();
    if (!txt) return;
    var data;
    try { data = JSON.parse(txt); if (!data || !Array.isArray(data.presets)) throw new Error(); } catch (e) { toast('That is not a Pocket Master backup file.', true); return; }
    if (!(await connect(false))) return;
    var boxes = data.presets.map(function (p) { return { p: p, el: h('input', { type: 'checkbox', checked: true }) }; });
    openSheet([h('h3', null, 'Restore presets'),
      h('p', null, 'Backup from ' + new Date(data.at).toLocaleString() + '. The ticked presets are written back to the same slots (what is there now is replaced). Each one is checked after writing.'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn small ghost', type: 'button', onclick: function () { boxes.forEach(function (b) { b.el.checked = true; }); } }, 'All'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: function () { boxes.forEach(function (b) { b.el.checked = false; }); } }, 'None')),
      h('div', { style: 'columns:2;margin:8px 0' }, boxes.map(function (b) { return h('label', { class: 'check' }, b.el, b.p.label + ' ' + (b.p.name || '')); })),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', type: 'button', onclick: async function () {
          var slots = boxes.filter(function (b) { return b.el.checked; }).map(function (b) { return b.p.slot; });
          closeSheet();
          if (!slots.length) return;
          backupRun = { text: 'Writing presets…', f: 0 }; renderExtras();
          try {
            var rep = await PS.restore(dev, data, slots, function (i, n) { backupRun.text = 'Writing ' + i + ' of ' + n + '…'; backupRun.f = i / n; renderExtras(); }, function () { return backupRun.stop; });
            var bad = rep.filter(function (r) { return !r.ok; });
            toast(bad.length ? bad.length + ' preset(s) need a look: ' + bad.map(function (r) { return P.presetLabel(r.slot); }).join(', ') : 'Restored ' + rep.length + ' presets', !!bad.length);
            dev.readNames().catch(function () {});
          } catch (e) { toast(e.message, true); }
          backupRun = null; renderExtras(); renderDevice();
        } }, 'Restore'),
        h('button', { class: 'btn', type: 'button', onclick: closeSheet }, 'Cancel'))]);
  }

  function setlistCard() {
    var ta = h('textarea', { class: 'list', placeholder: 'One song per line, e.g.\nSweet Child O\' Mine - Guns N\' Roses\nComfortably Numb solo\nLittle Wing - Hendrix', value: setlist.text,
      oninput: function (e) { setlist.text = e.target.value; store('pm.setlist', setlist); } });
    var card = h('div', { class: 'card' }, h('h2', null, 'Setlist'),
      h('p', null, 'List your songs. The AI builds the best tone for each and saves them to slots in order, at matching volumes, so you just step through presets on stage.'));
    if (slRun && slRun.state === 'running') {
      add(card, h('div', { class: 'tone-state' }, h('span', { class: 'spin' }), slRun.text), h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.round(slRun.f * 100) + '%' })),
        h('button', { class: 'btn ghost small', type: 'button', onclick: function () { slRun.stop = true; slRun.text = 'Stopping after this song…'; renderExtras(); } }, 'Stop'));
    } else {
      add(card, ta, h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: setlist.level, onchange: function (e) { setlist.level = e.target.checked; store('pm.setlist', setlist); } }), 'Even out the volumes'),
        h('div', { class: 'row wrap', style: 'margin-top:8px' },
          h('button', { class: 'btn primary small', type: 'button', onclick: buildSetlist }, 'Build setlist…'),
          slRun && slRun.slots && slRun.slots.length ? h('button', { class: 'btn small', type: 'button', onclick: function () {
            slRun.state = 'running'; slRun.f = 0; renderExtras();
            measureLevels(slRun.slots, function (txt) { slRun.text = txt; renderExtras(); }).then(function (log) { slRun.state = 'done'; slRun.log = slRun.log.concat(log); renderExtras(); });
          } }, 'Even out volumes by listening') : null));
    }
    if (slRun && slRun.log && slRun.log.length) add(card, h('div', { class: 'log' }, slRun.log.map(function (l) { return h('div', { class: l.ok ? 'ok' : 'bad' }, l.text); })));
    return card;
  }
  async function buildSetlist() {
    var songs = setlist.text.split('\n').map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 20);
    if (!songs.length) { toast('Write at least one song, one per line.', true); return; }
    if (!aiReady()) { toast('Set up the AI first: base URL, API key and model.', true); showTab('settings'); return; }
    if (!(await connect(false))) return;
    startSlotSheet(songs.length, 'Where should the setlist start?', songs.length + ' slots in a row are overwritten, one per song.', async function (start) {
      slRun = { state: 'running', text: 'Starting…', f: 0, log: [], slots: [] };
      renderExtras();
      Plat.keepAwake(true);
      var tones = [];
      try {
        var community = await communityList();
        for (var i = 0; i < songs.length && !slRun.stop; i++) {
          slRun.text = (i + 1) + '/' + songs.length + ' Finding the tone for ' + songs[i] + '…'; slRun.f = i / songs.length / 2; renderExtras();
          try {
            var r = await AI.runAgent({ text: 'Setlist song: ' + songs[i] + '. Give exactly 1 tone: the single best tone for most of this song.', history: [], settings: settings, http: Plat.http, map: MAP,
              userSlots: dev.userSlots, t3k: t3k, gearInfo: gearCache, community: community, onStatus: function () {} });
            if (!r.tones.length) throw new Error(r.message || 'no tone');
            var t = r.tones[0]; t.part = songs[i].slice(0, 40); tones.push({ song: songs[i], tone: t });
          } catch (e) { slRun.log.push({ ok: false, text: songs[i] + ': ' + e.message }); tones.push({ song: songs[i], tone: null }); }
        }
        store('pm.gear', gearCache);
        var good = tones.filter(function (x) { return x.tone; });
        var vols = setlist.level ? await estimateVolumes(good.map(function (x) { return x.tone; })) : good.map(function () { return null; });
        var gi = 0;
        for (i = 0; i < tones.length && !slRun.stop; i++) {
          if (!tones[i].tone) continue;
          var tt = tones[i].tone, slot = start + i, vol = vols[gi++];
          slRun.text = 'Saving ' + tt.name + ' to ' + P.presetLabel(slot) + '…'; slRun.f = 0.5 + i / tones.length / 2; renderExtras();
          try {
            var res = await saveToneTo(tt, slot, tt.name, vol, function (txt) { slRun.text = P.presetLabel(slot) + ' ' + tt.name + ': ' + txt; renderExtras(); });
            slRun.slots.push(slot);
            slRun.log.push({ ok: res.ok, text: P.presetLabel(slot) + ' ' + tt.name + ' ← ' + tones[i].song + (res.ok ? ' ✓' : ' (check: ' + res.diffs[0] + ')') });
          } catch (e) { slRun.log.push({ ok: false, text: P.presetLabel(slot) + ' ' + tones[i].song + ': ' + e.message }); }
        }
        if (good.length) {
          chat.push({ role: 'assistant', text: 'Setlist saved from ' + P.presetLabel(start) + '. Preview or tweak any song here.', tones: good.map(function (x) { return x.tone; }) });
          saveChat(); renderChat();
        }
        if (slRun.stop) slRun.log.push({ ok: false, text: 'Stopped.' });
        trialFrom = null; loadedKey = null;
      } catch (e) { slRun.log.push({ ok: false, text: e.message }); }
      Plat.keepAwake(false);
      slRun.state = 'done'; renderExtras(); renderConn();
    });
  }

  // voice: dictation in the chat box, and hands-free pedal control
  var voice = { on: false, heard: '', did: '', stopFn: null }, dictating = null;
  function voiceCard() {
    return h('div', { class: 'card' }, h('h2', null, 'Hands-free voice control'),
      h('p', null, 'Say “next preset”, “preset 12”, “more gain”, “darker”, “more delay”, “louder”, “load the second one”, “start drums”, “tempo 120”, or ask for any tone (“find the Hotel California solo tone”). Say “stop listening” to end.'),
      h('div', { class: 'row' }, h('button', { class: 'btn small' + (voice.on ? ' on' : ' primary'), type: 'button', onclick: function () { voice.on ? stopHandsFree() : startHandsFree(); } }, voice.on ? '■ Stop listening' : '🎤 Start listening')),
      voice.on || voice.heard ? h('div', { class: 'heard' }, voice.heard ? '“' + voice.heard + '”' : 'Listening…', voice.did ? h('div', { class: 'note' }, voice.did) : null) : null);
  }
  async function startHandsFree() {
    if (!(await Plat.askMic())) { toast('Allow the microphone permission to use voice control.', true); return; }
    voice.on = true; voice.heard = ''; voice.did = ''; renderExtras();
    Plat.keepAwake(true);
    listenOnce();
  }
  function stopHandsFree() { voice.on = false; if (voice.stopFn) voice.stopFn(); voice.stopFn = null; Plat.keepAwake(false); if (tab === 'device') renderExtras(); }
  function listenOnce() {
    if (!voice.on) return;
    voice.stopFn = Plat.listen({
      onWords: function (text, fin) { voice.heard = text; if (fin) runVoice(text); if (tab === 'device') renderExtras(); },
      onEnd: function (err) { if (err && !/no match|7|6/.test(err)) { voice.did = err; } if (voice.on) setTimeout(listenOnce, 350); if (tab === 'device') renderExtras(); }
    });
  }
  async function runVoice(text) {
    var c = MT.parseCommand(text), say = function (s) { voice.did = s; if (tab === 'device') renderExtras(); };
    try {
      if (c.cmd === 'stop') { stopHandsFree(); say('Stopped listening.'); return; }
      if (c.cmd === 'drums') { if (c.on) startDrums(); else stopDrums(); say(c.on ? 'Drums on.' : 'Drums off.'); return; }
      if (c.cmd === 'tempo') { drum.bpm = c.bpm; if (drum.playing) startDrums(); say('Tempo ' + c.bpm + '.'); return; }
      if (c.cmd === 'ask') { say('Asking the Tone AI…'); await send(c.text); say('The Tone AI answered: see the Tone AI tab.'); return; }
      if (c.cmd === 'none' || c.cmd === 'unknown') { say('Did not catch a command.'); return; }
      if (!(await connect(true))) { say('The pedal is not connected.'); return; }
      if (c.cmd === 'preset' && c.index >= 0 && c.index < 100) { await dev.select(c.index); loadedKey = null; trialFrom = null; say('Preset ' + P.presetLabel(c.index) + '.'); }
      else if (c.cmd === 'next' || c.cmd === 'prev') { var n = ((dev.current || 0) + (c.cmd === 'next' ? 1 : 99)) % 100; await dev.select(n); loadedKey = null; trialFrom = null; say(P.presetLabel(n) + ' ' + (dev.names[n] || '')); }
      else if (c.cmd === 'load') { var mi = lastToneMsg(); if (mi < 0 || !chat[mi].tones[c.index]) { say('No tone number ' + (c.index + 1) + ' in the chat.'); return; } await loadTone(mi, c.index); say('Loaded ' + chat[mi].tones[c.index].title + '.'); }
      else if (c.cmd === 'undo') { await undoTrial(); say('Back to the saved preset.'); }
      else if (c.cmd === 'save') { saveSheet(loadedKey ? chat[+loadedKey.split(':')[0]].tones[+loadedKey.split(':')[1]].name : undefined); say('Pick a slot to save.'); }
      else if (c.cmd === 'tweak') {
        if (loadedKey) { var k = loadedKey.split(':'); await tweakTone(+k[0], +k[1], c.id); }
        else {
          var r = Tw.apply(MAP, PS.stateToSpec(dev.state), c.id);
          if (!r.changes.length) { say(r.note); return; }
          var diffs = await applyChanges(r.spec, r.changes, null);
          if (diffs.length) { say('The pedal reports: ' + diffs[0]); return; }
        }
        say(Tw.label(c.id) + '. Not saved yet.');
      }
      renderConn();
    } catch (e) { say(e.message); }
  }
  // composer microphone: speak the request instead of typing
  $('mic').addEventListener('click', async function () {
    if (dictating) { dictating(); dictating = null; $('mic').classList.remove('on'); return; }
    if (!(await Plat.askMic())) { toast('Allow the microphone permission to speak your request.', true); return; }
    $('mic').classList.add('on');
    var before = $('input').value;
    dictating = Plat.listen({
      onWords: function (text, fin) { $('input').value = (before ? before + ' ' : '') + text; autoGrow(); if (fin) { dictating = null; $('mic').classList.remove('on'); send($('input').value); } },
      onEnd: function (err) { dictating = null; $('mic').classList.remove('on'); if (err) toast(err, true); }
    });
  });

  // ---------------------------------------------------------------- learn my pedal (experimental)
  var learnBusy = null;
  function learnKey(t, riff) { return 'k' + hash(JSON.stringify(t.spec) + '|' + riff); }
  async function learnRecord(key, t, pv) {
    if (!SG.pedalAudio()) { toast('Connect the pedal with the USB cable: the app records it over USB audio.', true); return; }
    if (settings.learnOut === null || !SG.outputs().some(function (o) { return o.id === settings.learnOut; })) { toast('Choose the audio output cabled into the pedal input in Settings → Learn my pedal.', true); showTab('settings'); return; }
    if (!(await Plat.askMic())) { toast('Allow the microphone permission so the app can hear the pedal.', true); return; }
    try {
      learnBusy = 'Recording…'; renderChat(true);
      var buf = await riffBuffer(pv.riff), d = buf.getChannelData(0), i16 = new Int16Array(d.length);
      for (var i = 0; i < d.length; i++) i16[i] = Math.max(-32768, Math.min(32767, Math.round(d[i] * 32767)));
      var bytes = new Uint8Array(i16.buffer), bin = '';
      for (i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      var r = JSON.parse(await SG.job('learn', { key: learnKey(t, pv.riff), probe: btoa(bin), out: settings.learnOut }, function (st, f) { learnBusy = 'Recording… ' + Math.round(f * 100) + '%'; renderChat(true); }));
      learnBusy = null;
      Object.keys(rendered).forEach(function (k) { if (/\|real$/.test(k)) delete rendered[k]; });
      pv.real = true; pv.dry = false; toast('Recorded from the pedal (' + r.latencyMs + ' ms round trip).');
      playPreview(t);
    } catch (e) { learnBusy = null; toast(e.message, true); renderChat(true); }
  }

  // ---------------------------------------------------------------- pedal match (fine-tune with the pedal over USB)
  async function pedalMatch(mi, ti) {
    var key = mi + ':' + ti, t = chat[mi].tones[ti], u = ui(key), target = chat[mi].analysis;
    if (!target || !target.bandsDb) return;
    if (!SG.pedalAudio()) { toast('Connect the pedal with the USB cable: the app listens to it over USB audio (Bluetooth carries no sound).', true); return; }
    if (!(await Plat.askMic())) { toast('Allow the microphone permission so the app can hear the pedal.', true); return; }
    var count = h('div', { class: 'count' }, '3'), status = h('p', null, 'Get ready to play the same part on your guitar.'), result = h('div');
    var again = h('button', { class: 'btn primary', type: 'button', hidden: true, onclick: function () { run(); } }, 'Again');
    openSheet([h('h3', null, 'Match with my pedal'), h('p', null, 'The app listens to the pedal for 8 seconds while you play, compares it with the guitar in the song, and moves the EQ toward it (small steps, within the knob ranges).'),
      count, status, result, h('div', { class: 'row' }, again, h('button', { class: 'btn', type: 'button', onclick: closeSheet }, 'Done'))]);
    var cancelled = false; sheetOnClose = function () { cancelled = true; SG.cancel('pedal'); };
    async function run() {
      again.hidden = true; result.textContent = '';
      for (var c = 3; c > 0; c--) { if (cancelled) return; count.textContent = c; status.textContent = 'Play when the count reaches 0.'; await sleep(1000); }
      count.textContent = '●'; status.textContent = 'Play now…';
      try {
        var meas = JSON.parse(await SG.job('pedal', { seconds: 8 }, function (st, f) { status.textContent = 'Listening… ' + Math.round(f * 100) + '%'; }));
        if (cancelled) return;
        if (meas.warning) { status.textContent = 'I heard very little playing. Play a bit louder or longer, then try again.'; again.hidden = false; return; }
        var r = MT.eqMatch(MAP, t.spec, target.bandsDb, meas.bandsDb);
        count.textContent = '✓';
        if (r.changes.length) {
          if (!t.orig) t.orig = clone(t.spec);
          t.spec = r.spec; t.tweaked = (t.tweaked || []).concat(['matched EQ']);
          var diffs = await applyChanges(t.spec, r.changes, u.slots);
          saveChat();
          status.textContent = diffs.length ? 'The pedal reports: ' + diffs[0] : 'EQ moved toward the song: ' + r.report.join(', ') + '. It is on the pedal now (not saved).';
        } else status.textContent = 'The EQ already matches the song closely.';
        var gd = meas.gainScore - target.gainScore, tip = '';
        if (gd < -15) tip = 'Your sound is cleaner than the song (' + meas.gainClass + ' vs ' + target.gainClass + ').';
        else if (gd > 15) tip = 'Your sound is more distorted than the song (' + meas.gainClass + ' vs ' + target.gainClass + ').';
        add(result, h('div', { class: 'note' }, 'Average difference before this step: about ' + r.avgErrorDb + ' dB per band. ' + tip),
          tip ? h('div', { class: 'row', style: 'margin:8px 0' }, h('button', { class: 'btn small', type: 'button', onclick: function () { tweakTone(mi, ti, gd < 0 ? 'gain_up' : 'gain_down'); } }, gd < 0 ? 'More gain' : 'Less gain')) : null);
        again.hidden = false;
        renderChat(true);
      } catch (e) { status.textContent = e.message; again.hidden = false; }
    }
    run();
  }

  // ---------------------------------------------------------------- song tab
  var song = { info: null, sel: [0, 20], part: 'lead', other: '', title: '', job: null, analysis: null, playing: null, backing: false };
  var drum = new DR.Machine(), drumBeat = -1, taps = [];
  function songJob(kind, args, label) {
    song.job = { kind: kind, stage: label, f: 0 }; renderSong();
    Plat.keepAwake(true);
    return SG.job(kind, args, function (st, f) { if (song.job) { song.job.stage = st; song.job.f = f; renderSongJob(); } })
      .then(function (r) { song.job = null; Plat.keepAwake(false); renderSong(); return r; }, function (e) { song.job = null; Plat.keepAwake(false); renderSong(); throw e; });
  }
  async function pickSong() {
    try {
      song.job = { kind: 'pick', stage: 'Opening the song…', f: 0 }; renderSong();
      var info = await SG.pick();
      song.job = null;
      if (!info) { renderSong(); return; }
      song.info = info; song.analysis = null; song.backing = false;
      var s = info.seconds, a = Math.min(Math.max(0, s * 0.25), Math.max(0, s - 20));
      song.sel = [a, Math.min(s, a + 20)];
      song.title = String(info.name || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_]+/g, ' ').trim();
    } catch (e) { song.job = null; toast(e.message, true); }
    renderSong();
  }
  function partText() { return song.part === 'other' ? (song.other.trim() || 'guitar') : song.part === 'lead' ? 'lead' : 'rhythm'; }
  async function findSongTone() {
    if (song.job) return;
    var len = song.sel[1] - song.sel[0];
    if (len < 3) { toast('Select at least 3 seconds of the song where the guitar part plays.', true); return; }
    if (!SG.modelReady()) {
      var ok = await new Promise(function (resolve) {
        openSheet([h('h3', null, 'One-time download (136 MB)'),
          h('p', null, 'To hear the guitar on its own, the app uses an AI model that separates instruments (HT-Demucs, MIT licence). It is downloaded once and stays on the phone; your song never leaves the phone. Wi-Fi recommended.'),
          h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: function () { sheetOnClose = null; closeSheet(); resolve(true); } }, 'Download'),
            h('button', { class: 'btn', type: 'button', onclick: function () { closeSheet(); resolve(false); } }, 'Not now'))]);
        sheetOnClose = function () { resolve(false); };
      });
      if (!ok) return;
      try { await songJob('model', {}, 'Downloading the separation model…'); } catch (e) { toast(e.message, true); return; }
    }
    try {
      var data = JSON.parse(await songJob('analyze', { start: song.sel[0], end: song.sel[1] }, 'Separating the guitar…'));
      song.analysis = data; renderSong();
      var range = fmtTime(song.sel[0]) + '–' + fmtTime(song.sel[1]);
      var title = song.title || 'my uploaded song';
      showTab('chat');
      await send('Find the ' + partText() + ' guitar tone in ' + title + ' (' + range + ' of my song file).', { analysis: { part: partText(), song: song.title, range: range, data: data } });
    } catch (e) { if (e.message !== 'cancelled') toast(e.message, true); }
  }
  function playSong(what) {
    if (song.playing === what) { SG.stop(); song.playing = null; renderSong(); return; }
    SG.stop();
    song.playing = what; renderSong();
    SG.play(what, what === 'backing' ? 0 : song.sel[0], song.sel[1], what !== 'backing').then(function (err) {
      if (song.playing === what) { song.playing = null; if (err) toast(err, true); if (tab === 'song') renderSong(); }
    });
  }
  function startDrums() { try { drum.onBeat = function (b) { drumBeat = b; var el = document.querySelectorAll('.beat i'); for (var i = 0; i < el.length; i++) el[i].classList.toggle('on', i === b); }; drum.start(ctxNow(), {}); } catch (e) { toast(e.message, true); } if (tab === 'song') renderSong(); }
  function stopDrums() { drum.stop(); drumBeat = -1; if (tab === 'song') renderSong(); }

  function renderSongJob() {
    var j = $('songjob');
    if (!j || !song.job) return;
    j.querySelector('.txt').textContent = song.job.stage + (song.job.f ? ' ' + Math.round(song.job.f * 100) + '%' : '');
    j.querySelector('.bar i').style.width = Math.round(song.job.f * 100) + '%';
  }
  function drawWave(cv) {
    var info = song.info, dpr = window.devicePixelRatio || 1, w = cv.clientWidth, hgt = cv.clientHeight;
    cv.width = w * dpr; cv.height = hgt * dpr;
    var c = cv.getContext('2d'); c.scale(dpr, dpr);
    var css = getComputedStyle(document.documentElement), amber = css.getPropertyValue('--amber').trim() || '#f6a623', faint = css.getPropertyValue('--faint').trim() || '#6f6962';
    var x0 = song.sel[0] / info.seconds * w, x1 = song.sel[1] / info.seconds * w;
    c.fillStyle = 'rgba(246,166,35,.13)'; c.fillRect(x0, 0, x1 - x0, hgt);
    var n = info.peaks.length;
    for (var i = 0; i < n; i++) {
      var x = i / n * w, v = info.peaks[i] * (hgt / 2 - 4);
      c.fillStyle = x >= x0 && x <= x1 ? amber : faint;
      c.fillRect(x, hgt / 2 - v, Math.max(1, w / n - 0.5), v * 2);
    }
    c.fillStyle = amber; c.fillRect(x0 - 1, 0, 2, hgt); c.fillRect(x1 - 1, 0, 2, hgt);
  }
  function waveBox() {
    var cv = h('canvas'), box = h('div', { class: 'wave' }, cv), drag = null;
    function at(e) { var r = cv.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * song.info.seconds; }
    cv.addEventListener('pointerdown', function (e) {
      cv.setPointerCapture(e.pointerId);
      var t = at(e), d0 = Math.abs(t - song.sel[0]), d1 = Math.abs(t - song.sel[1]), near = song.info.seconds * 0.04;
      drag = d0 < near && d0 <= d1 ? 0 : d1 < near ? 1 : 'new';
      if (drag === 'new') { song.sel = [t, Math.min(song.info.seconds, t + 3)]; drag = 1; }
      drawWave(cv);
    });
    cv.addEventListener('pointermove', function (e) {
      if (drag === null) return;
      var t = at(e);
      song.sel[drag] = t;
      if (song.sel[0] > song.sel[1]) { song.sel.reverse(); drag = 1 - drag; }
      if (song.sel[1] - song.sel[0] > 60) { if (drag === 1) song.sel[0] = song.sel[1] - 60; else song.sel[1] = song.sel[0] + 60; }
      drawWave(cv); var tm = $('songtimes'); if (tm) tm.firstChild.textContent = fmtTime(song.sel[0]) + ' – ' + fmtTime(song.sel[1]) + ' (' + Math.round(song.sel[1] - song.sel[0]) + ' s)';
    });
    function up() { if (drag === null) return; drag = null; if (song.sel[1] - song.sel[0] < 3) song.sel[1] = Math.min(song.info.seconds, song.sel[0] + 3); song.analysis = null; renderSong(); }
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    requestAnimationFrame(function () { drawWave(cv); });
    return box;
  }
  function measBox(a) {
    var cells = [['Gain', a.gainClass], ['Brightness', Math.round(a.centroidHz) + ' Hz'], ['Delay', a.delayMs > 0 ? a.delayMs + ' ms' : 'none heard'],
      ['Reverb', a.reverbSec > 0 ? a.reverbSec + ' s' : 'not measurable'], ['Tempo', a.tempoBpm ? Math.round(a.tempoBpm) + ' BPM' : '?'], ['Stereo', a.stereoWidth > 0.4 ? 'wide' : a.stereoWidth > 0.15 ? 'some width' : 'narrow']];
    if (a.modKind) cells.push(['Modulation', a.modKind]);
    return h('div', null,
      h('div', { class: 'meas' }, cells.map(function (c) { return h('div', null, c[0], h('b', null, c[1])); })),
      a.bandsDb ? h('div', { class: 'spect', title: 'Guitar spectrum 80 Hz – 10 kHz' }, a.bandsDb.map(function (v) { return h('i', { style: 'height:' + Math.max(4, Math.min(100, 60 + v * 3)) + '%' }); })) : null,
      h('div', { class: 'note' }, 'Measured on the separated guitar. Spectrum from 80 Hz (left) to 10 kHz (right).'));
  }
  function renderSong() {
    if (tab !== 'song') return;
    var box = $('song'); box.textContent = '';
    var busyJob = !!song.job;
    var jobUi = song.job ? h('div', { id: 'songjob', style: 'margin-top:10px' }, h('div', { class: 'tone-state' }, h('span', { class: 'spin' }), h('span', { class: 'txt' }, song.job.stage)),
      h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.round(song.job.f * 100) + '%' })),
      song.job.kind !== 'pick' ? h('button', { class: 'btn ghost small', type: 'button', onclick: function () { SG.cancel(song.job.kind); } }, 'Cancel') : null) : null;
    var card = h('div', { class: 'card' }, h('h2', null, 'Find the tone in a song file'));
    if (!song.info) {
      add(card, h('p', null, 'Choose a song from your phone (MP3, M4A, WAV, FLAC…). Mark the part where the guitar plays, say if it is the lead or rhythm guitar, and the app separates the guitar, measures its gain, EQ, delay and reverb, and has the Tone AI build that tone for the pedal. Everything runs on the phone.'),
        h('button', { class: 'btn primary', type: 'button', disabled: busyJob, onclick: pickSong }, 'Choose a song file'), jobUi);
      add(box, card);
    } else {
      var titleIn = h('input', { type: 'text', value: song.title, placeholder: 'Song - artist (helps the AI)', oninput: function (e) { song.title = e.target.value; } });
      add(card,
        h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { class: 'preset-name', style: 'font-size:15px' }, song.info.name), h('div', { class: 'note' }, fmtTime(song.info.seconds))),
          h('button', { class: 'btn small ghost', type: 'button', disabled: busyJob, onclick: pickSong }, 'Other song')),
        h('div', { class: 'field' }, h('label', null, 'Song and artist'), titleIn),
        waveBox(),
        h('div', { class: 'times', id: 'songtimes' }, h('span', null, fmtTime(song.sel[0]) + ' – ' + fmtTime(song.sel[1]) + ' (' + Math.round(song.sel[1] - song.sel[0]) + ' s)'), h('span', null, 'drag to select, up to 60 s')),
        h('div', { class: 'row wrap', style: 'margin-top:8px' },
          h('button', { class: 'btn small' + (song.playing === 'song' ? ' on' : ''), type: 'button', onclick: function () { playSong('song'); } }, song.playing === 'song' ? '■ Stop' : '▶ Play selection')),
        h('div', { class: 'field' }, h('label', null, 'Which guitar?'),
          h('div', { class: 'pills', style: 'margin-top:0' }, [['lead', 'Lead'], ['rhythm', 'Rhythm'], ['other', 'Other…']].map(function (p) {
            return h('button', { class: 'pill' + (song.part === p[0] ? ' on' : ''), type: 'button', onclick: function () { song.part = p[0]; renderSong(); } }, p[1]);
          })),
          song.part === 'other' ? h('input', { type: 'text', style: 'margin-top:8px', value: song.other, placeholder: 'e.g. clean intro, acoustic, slide', oninput: function (e) { song.other = e.target.value; } }) : null),
        h('div', { class: 'row wrap', style: 'margin-top:12px' },
          h('button', { class: 'btn primary', type: 'button', disabled: busyJob, onclick: findSongTone }, 'Find this tone')),
        !SG.modelReady() ? h('div', { class: 'note', style: 'margin-top:6px' }, 'The first time, a 136 MB separation model is downloaded (once).') : null,
        SG.demo ? h('div', { class: 'note' }, 'Browser preview: the separation and measurements are simulated here.') : null,
        jobUi);
      if (song.analysis) {
        add(card, h('div', { class: 'bank' }, 'What the app heard'), measBox(song.analysis),
          h('div', { class: 'row wrap', style: 'margin-top:10px' },
            h('button', { class: 'btn small' + (song.playing === 'guitar' ? ' on' : ''), type: 'button', onclick: function () { playSong('guitar'); } }, song.playing === 'guitar' ? '■ Stop' : '▶ Guitar only'),
            h('button', { class: 'btn small' + (song.playing === 'rest' ? ' on' : ''), type: 'button', onclick: function () { playSong('rest'); } }, song.playing === 'rest' ? '■ Stop' : '▶ Without guitar'),
            h('button', { class: 'btn small ghost', type: 'button', disabled: busyJob, onclick: function () {
              var range = fmtTime(song.sel[0]) + '–' + fmtTime(song.sel[1]); showTab('chat');
              send('Find the ' + partText() + ' guitar tone in ' + (song.title || 'my uploaded song') + ' (' + range + ' of my song file).', { analysis: { part: partText(), song: song.title, range: range, data: song.analysis } });
            } }, 'Ask the AI again')),
          h('div', { class: 'note', style: 'margin-top:6px' }, 'After loading a tone, tap “Match with my pedal” on it to fine-tune by playing through the pedal (USB cable).'));
      }
      add(box, card);
    }
    // a YouTube link instead of a file
    var ytIn = h('input', { type: 'url', value: song.yt || '', placeholder: 'https://youtu.be/…', autocapitalize: 'off', spellcheck: 'false', oninput: function (e) { song.yt = e.target.value; } });
    add(box, h('div', { class: 'card' }, h('h2', null, 'Or paste a YouTube link'),
      h('p', null, 'The app finds out which song the video is, and the Tone AI searches that guitar tone. Tip: in the YouTube app tap Share → Tone AI. To measure the actual sound, choose the song file above instead.'),
      song.info ? null : h('div', { class: 'pills', style: 'margin:0 0 10px' }, [['lead', 'Lead'], ['rhythm', 'Rhythm'], ['other', 'Whole song']].map(function (p) {
        return h('button', { class: 'pill' + (song.part === p[0] ? ' on' : ''), type: 'button', onclick: function () { song.part = p[0]; song.other = p[0] === 'other' ? 'main' : song.other; renderSong(); } }, p[1]);
      })),
      h('div', { class: 'row' }, h('div', { class: 'grow' }, ytIn),
        h('button', { class: 'btn primary', type: 'button', onclick: function () {
          var link = YT.find(song.yt);
          if (!link) { toast('That is not a YouTube link.', true); return; }
          showTab('chat');
          send('Find the ' + partText() + ' guitar tone: ' + link.url);
        } }, 'Find tone'))));
    // play along
    var styles = Object.keys(DR.STYLES);
    var bpmOut = h('output', null, drum.bpm);
    var pc = h('div', { class: 'card' }, h('h2', null, 'Play along'));
    if (song.info) {
      add(pc, h('p', null, 'A backing track is the whole song with the guitar taken out, so you play the guitar part yourself. Making it takes a few minutes for a full song.'),
        h('div', { class: 'row wrap' },
          song.backing ? h('button', { class: 'btn small' + (song.playing === 'backing' ? ' on' : ' primary'), type: 'button', onclick: function () { playSong('backing'); } }, song.playing === 'backing' ? '■ Stop backing track' : '▶ Play backing track')
            : h('button', { class: 'btn small', type: 'button', disabled: busyJob, onclick: async function () {
              if (!SG.modelReady()) { toast('Tap “Find this tone” once first: it downloads the separation model.', true); return; }
              try { await songJob('backing', {}, 'Removing the guitar from the song…'); song.backing = true; renderSong(); toast('Backing track ready'); } catch (e) { if (e.message !== 'cancelled') toast(e.message, true); }
            } }, 'Make a backing track')));
    }
    add(pc, h('div', { class: 'bank' }, 'Drums'),
      h('div', { class: 'pills', style: 'margin-top:0' }, styles.map(function (k) { return h('button', { class: 'pill' + (drum.style === k ? ' on' : ''), type: 'button', onclick: function () { drum.style = k; if (drum.playing) startDrums(); else renderSong(); } }, DR.STYLES[k].label); })),
      h('div', { class: 'knob', style: 'margin-top:10px' }, h('label', null, 'Tempo'),
        h('input', { type: 'range', min: 40, max: 240, step: 1, value: drum.bpm, oninput: function (e) { bpmOut.textContent = e.target.value; }, onchange: function (e) { drum.bpm = +e.target.value; if (drum.playing) startDrums(); } }), bpmOut),
      h('div', { class: 'knob' }, h('label', null, 'Volume'),
        h('input', { type: 'range', min: 0, max: 100, step: 1, value: Math.round(drum.volume * 100), oninput: function (e) { drum.setVolume(e.target.value / 100); } }), h('output', null, '')),
      h('div', { class: 'row wrap', style: 'margin-top:6px' },
        h('button', { class: 'btn small' + (drum.playing ? ' on' : ' primary'), type: 'button', onclick: function () { drum.playing ? stopDrums() : startDrums(); } }, drum.playing ? '■ Stop drums' : '▶ Start drums'),
        h('button', { class: 'btn small', type: 'button', onclick: function () { var now = Date.now(); taps = taps.filter(function (t) { return now - t < 3000; }); taps.push(now); var b = DR.tapBpm(taps); if (b) { drum.bpm = b; if (drum.playing) startDrums(); else renderSong(); } } }, 'Tap tempo'),
        song.analysis && song.analysis.tempoBpm ? h('button', { class: 'btn small ghost', type: 'button', onclick: function () { drum.bpm = Math.round(song.analysis.tempoBpm); drum.style = DR.guessStyle(song.title + ' ' + song.analysis.gainClass, drum.bpm); if (drum.playing) startDrums(); else renderSong(); } }, 'Song tempo (' + Math.round(song.analysis.tempoBpm) + ')') : null),
      drum.playing ? h('div', { class: 'beat' }, h('i'), h('i'), h('i'), h('i')) : null,
      h('div', { class: 'note', style: 'margin-top:6px' }, 'Played by the phone. With the pedal on USB the sound comes out of the pedal next to your guitar; otherwise use the phone speaker or headphones.'));
    add(box, pc);
  }
  document.addEventListener('visibilitychange', function () { if (document.hidden && song.playing && song.playing !== 'backing') { SG.stop(); song.playing = null; } });

  function learnCard() {
    var outs = Plat.native ? SG.outputs().filter(function (o) { return o.type !== 11; }) : [];
    return h('div', { class: 'card' }, h('h2', null, 'Learn my pedal', h('span', { class: 'exp' }, 'experimental')),
      h('p', null, 'Makes previews sound exactly like your pedal: the app plays the test riff into the pedal’s guitar input and records what the pedal sends back over USB. Needs the pedal on the USB cable and a second cable from the phone’s headphone output (jack or USB-C adapter, e.g. with a splitter) into the pedal’s guitar input. The riff is sent at a gentle, guitar-like level.'),
      setrow('Use pedal recordings in previews', 'Adds “Record the real pedal” to the preview of a tone that is loaded on the pedal.', 'learn'),
      settings.learn ? h('div', { class: 'field' }, h('label', null, 'Phone output cabled into the pedal input'),
        h('select', { onchange: function (e) { settings.learnOut = e.target.value === '' ? null : +e.target.value; saveSettings(); } },
          h('option', { value: '' }, outs.length ? 'Choose…' : 'No headphone output found'),
          outs.map(function (o) { return h('option', { value: o.id, selected: o.id === settings.learnOut }, o.name); })),
        h('small', null, 'Set the phone volume to about half the first time.')) : null,
      settings.learn ? h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn small ghost', type: 'button', onclick: function () { SG.forgetLearned(); rendered = {}; toast('Pedal recordings deleted'); } }, 'Delete recordings')) : null);
  }


  // ---------------------------------------------------------------- in-app updates
  var UP = window.PMUpdate, upd = { checking: false, result: null, error: null, dl: null, ready: null, msg: null };
  function currentVersion() { return Plat.version(); }
  function badge() { var b = document.querySelector('#tabs button[data-tab=settings]'); if (b) b.classList.toggle('badge', !!(upd.result && upd.result.status === 'newer')); }
  async function checkUpdate(quiet) {
    if (upd.checking || upd.dl) return;
    upd.checking = true; upd.error = null; if (tab === 'settings') renderSettings();
    try {
      upd.result = await UP.check(Plat.http, settings.updateRepo, currentVersion());
      store('pm.updCheck', Date.now());
      if (quiet && upd.result.status === 'newer') toast('Version ' + upd.result.release.version + ' is available. Open Settings to update.');
    } catch (e) { upd.error = e.message; }
    upd.checking = false; badge();
    if (tab === 'settings') renderSettings();
  }
  async function downloadUpdate() {
    var rel = upd.result && upd.result.release;
    if (!rel || upd.dl) return;
    upd.dl = { done: 0, total: rel.size || 0 }; upd.msg = null; upd.ready = null; renderSettings();
    Plat.keepAwake(true);
    try {
      var v = await Plat.updater.download(rel.url, rel.size, function (d, t) {
        upd.dl = { done: d, total: t };
        var bar = document.getElementById('updbar'), txt = document.getElementById('updtxt');
        if (bar) bar.style.width = (t ? Math.round(d / t * 100) : 0) + '%';
        if (txt) txt.textContent = 'Downloading… ' + UP.mb(d) + (t ? ' of ' + UP.mb(t) + ' (' + Math.round(d / t * 100) + '%)' : '');
      });
      upd.dl = null; upd.ready = v || rel.version;
      Plat.keepAwake(false);
      renderSettings();
      installUpdate();
    } catch (e) {
      upd.dl = null; Plat.keepAwake(false);
      upd.msg = { bad: e.message !== 'cancelled', text: e.message === 'cancelled' ? 'Download cancelled.' : e.message };
      renderSettings();
    }
  }
  function installUpdate() {
    var r = Plat.updater.install();
    if (r === 'permission') upd.msg = { bad: false, text: 'Android needs your OK once: turn on “Allow from this source” for Pocket Master Tone AI, then come back. The install continues by itself.' };
    else if (r) upd.msg = { bad: true, text: r };
    else upd.msg = { bad: false, text: 'Confirm the update in the Android window. Your settings, chat and pedal slots stay as they are.' };
    upd.waitPerm = r === 'permission';
    renderSettings();
  }
  Plat.onResume(function () { if (upd.waitPerm && upd.ready) { upd.waitPerm = false; installUpdate(); } });
  Plat.onInstalled(function (ok, m) {
    upd.msg = ok ? { bad: false, text: 'Updated.' } : { bad: m !== 'cancelled', text: m === 'cancelled' ? 'Install cancelled. Tap Install to try again.' : 'Install failed: ' + m };
    if (tab === 'settings') renderSettings();
  });
  function updateCard() {
    var r = upd.result, rel = r && r.release, newer = r && r.status === 'newer';
    var repoIn = h('input', { type: 'text', value: settings.updateRepo, placeholder: UP.DEFAULT_REPO, autocapitalize: 'off', spellcheck: 'false',
      onchange: function (e) { settings.updateRepo = UP.cleanRepo(e.target.value); saveSettings(); upd.result = null; renderSettings(); } });
    var card = h('div', { class: 'card' }, h('h2', null, 'App updates'),
      h('div', { class: 'vline' }, 'Installed: ', h('span', null, currentVersion())));
    if (upd.dl) {
      var d = upd.dl, pct = d.total ? Math.round(d.done / d.total * 100) : 0;
      add(card, h('div', { style: 'margin-top:10px' },
        h('div', { class: 'tone-state', id: 'updtxt' }, 'Downloading… ' + UP.mb(d.done) + (d.total ? ' of ' + UP.mb(d.total) + ' (' + pct + '%)' : '')),
        h('div', { class: 'bar', style: 'height:6px;margin-top:6px' }, h('i', { id: 'updbar', style: 'width:' + pct + '%' })),
        h('button', { class: 'btn ghost small', type: 'button', style: 'margin-top:8px', onclick: function () { Plat.updater.cancel(); } }, 'Cancel')));
    } else if (upd.ready) {
      add(card, h('p', null, 'Version ' + upd.ready + ' is downloaded and checked (same app, same signature, newer version).'),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: installUpdate }, 'Install ' + upd.ready)));
    } else if (newer) {
      add(card, h('p', null, h('b', { style: 'color:var(--amber)' }, 'Version ' + rel.version + ' is available'), rel.size ? ' (' + UP.mb(rel.size) + ')' : ''),
        rel.notes ? h('div', { class: 'notes' }, rel.notes) : null,
        h('div', { class: 'row wrap', style: 'margin-top:10px' },
          h('button', { class: 'btn primary', type: 'button', onclick: downloadUpdate }, 'Download and install'),
          h('button', { class: 'btn ghost small', type: 'button', onclick: function () { Plat.openUrl(rel.page); } }, 'Release page')));
    } else {
      add(card, h('p', null, upd.checking ? 'Checking…' : r ? (r.status === 'current' ? 'You have the latest version.' : 'No update published yet.') : 'Check whether a newer version has been published.'),
        h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', disabled: upd.checking, onclick: function () { checkUpdate(false); } }, upd.checking ? 'Checking…' : 'Check for updates')));
    }
    if (upd.error) add(card, h('div', { class: 'result bad' }, upd.error));
    if (upd.msg) add(card, h('div', { class: 'result ' + (upd.msg.bad ? 'bad' : 'ok') }, upd.msg.text));
    add(card, setrow('Check automatically', 'Looks for a new version when the app opens (at most twice a day).', 'autoUpdate'),
      h('div', { class: 'field' }, h('label', null, 'Update source (GitHub repo)'), repoIn, h('small', null, 'Releases with the APK attached. Every update is checked: it must be this app, signed with the same key, and newer.')));
    return card;
  }
  setTimeout(function () {
    if (settings.autoUpdate && Date.now() - (load('pm.updCheck', 0) || 0) > 12 * 3600 * 1000) checkUpdate(true);
  }, 4000);

  // ------------------------------------------------------------------ settings tab
  function setrow(title, sub, key, after) {
    return h('div', { class: 'setrow' }, h('div', null, title, h('small', null, sub)),
      h('button', { class: 'switch' + (settings[key] ? ' on' : ''), type: 'button', onclick: function () {
        settings[key] = !settings[key]; saveSettings(); if (after) after(); renderSettings();
      } }));
  }
  var t3kBusy = null;   // {code, url} while a sign-in waits for the website
  function t3kCard() {
    var st = t3k.s, keyIn = h('input', { type: 'password', value: st.key || '', placeholder: 'TONE3000 key', autocapitalize: 'off', spellcheck: 'false',
      onchange: function (e) { var v = e.target.value.trim(); if (v !== st.key) { st.key = v; t3k.signOut(); renderSettings(); } } });
    var status = !st.key ? 'Not connected.' : t3k.isSecret() ? 'Using your secret key.' : (st.access ? 'Signed in.' : 'Not signed in yet.');
    return h('div', { class: 'card' }, h('h2', null, 'Real IRs and amp captures'),
      h('p', null, 'Connect a free TONE3000 account so the AI can pick real cabinet IRs and amp captures for a tone and install them into the pedal\'s User IR and User Profile slots. Empty slots are used first; a slot holding your own file is only replaced if you say so.'),
      h('div', { class: 'field' }, h('label', null, 'TONE3000 key'), keyIn,
        h('small', null, 'On tone3000.com open Settings → API and create a key. A publishable key signs in with a code; a secret key (t3k_cs_…) works directly. Stored only on this phone.')),
      t3kBusy ? h('div', { class: 'result' }, 'Enter code ', h('b', { style: 'font-family:var(--mono);color:var(--amber)' }, t3kBusy.code), ' on the TONE3000 page that just opened. Waiting…') : null,
      h('div', { class: 'row', style: 'margin-top:12px' },
        st.key && !t3k.isSecret() && !st.access ? h('button', { class: 'btn primary', type: 'button', disabled: !!t3kBusy, onclick: async function () {
          try {
            await t3k.signIn(function (c) { t3kBusy = c; renderSettings(); Plat.openUrl(c.url); });
            t3kBusy = null; toast('Signed in to TONE3000');
          } catch (e) { t3kBusy = null; toast(e.message, true); }
          renderSettings();
        } }, 'Sign in') : null,
        st.key ? h('button', { class: 'btn', type: 'button', onclick: async function (e) {
          e.target.disabled = true;
          try { var me = await t3k.me(); t3kResult = { ok: true, text: 'Works. Account: ' + (me.display_name || me.username || 'connected') }; }
          catch (err) { t3kResult = { ok: false, text: err.message }; }
          renderSettings();
        } }, 'Test') : null,
        st.access ? h('button', { class: 'btn ghost', type: 'button', onclick: function () { t3k.signOut(); t3kResult = null; renderSettings(); } }, 'Sign out') : null),
      h('div', { class: 'result' }, status),
      t3kResult ? h('div', { class: 'result ' + (t3kResult.ok ? 'ok' : 'bad') }, t3kResult.text) : null);
  }
  var t3kResult = null;

  function renderSettings() {
    var box = $('settings');
    box.textContent = '';
    add(box, updateCard());
    var base = h('input', { type: 'url', value: settings.baseUrl, placeholder: 'https://your-server.example/v1', autocapitalize: 'off', spellcheck: 'false',
      onchange: function (e) { settings.baseUrl = e.target.value.trim(); settings.preset = 'custom'; modelList = null; saveSettings(); renderSettings(); } });
    var keyIn = h('input', { type: 'password', value: settings.apiKey, placeholder: 'API key', autocapitalize: 'off', spellcheck: 'false',
      onchange: function (e) { settings.apiKey = e.target.value.trim(); saveSettings(); } });
    var model = h('input', { type: 'text', value: settings.model, placeholder: 'model name', autocapitalize: 'off', spellcheck: 'false',
      onchange: function (e) { settings.model = e.target.value.trim(); saveSettings(); } });
    var commit = function () { settings.baseUrl = base.value.trim(); settings.apiKey = keyIn.value.trim(); settings.model = model.value.trim(); saveSettings(); };
    add(box, h('div', { class: 'card' },
      h('h2', null, 'AI connection'),
      h('p', null, 'Use any AI service. Pick one below or choose Custom and enter your own base URL.'),
      h('div', { class: 'pills' }, AI.PRESETS.map(function (p) {
        return h('button', { class: 'pill' + (settings.preset === p.id ? ' on' : ''), type: 'button', onclick: function () {
          commit(); settings.preset = p.id; settings.format = p.format;
          if (p.id !== 'custom') settings.baseUrl = p.baseUrl;
          modelList = null; testResult = null; saveSettings(); renderSettings();
        } }, p.label);
      })),
      h('div', { class: 'field' }, h('label', null, 'Base URL'), base,
        h('small', null, 'The address of the API, usually ending in /v1. Local servers on your Wi-Fi work too (http://192.168.x.x:11434/v1).')),
      h('div', { class: 'field' }, h('label', null, 'API format'),
        h('select', { onchange: function (e) { commit(); settings.format = e.target.value; saveSettings(); } },
          h('option', { value: 'openai', selected: settings.format !== 'anthropic' }, 'OpenAI-compatible (most services)'),
          h('option', { value: 'anthropic', selected: settings.format === 'anthropic' }, 'Anthropic Messages'))),
      h('div', { class: 'field' }, h('label', null, 'API key'), keyIn, h('small', null, 'Stored only on this phone. Leave empty for servers that need no key.')),
      h('div', { class: 'field' }, h('label', null, 'Model'),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, model),
          h('button', { class: 'btn small', type: 'button', onclick: async function (e) {
            commit(); e.target.disabled = true; e.target.textContent = '…';
            try { modelList = await AI.listModels(settings, Plat.http); if (!modelList.length) toast('The server listed no models.', true); }
            catch (err) { modelList = null; toast(err.message, true); }
            renderSettings();
          } }, 'Get list')),
        modelList && modelList.length ? h('select', { style: 'margin-top:8px', onchange: function (e) { if (e.target.value) { settings.model = e.target.value; saveSettings(); renderSettings(); } } },
          h('option', { value: '' }, 'Choose from ' + modelList.length + ' models…'),
          modelList.map(function (m) { return h('option', { value: m, selected: m === settings.model }, m); })) : null,
        h('small', null, 'Stronger models give more accurate tones.')),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary', type: 'button', onclick: async function (e) {
          commit(); e.target.disabled = true; e.target.textContent = 'Testing…';
          try {
            var t = await AI.callLLM(settings, 'You are a connection test. Reply with the single word: ready', [{ role: 'user', content: 'ping' }], Plat.http);
            testResult = { ok: true, text: 'Works. The AI answered: “' + t.replace(/<think>[\s\S]*?<\/think>/gi, '').trim().slice(0, 60) + '”' };
          } catch (err) { testResult = { ok: false, text: err.message }; }
          renderSettings();
        } }, 'Test connection')),
      testResult ? h('div', { class: 'result ' + (testResult.ok ? 'ok' : 'bad') }, testResult.text) : null));

    add(box, t3kCard());
    add(box, h('div', { class: 'card' }, h('h2', null, 'Tone AI'),
      setrow('Search the web', 'The AI looks up the rig and settings by itself before building tones.', 'webSearch'),
      setrow('Load the best match straight away', 'Skip choosing: the top tone goes onto the pedal as soon as it is found.', 'autoLoad')));
    add(box, learnCard());
    add(box, h('div', { class: 'card' }, h('h2', null, 'Pedal'),
      Plat.native ? setrow('Demo mode', 'Use a simulated pedal instead of the real one, to try the app without hardware.', 'demo', function () { loadedKey = null; makeDevice(); if (settings.demo) connect(true); })
                  : h('p', null, 'Preview in a browser: a simulated pedal is used. The Android app talks to the real Pocket Master over USB.')));
    add(box, h('div', { class: 'about' },
      'Pocket Master Tone AI ' + Plat.version() + '. Unofficial: not affiliated with Sonicake. Pedal protocol from pocket-master-mcp (D. Voronkov, MIT) and PocketEdit (suckyble). ',
      'AI tones are close approximations built from the pedal’s own models; your guitar, pickups and playing shape the rest.'));
  }

  // ------------------------------------------------------------------ composer
  function autoGrow() { var i = $('input'); i.style.height = 'auto'; i.style.height = Math.min(120, i.scrollHeight) + 'px'; }
  $('input').addEventListener('input', autoGrow);
  $('input').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send($('input').value); } });
  $('composer').addEventListener('submit', function (e) { e.preventDefault(); send($('input').value); });

  document.addEventListener('visibilitychange', function () { if (document.hidden && preview && preview.src) stopPreview(false); });

  // ------------------------------------------------------------------ start
  makeDevice();
  renderChat();
  connect(true);
  window.__pm = { dev: function () { return dev; }, send: send, showTab: showTab, settings: settings, chat: function () { return chat; },
    tweakTone: tweakTone, checkUpdate: checkUpdate, upd: upd, importShared: importShared, runVoice: runVoice, song: song, drum: drum, YT: YT, renderSong: renderSong };
})();
