/* Bridge to the Android shell: USB MIDI and HTTP run natively (no browser restrictions).
 * In a plain browser (preview) HTTP falls back to fetch and there is no MIDI. */
(function (g) {
  'use strict';
  var A = g.Android || null, P = g.PMProtocol;
  var pending = {}, nextId = 1, transport = null, opening = null, changed = [], scanning = null, bleState = {};

  function b64ToBytes(b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  function b64ToText(b64) { return new TextDecoder('utf-8').decode(b64ToBytes(b64)); }
  var conversions = {};

  /** Download a file -> {status, bytes}. */
  function download(url, headers, timeout) {
    if (A && A.httpFile) {
      return new Promise(function (resolve, reject) {
        var id = String(nextId++);
        pending[id] = { resolve: resolve, reject: reject, binary: true };
        A.httpFile(id, url, JSON.stringify(headers || {}), timeout || 60000);
      });
    }
    return fetch(url, { headers: headers || {} }).then(function (r) {
      return r.arrayBuffer().then(function (b) { return { status: r.status, bytes: new Uint8Array(b) }; });
    });
  }
  /** .nam JSON -> {a, b, g, q} clone-model arrays (Android app only). */
  function convertNam(json, onProgress) {
    if (!A || !A.namConvert) return Promise.reject(new Error('amp captures can only be converted in the Android app'));
    return new Promise(function (resolve, reject) {
      var id = String(nextId++);
      conversions[id] = { resolve: resolve, reject: reject, onProgress: onProgress };
      A.namConvert(id, json);
    });
  }
  g.__native = {
    httpDone: function (id, status, b64) {
      var p = pending[id]; delete pending[id];
      if (!p) return;
      if (p.binary) p.resolve({ status: status, bytes: b64ToBytes(b64) });
      else p.resolve({ status: status, text: b64ToText(b64) });
    },
    namProgress: function (id, stage, f) { var c = conversions[id]; if (c && c.onProgress) c.onProgress(stage, f); },
    namDone: function (id, json) { var c = conversions[id]; delete conversions[id]; if (c) c.resolve(JSON.parse(json)); },
    namFail: function (id, msg) { var c = conversions[id]; delete conversions[id]; if (c) c.reject(new Error(msg)); },
    httpFail: function (id, msg) { var p = pending[id]; delete pending[id]; if (p) p.reject(new Error(msg)); },
    midiData: function (hex) { if (transport && transport.onData) transport.onData(P.hexToBytes(hex)); },
    midiOpened: function (ok, err) { var o = opening; opening = null; if (o) { if (ok) o.resolve(); else o.reject(new Error(err || 'could not open the MIDI device')); } },
    bleData: function (hex) { if (transport && transport.onData) transport.onData(new Uint8Array(P.bleUnwrap(P.hexToBytes(hex), bleState))); },
    bleScanDone: function (json, err) {
      var s = scanning; scanning = null;
      if (!s) return;
      var list = []; try { list = JSON.parse(json); } catch (e) { /* empty */ }
      if (err && !list.length) s.reject(new Error(err)); else s.resolve(list);
    },
    midiClosed: function () { if (transport && transport.onClosed) transport.onClosed(); },
    midiChanged: function () { changed.forEach(function (fn) { try { fn(); } catch (e) { /* ui */ } }); },
    songProgress: function (id, stage, f) { var j = jobs[id]; if (j && j.onProgress) j.onProgress(stage, f); },
    songDone: function (id, r) { var j = jobs[id]; delete jobs[id]; if (j) j.resolve(r); },
    songFail: function (id, msg) { var j = jobs[id]; delete jobs[id]; if (j) { if (!msg && id === 'pick') j.resolve(null); else j.reject(new Error(msg || 'failed')); } },
    songPlayEnd: function (err) { var f = playEnd; playEnd = null; if (f) f(err); },
    fileSaved: function (ok, err) { var f = waits.save; waits.save = null; if (f) f(ok ? true : (err ? new Error(err) : false)); },
    fileOpened: function (text) { var f = waits.open; waits.open = null; if (f) f(text); },
    micResult: function (ok) { var f = waits.mic; waits.mic = null; if (f) f(!!ok); },
    speechReady: function () { if (speechCb && speechCb.onReady) speechCb.onReady(); },
    speech: function (text, fin) { if (speechCb && speechCb.onWords) speechCb.onWords(text, fin); },
    speechEnd: function (err) { var c = speechCb; speechCb = null; if (c && c.onEnd) c.onEnd(err || ''); },
    updProgress: function (d, t) { if (upd && upd.onProgress) upd.onProgress(d, t); },
    updDone: function (v) { var u = upd; upd = null; if (u) u.resolve(v); },
    updFail: function (m) { var u = upd; upd = null; if (u) u.reject(new Error(m)); },
    updInstalled: function (ok, m) { if (updInstalledCb) updInstalledCb(ok, m); },
    appResumed: function () { resumed.forEach(function (fn) { try { fn(); } catch (e) { /* ui */ } }); },
    sharedLink: function (text) { if (linkHandler) linkHandler(text); else linkQueue.push(text); },
    sharedTone: function (text) { if (sharedHandler) sharedHandler(text); else sharedQueue.push(text); }
  };
  var linkHandler = null, linkQueue = [];
  var upd = null, updInstalledCb = null, resumed = [];
  var updater = A && A.updDownload ? {
    download: function (url, size, onProgress) { return new Promise(function (resolve, reject) { upd = { resolve: resolve, reject: reject, onProgress: onProgress }; A.updDownload(url, size || 0); }); },
    cancel: function () { A.updCancel(); },
    install: function () { return A.updInstall(); },
    cleanup: function () { A.updCleanup(); },
    versionCode: function () { return A.versionCode(); }
  } : {
    // browser preview: pretend to download, cannot install
    download: function (url, size, onProgress) {
      return new Promise(function (resolve, reject) {
        var d = 0, total = size || 26000000, iv = setInterval(function () {
          d = Math.min(total, d + total / 12); onProgress(d, total);
          if (d >= total) { clearInterval(iv); upd = null; resolve('preview'); }
        }, 120);
        upd = { reject: function (e) { clearInterval(iv); reject(e); } };
      });
    },
    cancel: function () { if (upd) upd.reject(new Error('cancelled')); upd = null; },
    install: function () { return 'Installing works in the Android app.'; },
    cleanup: function () {}, versionCode: function () { return 0; }
  };
  var jobs = {}, playEnd = null, waits = {}, speechCb = null, sharedHandler = null, sharedQueue = [];

  // ---------------------------------------------------------------- songs (Android) / stand-in (browser)
  function fakeSong() {
    var peaks = []; for (var i = 0; i < 800; i++) peaks.push(Math.round((0.35 + 0.5 * Math.abs(Math.sin(i / 37)) * (i > 60 ? 1 : i / 60)) * 100) / 100);
    var model = false, timers = {};
    function later(kind, ms, val, onProgress) {
      return new Promise(function (resolve, reject) {
        var t0 = Date.now();
        var iv = setInterval(function () {
          var f = Math.min(1, (Date.now() - t0) / ms);
          if (onProgress) onProgress(kind === 'model' ? 'Downloading the guitar separation model' : kind === 'pedal' ? 'Listening to the pedal' : 'Separating the guitar from the song', f);
          if (f >= 1) { clearInterval(iv); delete timers[kind]; resolve(typeof val === 'function' ? val() : val); }
        }, 120);
        timers[kind] = { iv: iv, reject: reject };
      });
    }
    return {
      available: true, demo: true,
      pick: function () { return Promise.resolve({ name: 'Demo song.mp3', seconds: 214, peaks: peaks }); },
      modelReady: function () { return model; },
      job: function (kind, args, onProgress) {
        if (kind === 'model') return later(kind, 1500, function () { model = true; return 'ok'; }, onProgress);
        if (kind === 'analyze') return later(kind, 1800, JSON.stringify({ bandsDb: [-14,-9,-6,-4,-2,-1,0,0,0,0,1,1,0,-1,-2,-4,-6,-9,-12,-16,-21,-27], centroidHz: 1650, gainScore: 64, gainClass: 'high gain', delayMs: 420, delayLevel: 0.22, delayFeedback: 0.3, reverbSec: 1.6, reverbWetness: 0.5, stereoWidth: 0.35, tempoBpm: 96, activeSec: 11.2, guitarShareDb: -6.5, seconds: Math.round((args.end - args.start) * 10) / 10 }), onProgress);
        if (kind === 'backing') return later(kind, 1500, 'ok', onProgress);
        if (kind === 'pedal') return Promise.reject(new Error('Listening to the pedal works in the Android app with the pedal on USB.'));
        if (kind === 'learn') return Promise.reject(new Error('Learn my pedal works in the Android app.'));
        return Promise.reject(new Error('unknown job'));
      },
      cancel: function (kind) { var t = timers[kind]; if (t) { clearInterval(t.iv); delete timers[kind]; t.reject(new Error('cancelled')); } },
      play: function (what, start, end, loop) { return new Promise(function (resolve) { setTimeout(function () { resolve(''); }, 1500); }); },
      stop: function () {},
      pedalAudio: function () { return false; },
      outputs: function () { return []; },
      learned: function () { return ''; },
      forgetLearned: function () {}
    };
  }
  var song = A && A.songJob ? {
    available: true,
    pick: function () { return new Promise(function (resolve, reject) { jobs.pick = { resolve: function (r) { resolve(r ? JSON.parse(r) : null); }, reject: reject }; A.songPick(); }); },
    modelReady: function () { return A.modelReady(); },
    job: function (kind, args, onProgress) {
      return new Promise(function (resolve, reject) {
        jobs[kind] = { resolve: resolve, reject: reject, onProgress: onProgress };
        A.songJob(kind, JSON.stringify(args || {}));
      });
    },
    cancel: function (kind) { A.songCancel(kind); },
    play: function (what, start, end, loop) {
      return new Promise(function (resolve) {
        var prev = playEnd; playEnd = null; if (prev) prev('');
        playEnd = resolve; A.songPlay(what, start || 0, end || 0, !!loop);
      });
    },
    stop: function () { A.songStop(); },
    pedalAudio: function () { return A.pedalAudio(); },
    outputs: function () { try { return JSON.parse(A.audioOutputs()); } catch (e) { return []; } },
    learned: function (key) { return A.learned(key); },
    forgetLearned: function () { A.forgetLearned(); }
  } : fakeSong();

  function saveFile(name, mime, text) {
    if (A && A.saveFile) return new Promise(function (resolve) { waits.save = resolve; A.saveFile(name, mime, text); }).then(function (r) { if (r instanceof Error) throw r; return r; });
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: mime })); a.download = name; a.click();
    return Promise.resolve(true);
  }
  function openFile() {
    if (A && A.openFile) return new Promise(function (resolve) { waits.open = resolve; A.openFile(); });
    return new Promise(function (resolve) {
      var i = document.createElement('input'); i.type = 'file';
      i.onchange = function () { var f = i.files[0]; if (!f) return resolve(null); f.text().then(resolve, function () { resolve(null); }); };
      i.click();
    });
  }
  function share(title, text) {
    if (A && A.shareText) { A.shareText(title, text); return Promise.resolve(true); }
    if (navigator.share) return navigator.share({ title: title, text: text }).then(function () { return true; }, function () { return false; });
    return (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () { return 'copied'; }, function () { return false; });
  }
  function askMic() {
    if (A && A.askMic) return new Promise(function (resolve) { waits.mic = resolve; A.askMic(); });
    return Promise.resolve(!!(g.SpeechRecognition || g.webkitSpeechRecognition));
  }
  /** Speech to text. cb: {onReady, onWords(text, final), onEnd(error)} -> stop() */
  function listen(cb) {
    if (A && A.listen) { speechCb = cb; A.listen(); return function () { A.listenStop(); }; }
    var SR = g.SpeechRecognition || g.webkitSpeechRecognition;
    if (!SR) { setTimeout(function () { cb.onEnd && cb.onEnd('speech recognition is not available here'); }, 0); return function () {}; }
    var r = new SR(); r.interimResults = true; r.lang = navigator.language || 'en-US';
    r.onstart = function () { cb.onReady && cb.onReady(); };
    r.onresult = function (e) { var res = e.results[e.results.length - 1]; cb.onWords && cb.onWords(res[0].transcript, res.isFinal); };
    r.onerror = function (e) { cb.onEnd && cb.onEnd(e.error === 'no-speech' ? '' : e.error); cb = {}; };
    r.onend = function () { cb.onEnd && cb.onEnd(''); cb = {}; };
    r.start();
    return function () { try { r.stop(); } catch (e) { /* stopped */ } };
  }

  function http(req) {
    if (A) {
      return new Promise(function (resolve, reject) {
        var id = String(nextId++);
        pending[id] = { resolve: resolve, reject: reject };
        A.http(id, req.method || 'GET', req.url, JSON.stringify(req.headers || {}), req.body || '', req.timeout || 30000);
      });
    }
    var ctl = new AbortController(), timer = setTimeout(function () { ctl.abort(); }, req.timeout || 30000);
    var headers = {};
    Object.keys(req.headers || {}).forEach(function (k) { if (k !== 'user-agent') headers[k] = req.headers[k]; });
    return fetch(req.url, { method: req.method || 'GET', headers: headers, body: req.body || undefined, signal: ctl.signal })
      .then(function (r) { return r.text().then(function (t) { clearTimeout(timer); return { status: r.status, text: t }; }); },
            function (e) { clearTimeout(timer); throw e; });
  }

  /** The pedal over USB (Android MidiManager) or Bluetooth LE (raw BLE-MIDI characteristic). */
  function nativeTransport() {
    var kind = null;
    transport = {
      onData: null, onClosed: null, gap: 0,
      notFound: 'Pocket Master not found. USB: plug it into the phone and switch it on. Bluetooth: switch on Bluetooth on the phone and on the pedal and keep them close.',
      list: function () { return Promise.resolve(A ? JSON.parse(A.midiList()).map(function (d) { d.link = 'usb'; return d; }) : []); },
      /** Called when no USB device answered: search over Bluetooth. */
      listMore: function () {
        if (!A || !A.bleScan) return Promise.resolve([]);
        return new Promise(function (resolve, reject) {
          scanning = { resolve: resolve, reject: reject };
          A.bleScan(4500);
          setTimeout(function () { if (scanning) { scanning = null; resolve([]); } }, 30000);   // permission dialog may be open
        });
      },
      open: function (id) {
        var ble = String(id).indexOf('ble:') === 0;
        return new Promise(function (resolve, reject) {
          opening = { resolve: function () { kind = ble ? 'ble' : 'usb'; transport.gap = ble ? 30 : 0; bleState = {}; resolve(); }, reject: reject };
          if (ble) A.bleOpen(String(id).slice(4)); else A.midiOpen(Number(id));
          setTimeout(function () { if (opening) { opening = null; reject(new Error(ble ? 'the Bluetooth connection timed out' : 'opening the MIDI device timed out')); } }, ble ? 15000 : 5000);
        });
      },
      close: function () { kind = null; if (A) { A.midiClose(); if (A.bleClose) A.bleClose(); } },
      send: function (bytes) {
        var ok;
        if (kind === 'ble') ok = A.bleSend(P.bleWrap(bytes, A.bleMaxPacket()).map(P.bytesToHex).join(','));
        else ok = A.midiSend(P.bytesToHex(bytes));
        if (!ok) throw new Error('the connection to the pedal was lost');
      }
    };
    return transport;
  }

  /** A bundled audio file (www/audio/<name>) -> ArrayBuffer. */
  function readAudio(name) {
    if (A && A.readAsset) {
      var b64 = A.readAsset('www/audio/' + name);
      if (!b64) return Promise.reject(new Error('missing sound file ' + name));
      return Promise.resolve(b64ToBytes(b64).buffer);
    }
    return fetch('audio/' + name).then(function (r) { if (!r.ok) throw new Error('missing sound file ' + name); return r.arrayBuffer(); });
  }

  g.PMPlatform = {
    native: !!A, http: http, download: download, readAudio: readAudio, convertNam: convertNam, nativeTransport: nativeTransport,
    onMidiChanged: function (fn) { changed.push(fn); },
    updater: updater, onInstalled: function (fn) { updInstalledCb = fn; }, onResume: function (fn) { resumed.push(fn); },
    song: song, saveFile: saveFile, openFile: openFile, share: share, askMic: askMic, listen: listen,
    onSharedLink: function (fn) { linkHandler = fn; linkQueue.splice(0).forEach(fn); },
    onSharedTone: function (fn) { sharedHandler = fn; sharedQueue.splice(0).forEach(fn); },
    keepAwake: function (on) { if (A && A.keepAwake) A.keepAwake(!!on); },
    openUrl: function (url) { if (A) A.openUrl(url); else g.open(url, '_blank'); },
    version: function () { return A ? A.version() : 'preview'; }
  };
})(window);
