package app.pocketmaster.tone;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.media.midi.MidiDevice;
import android.media.midi.MidiDeviceInfo;
import android.media.midi.MidiInputPort;
import android.media.midi.MidiManager;
import android.media.midi.MidiOutputPort;
import android.media.midi.MidiReceiver;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Thin native shell. The screens and all pedal/AI logic live in assets/www (JavaScript);
 * this class gives them the two things a web page cannot do on its own:
 *  - USB MIDI to the Pocket Master (android.media.midi), raw bytes in both directions
 *  - HTTP requests to any AI server or web page, free of browser cross-origin limits
 */
public class MainActivity extends Activity {
    private static final int MAX_BODY = 3 * 1024 * 1024;

    private WebView web;
    private MidiManager midi;
    private MidiDevice device;
    private MidiInputPort toPedal;      // the device's input port: we write to it
    private MidiOutputPort fromPedal;   // the device's output port: we listen to it
    private int openGeneration = 0;
    private final Object midiLock = new Object();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private BlePedal ble;
    private final java.util.Map<String, AtomicBoolean> conversions = new java.util.HashMap<>();
    private float[] referenceDi;
    private SongEngine song;
    private final java.util.Map<String, AtomicBoolean> songJobs = new java.util.HashMap<>();
    private static final int REQ_SONG = 11, REQ_SAVE = 12, REQ_OPEN = 13, REQ_MIC = 14;
    private String pendingSave = "";
    private android.speech.SpeechRecognizer speech;
    private Updater updater;
    private final AtomicBoolean updCancel = new AtomicBoolean(false);

    /** The reference guitar DI used to probe captures (raw little-endian float32, 44.1 kHz). */
    private synchronized float[] referenceDi() throws IOException {
        if (referenceDi != null) return referenceDi;
        try (InputStream in = getAssets().open("nam/reference_di_44100.f32")) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[65536];
            int n;
            while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
            java.nio.FloatBuffer fb = java.nio.ByteBuffer.wrap(buf.toByteArray()).order(java.nio.ByteOrder.LITTLE_ENDIAN).asFloatBuffer();
            float[] di = new float[fb.remaining()];
            fb.get(di);
            referenceDi = di;
            return di;
        }
    }

    private final MidiReceiver receiver = new MidiReceiver() {
        @Override
        public void onSend(byte[] msg, int offset, int count, long timestamp) {
            js("window.__native&&__native.midiData('" + toHex(msg, offset, count) + "')");
        }
    };

    private final MidiManager.DeviceCallback deviceCallback = new MidiManager.DeviceCallback() {
        @Override
        public void onDeviceAdded(MidiDeviceInfo info) {
            js("window.__native&&__native.midiChanged()");
        }

        @Override
        public void onDeviceRemoved(MidiDeviceInfo info) {
            boolean ours;
            synchronized (midiLock) {
                ours = device != null && device.getInfo().getId() == info.getId();
            }
            if (ours) {
                closeMidi();
                js("window.__native&&__native.midiClosed()");
            }
            js("window.__native&&__native.midiChanged()");
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        midi = (MidiManager) getSystemService(Context.MIDI_SERVICE);
        ble = new BlePedal(this, main, new BlePedal.Events() {
            @Override
            public void scanDone(String devicesJson, String error) {
                js("window.__native&&__native.bleScanDone(" + JSONObject.quote(devicesJson) + "," + JSONObject.quote(error) + ")");
            }

            @Override
            public void opened(boolean ok, String error) {
                js("window.__native&&__native.midiOpened(" + ok + "," + JSONObject.quote(error) + ")");
            }

            @Override
            public void closed() {
                js("window.__native&&__native.midiClosed()");
            }

            @Override
            public void packet(byte[] data) {
                js("window.__native&&__native.bleData('" + toHex(data, 0, data.length) + "')");
            }
        });

        web = new WebView(this);
        web.setBackgroundColor(0xFF0F0E11);
        web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setTextZoom(100);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // The app page never navigates away; links open in the phone's browser.
                Uri u = request.getUrl();
                if ("file".equals(u.getScheme())) return false;
                openExternal(u.toString());
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "Android");
        setContentView(web);
        web.loadUrl("file:///android_asset/www/index.html");

        if (midi != null) midi.registerDeviceCallback(deviceCallback, main);
        song = new SongEngine(this);
        updater = new Updater(this);
        handleShared(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (Updater.ACTION_STATUS.equals(intent.getAction())) { installStatus(intent); return; }
        handleShared(intent);
    }

    private void installStatus(Intent intent) {
        int st = intent.getIntExtra(android.content.pm.PackageInstaller.EXTRA_STATUS, -999);
        if (st == android.content.pm.PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) { try { startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); } catch (Exception e) { js("window.__native&&__native.updInstalled(false,'could not open the installer')"); } }
        } else if (st == android.content.pm.PackageInstaller.STATUS_SUCCESS) {
            js("window.__native&&__native.updInstalled(true,'')");
        } else {
            String m = intent.getStringExtra(android.content.pm.PackageInstaller.EXTRA_STATUS_MESSAGE);
            js("window.__native&&__native.updInstalled(false," + JSONObject.quote(st == android.content.pm.PackageInstaller.STATUS_FAILURE_ABORTED ? "cancelled" : (m == null ? "install failed (" + st + ")" : m)) + ")");
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        js("window.__native&&__native.appResumed&&__native.appResumed()");
    }

    /** pmtone:... links and shared text open as "import this tone". */
    private void handleShared(Intent i) {
        if (i == null) return;
        String text = null;
        if (Intent.ACTION_VIEW.equals(i.getAction()) && i.getData() != null) text = i.getData().toString();
        else if (Intent.ACTION_SEND.equals(i.getAction())) text = i.getStringExtra(Intent.EXTRA_TEXT);
        if (text == null) return;
        final String t = text;
        if (!text.contains("pmtone:")) {
            if (text.matches("(?s).*(youtube\\.com/|youtu\\.be/).*"))
                main.postDelayed(() -> js("window.__native&&__native.sharedLink&&__native.sharedLink(" + JSONObject.quote(t) + ")"), 1500);
            return;
        }
        main.postDelayed(() -> js("window.__native&&__native.sharedTone&&__native.sharedTone(" + JSONObject.quote(t) + ")"), 1500);
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        final Uri uri = res == RESULT_OK && data != null ? data.getData() : null;
        if (req == REQ_SONG) {
            if (uri == null) { js("window.__native&&__native.songFail('pick','')"); return; }
            runSongJob("pick", cancel -> song.open(uri, progress("pick"), cancel).toString());
        } else if (req == REQ_SAVE) {
            final String text = pendingSave; pendingSave = "";
            if (uri == null) { js("window.__native&&__native.fileSaved(false,'')"); return; }
            pool.execute(() -> {
                try (OutputStream os = getContentResolver().openOutputStream(uri, "wt")) {
                    os.write(text.getBytes(StandardCharsets.UTF_8));
                    js("window.__native&&__native.fileSaved(true,'')");
                } catch (Exception e) { js("window.__native&&__native.fileSaved(false," + JSONObject.quote(String.valueOf(e.getMessage())) + ")"); }
            });
        } else if (req == REQ_OPEN) {
            if (uri == null) { js("window.__native&&__native.fileOpened(null)"); return; }
            pool.execute(() -> {
                try (InputStream in = getContentResolver().openInputStream(uri)) {
                    ByteArrayOutputStream buf = new ByteArrayOutputStream(); byte[] c = new byte[65536]; int n;
                    while ((n = in.read(c)) > 0) { buf.write(c, 0, n); if (buf.size() > 8 * 1024 * 1024) throw new IOException("file too large"); }
                    js("window.__native&&__native.fileOpened(" + JSONObject.quote(buf.toString("UTF-8")) + ")");
                } catch (Exception e) { js("window.__native&&__native.fileOpened(null)"); }
            });
        }
    }

    interface SongWork { String run(AtomicBoolean cancel) throws Exception; }

    private SongEngine.Progress progress(final String id) {
        final long[] last = {0};
        return (stage, f) -> {
            long now = System.currentTimeMillis();
            if (now - last[0] < 250 && f < 1) return;
            last[0] = now;
            js("window.__native&&__native.songProgress(" + JSONObject.quote(id) + "," + JSONObject.quote(stage) + "," + f + ")");
        };
    }

    private void runSongJob(final String id, final SongWork w) {
        final AtomicBoolean cancel = new AtomicBoolean(false);
        synchronized (songJobs) { AtomicBoolean old = songJobs.put(id, cancel); if (old != null) old.set(true); }
        pool.execute(() -> {
            try {
                String r = w.run(cancel);
                js("window.__native&&__native.songDone(" + JSONObject.quote(id) + "," + JSONObject.quote(r == null ? "" : r) + ")");
            } catch (Throwable e) {
                String msg = e instanceof OutOfMemoryError ? "the phone ran out of memory; choose a shorter part"
                        : e instanceof InterruptedException ? "cancelled" : String.valueOf(e.getMessage());
                js("window.__native&&__native.songFail(" + JSONObject.quote(id) + "," + JSONObject.quote(msg) + ")");
            } finally {
                synchronized (songJobs) { if (songJobs.get(id) == cancel) songJobs.remove(id); }
            }
        });
    }

    private boolean hasMic() {
        return checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED;
    }

    private void startSpeech() {
        if (!android.speech.SpeechRecognizer.isRecognitionAvailable(this)) {
            js("window.__native&&__native.speechEnd('this phone has no speech recognition')"); return;
        }
        if (speech == null) {
            speech = android.speech.SpeechRecognizer.createSpeechRecognizer(this);
            speech.setRecognitionListener(new android.speech.RecognitionListener() {
                public void onReadyForSpeech(Bundle b) { js("window.__native&&__native.speechReady()"); }
                public void onBeginningOfSpeech() { }
                public void onRmsChanged(float v) { }
                public void onBufferReceived(byte[] b) { }
                public void onEndOfSpeech() { }
                public void onError(int e) {
                    String m = e == android.speech.SpeechRecognizer.ERROR_NO_MATCH || e == android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT ? "" : "speech error " + e;
                    js("window.__native&&__native.speechEnd(" + JSONObject.quote(m) + ")");
                }
                public void onResults(Bundle b) { words(b, true); js("window.__native&&__native.speechEnd('')"); }
                public void onPartialResults(Bundle b) { words(b, false); }
                public void onEvent(int t, Bundle b) { }
                private void words(Bundle b, boolean fin) {
                    java.util.ArrayList<String> r = b.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION);
                    if (r != null && !r.isEmpty()) js("window.__native&&__native.speech(" + JSONObject.quote(r.get(0)) + "," + fin + ")");
                }
            });
        }
        Intent i = new Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL, android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(android.speech.RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        speech.startListening(i);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == BlePedal.PERMISSION_REQUEST) ble.onPermissionResult(grantResults);
        if (requestCode == REQ_MIC) js("window.__native&&__native.micResult(" + hasMic() + ")");
    }

    @Override
    protected void onDestroy() {
        if (midi != null) midi.unregisterDeviceCallback(deviceCallback);
        closeMidi();
        ble.close();
        song.stop();
        if (speech != null) speech.destroy();
        pool.shutdownNow();
        web.destroy();
        super.onDestroy();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        web.evaluateJavascript("(window.__back&&window.__back())===true", value -> {
            if (!"true".equals(value)) moveTaskToBack(true);
        });
    }

    private void js(final String code) {
        main.post(() -> {
            if (web != null) web.evaluateJavascript(code, null);
        });
    }

    private void openExternal(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (Exception ignored) {
            // no browser installed
        }
    }

    // ------------------------------------------------------------------ MIDI
    @SuppressWarnings("deprecation")
    private List<MidiDeviceInfo> midiDevices() {
        List<MidiDeviceInfo> out = new ArrayList<>();
        if (midi == null) return out;
        if (Build.VERSION.SDK_INT >= 33) {
            out.addAll(midi.getDevicesForTransport(MidiManager.TRANSPORT_MIDI_BYTE_STREAM));
        } else {
            for (MidiDeviceInfo i : midi.getDevices()) out.add(i);
        }
        return out;
    }

    private static String deviceName(MidiDeviceInfo info) {
        Bundle p = info.getProperties();
        String name = p.getString(MidiDeviceInfo.PROPERTY_NAME);
        if (name == null || name.isEmpty()) name = p.getString(MidiDeviceInfo.PROPERTY_PRODUCT);
        String maker = p.getString(MidiDeviceInfo.PROPERTY_MANUFACTURER);
        if (name == null || name.isEmpty()) name = maker != null ? maker : "MIDI device";
        else if (maker != null && !maker.isEmpty() && !name.toLowerCase().contains(maker.toLowerCase())) name = maker + " " + name;
        return name;
    }

    private void closeMidi() {
        synchronized (midiLock) {
            openGeneration++;
            try { if (fromPedal != null) { fromPedal.disconnect(receiver); fromPedal.close(); } } catch (IOException ignored) { }
            try { if (toPedal != null) toPedal.close(); } catch (IOException ignored) { }
            try { if (device != null) device.close(); } catch (IOException ignored) { }
            fromPedal = null;
            toPedal = null;
            device = null;
        }
    }

    private void openMidi(int id) {
        closeMidi();
        final int gen;
        synchronized (midiLock) { gen = ++openGeneration; }
        MidiDeviceInfo target = null;
        for (MidiDeviceInfo i : midiDevices()) if (i.getId() == id) target = i;
        if (target == null) {
            js("window.__native&&__native.midiOpened(false,'the MIDI device is no longer there')");
            return;
        }
        midi.openDevice(target, d -> {
            String error = null;
            synchronized (midiLock) {
                if (d == null) {
                    error = "Android could not open the MIDI device";
                } else if (gen != openGeneration) {
                    try { d.close(); } catch (IOException ignored) { }
                    return;
                } else {
                    MidiInputPort in = d.openInputPort(0);
                    MidiOutputPort out = d.openOutputPort(0);
                    if (in == null || out == null) {
                        try { if (in != null) in.close(); if (out != null) out.close(); d.close(); } catch (IOException ignored) { }
                        error = "the pedal is in use by another app - close that app and try again";
                    } else {
                        out.connect(receiver);
                        device = d;
                        toPedal = in;
                        fromPedal = out;
                    }
                }
            }
            if (error == null) js("window.__native&&__native.midiOpened(true,'')");
            else js("window.__native&&__native.midiOpened(false," + JSONObject.quote(error) + ")");
        }, main);
    }

    // ------------------------------------------------------------------ HTTP
    private void doHttp(String id, String method, String url, String headersJson, String body, int timeoutMs) {
        doHttp(id, method, url, headersJson, body, timeoutMs, MAX_BODY);
    }

    private void doHttp(String id, String method, String url, String headersJson, String body, int timeoutMs, int maxBody) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(20000);
            c.setReadTimeout(Math.max(5000, timeoutMs));
            c.setInstanceFollowRedirects(true);
            JSONObject headers = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
            for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                String k = it.next();
                c.setRequestProperty(k, headers.getString(k));
            }
            if (body != null && !body.isEmpty() && !"GET".equals(method)) {
                byte[] data = body.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(data.length);
                try (OutputStream os = c.getOutputStream()) { os.write(data); }
            }
            int status = c.getResponseCode();
            InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            if (in != null) {
                byte[] chunk = new byte[16384];
                int n;
                while ((n = in.read(chunk)) > 0) {
                    if (buf.size() + n > maxBody) throw new IOException("the file is larger than " + (maxBody / (1024 * 1024)) + " MB");
                    buf.write(chunk, 0, n);
                }
                in.close();
            }
            js("window.__native&&__native.httpDone(" + JSONObject.quote(id) + "," + status + ",'"
                    + Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP) + "')");
        } catch (Exception e) {
            String msg = e.getClass().getSimpleName() + (e.getMessage() != null ? ": " + e.getMessage() : "");
            js("window.__native&&__native.httpFail(" + JSONObject.quote(id) + "," + JSONObject.quote(msg) + ")");
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private static String toHex(byte[] b, int offset, int count) {
        char[] out = new char[count * 2];
        for (int i = 0; i < count; i++) {
            int v = b[offset + i] & 0xFF;
            out[i * 2] = HEX[v >>> 4];
            out[i * 2 + 1] = HEX[v & 0x0F];
        }
        return new String(out);
    }

    private static byte[] fromHex(String h) {
        byte[] out = new byte[h.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) ((Character.digit(h.charAt(i * 2), 16) << 4) | Character.digit(h.charAt(i * 2 + 1), 16));
        }
        return out;
    }

    /** Methods callable from the page as window.Android.* (they run on a WebView worker thread). */
    private final class Bridge {
        @JavascriptInterface
        public String midiList() {
            JSONArray arr = new JSONArray();
            try {
                List<MidiDeviceInfo> usbFirst = new ArrayList<>();
                for (MidiDeviceInfo i : midiDevices()) {
                    if (i.getInputPortCount() < 1 || i.getOutputPortCount() < 1) continue;
                    if (i.getType() == MidiDeviceInfo.TYPE_USB) usbFirst.add(0, i); else usbFirst.add(i);
                }
                for (MidiDeviceInfo i : usbFirst) {
                    JSONObject o = new JSONObject();
                    o.put("id", i.getId());
                    o.put("name", deviceName(i));
                    o.put("usb", i.getType() == MidiDeviceInfo.TYPE_USB);
                    arr.put(o);
                }
            } catch (Exception ignored) {
                // an empty list is reported as "no device found"
            }
            return arr.toString();
        }

        @JavascriptInterface
        public void midiOpen(final int id) {
            main.post(() -> openMidi(id));
        }

        @JavascriptInterface
        public void midiClose() {
            closeMidi();
        }

        @JavascriptInterface
        public boolean midiSend(String hex) {
            synchronized (midiLock) {
                if (toPedal == null) return false;
                try {
                    byte[] data = fromHex(hex);
                    toPedal.send(data, 0, data.length);
                    return true;
                } catch (IOException e) {
                    return false;
                }
            }
        }

        /** Search for the pedal over Bluetooth; the answer arrives as __native.bleScanDone(json, error). */
        @JavascriptInterface
        public void bleScan(final int ms) {
            main.post(() -> ble.scan(ms));
        }

        @JavascriptInterface
        public void bleOpen(final String address) {
            main.post(() -> ble.open(address));
        }

        @JavascriptInterface
        public void bleClose() {
            ble.close();
        }

        @JavascriptInterface
        public int bleMaxPacket() {
            return ble.maxPacket();
        }

        /** Raw packets as hex, separated by commas; written to the pedal in order. */
        @JavascriptInterface
        public boolean bleSend(String packetsHex) {
            List<byte[]> packets = new ArrayList<>();
            for (String h : packetsHex.split(",")) if (!h.isEmpty()) packets.add(fromHex(h));
            return ble.send(packets);
        }

        @JavascriptInterface
        public void http(final String id, final String method, final String url, final String headersJson,
                         final String body, final int timeoutMs) {
            pool.execute(() -> doHttp(id, method, url, headersJson, body, timeoutMs));
        }

        /** Same as http(), for downloads (IR / capture files, up to 32 MB). */
        @JavascriptInterface
        public void httpFile(final String id, final String url, final String headersJson, final int timeoutMs) {
            pool.execute(() -> doHttp(id, "GET", url, headersJson, "", timeoutMs, 32 * 1024 * 1024));
        }

        /** Convert a .nam capture to the pedal's clone model; answers via __native.namProgress / namDone / namFail. */
        @JavascriptInterface
        public void namConvert(final String id, final String namJson) {
            final AtomicBoolean cancel = new AtomicBoolean(false);
            synchronized (conversions) { conversions.put(id, cancel); }
            pool.execute(() -> {
                try {
                    float[] di = referenceDi();
                    final long[] last = {0};
                    NamToClo.Result r = NamToClo.convert(namJson, di, (stage, f) -> {
                        long now = System.currentTimeMillis();
                        if (now - last[0] < 300 && f < 1.0) return;
                        last[0] = now;
                        js("window.__native&&__native.namProgress(" + JSONObject.quote(id) + "," + JSONObject.quote(stage) + "," + f + ")");
                    }, cancel);
                    StringBuilder b = new StringBuilder("{\"a\":[");
                    for (int i = 0; i < r.arrayA.length; i++) b.append(i > 0 ? "," : "").append((double) r.arrayA[i]);
                    b.append("],\"b\":[");
                    for (int i = 0; i < r.arrayB.length; i++) b.append(i > 0 ? "," : "").append((double) r.arrayB[i]);
                    b.append("],\"g\":[");
                    for (int i = 0; i < r.gains.length; i++) b.append(i > 0 ? "," : "").append(r.gains[i]);
                    b.append("],\"q\":[");
                    for (int i = 0; i < NamToClo.UPLOAD_BIQUAD.length; i++) b.append(i > 0 ? "," : "").append(NamToClo.UPLOAD_BIQUAD[i]);
                    b.append("]}");
                    js("window.__native&&__native.namDone(" + JSONObject.quote(id) + "," + JSONObject.quote(b.toString()) + ")");
                } catch (Throwable e) {
                    Throwable c = e.getCause() != null && !(e instanceof IllegalArgumentException) ? e.getCause() : e;
                    String msg = c instanceof OutOfMemoryError ? "the phone ran out of memory for this capture" : String.valueOf(c.getMessage());
                    js("window.__native&&__native.namFail(" + JSONObject.quote(id) + "," + JSONObject.quote(msg) + ")");
                } finally {
                    synchronized (conversions) { conversions.remove(id); }
                }
            });
        }

        @JavascriptInterface
        public void namCancel(String id) {
            synchronized (conversions) { AtomicBoolean c = conversions.get(id); if (c != null) c.set(true); }
        }

        /** Bundled preview riffs only (www/audio/*.wav) -> base64, or "" if not allowed / missing. */
        @JavascriptInterface
        public String readAsset(String path) {
            if (path == null || !path.matches("www/audio/[a-z0-9_]+\\.wav")) return "";
            try (InputStream in = getAssets().open(path)) {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[65536];
                int n;
                while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
                return Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP);
            } catch (IOException e) {
                return "";
            }
        }

        @JavascriptInterface
        public void openUrl(String url) {
            if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) openExternal(url);
        }

        // ---------------------------------------------------------- songs, pedal audio, files, voice
        @JavascriptInterface
        public void songPick() {
            main.post(() -> {
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("audio/*");
                try { startActivityForResult(i, REQ_SONG); } catch (Exception e) { js("window.__native&&__native.songFail('pick','no file picker on this phone')"); }
            });
        }

        @JavascriptInterface
        public boolean modelReady() { return song.modelReady(); }

        /** kind: model | analyze | backing | pedal | learn ; answers via songProgress / songDone / songFail with id = kind. */
        @JavascriptInterface
        public void songJob(final String kind, final String argsJson) {
            final JSONObject a;
            try { a = new JSONObject(argsJson == null || argsJson.isEmpty() ? "{}" : argsJson); } catch (Exception e) { return; }
            switch (kind) {
                case "model": runSongJob(kind, c -> { song.downloadModel(progress(kind), c); return "ok"; }); break;
                case "analyze": runSongJob(kind, c -> song.analyzeRange(a.optDouble("start"), a.optDouble("end"), progress(kind), c)); break;
                case "backing": runSongJob(kind, c -> { song.makeBacking(progress(kind), c); return "ok"; }); break;
                case "pedal": runSongJob(kind, c -> song.recordPedal(Math.max(3, Math.min(30, a.optDouble("seconds", 8))), progress(kind), c)); break;
                case "learn": runSongJob(kind, c -> {
                    byte[] pcm = Base64.decode(a.getString("probe"), Base64.DEFAULT);
                    short[] probe = new short[pcm.length / 2];
                    java.nio.ByteBuffer.wrap(pcm).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(probe);
                    return song.learnOne(a.getString("key").replaceAll("[^a-zA-Z0-9_-]", "_"), probe, a.getInt("out"), progress(kind), c);
                }); break;
                default: break;
            }
        }

        @JavascriptInterface
        public void songCancel(String kind) {
            synchronized (songJobs) { AtomicBoolean c = songJobs.get(kind); if (c != null) c.set(true); }
        }

        /** what: song | guitar | rest | backing */
        @JavascriptInterface
        public void songPlay(final String what, final double start, final double end, final boolean loop) {
            pool.execute(() -> {
                try { song.play(what, start, end, loop); js("window.__native&&__native.songPlayEnd('')"); }
                catch (Exception e) { js("window.__native&&__native.songPlayEnd(" + JSONObject.quote(String.valueOf(e.getMessage())) + ")"); }
            });
        }

        @JavascriptInterface
        public void songStop() { song.stop(); }

        @JavascriptInterface
        public boolean pedalAudio() { return song.pedalInput() != null; }

        @JavascriptInterface
        public String audioOutputs() { try { return song.outputs().toString(); } catch (Exception e) { return "[]"; } }

        @JavascriptInterface
        public String learned(String key) { return song.learned(key.replaceAll("[^a-zA-Z0-9_-]", "_")); }

        @JavascriptInterface
        public void forgetLearned() { song.forgetLearned(); }

        @JavascriptInterface
        public boolean hasMicPermission() { return hasMic(); }

        @JavascriptInterface
        public void askMic() {
            main.post(() -> {
                if (hasMic()) js("window.__native&&__native.micResult(true)");
                else requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            });
        }

        @JavascriptInterface
        public void listen() { main.post(() -> { if (hasMic()) startSpeech(); else js("window.__native&&__native.speechEnd('allow the microphone first')"); }); }

        @JavascriptInterface
        public void listenStop() { main.post(() -> { if (speech != null) speech.stopListening(); }); }

        @JavascriptInterface
        public void saveFile(final String name, final String mime, final String text) {
            main.post(() -> {
                pendingSave = text;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE, name);
                try { startActivityForResult(i, REQ_SAVE); } catch (Exception e) { js("window.__native&&__native.fileSaved(false,'no file picker')"); }
            });
        }

        @JavascriptInterface
        public void openFile() {
            main.post(() -> {
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                try { startActivityForResult(i, REQ_OPEN); } catch (Exception e) { js("window.__native&&__native.fileOpened(null)"); }
            });
        }

        @JavascriptInterface
        public void shareText(final String title, final String text) {
            main.post(() -> {
                Intent i = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text).putExtra(Intent.EXTRA_SUBJECT, title);
                try { startActivity(Intent.createChooser(i, title)); } catch (Exception ignored) { }
            });
        }

        /** Download an update APK; answers via updProgress(done,total) / updDone(versionName) / updFail(msg). */
        @JavascriptInterface
        public void updDownload(final String url, final double size) {
            updCancel.set(false);
            pool.execute(() -> {
                try {
                    final long[] last = {0};
                    String v = updater.download(url, (long) size, (d, t) -> {
                        long now = System.currentTimeMillis();
                        if (now - last[0] < 200 && d < t) return;
                        last[0] = now;
                        js("window.__native&&__native.updProgress(" + d + "," + t + ")");
                    }, updCancel);
                    js("window.__native&&__native.updDone(" + JSONObject.quote(v) + ")");
                } catch (Throwable e) {
                    js("window.__native&&__native.updFail(" + JSONObject.quote(e instanceof InterruptedException ? "cancelled" : String.valueOf(e.getMessage())) + ")");
                }
            });
        }

        @JavascriptInterface
        public void updCancel() { updCancel.set(true); }

        /** -> "" when the installer was started, "permission" if the user must allow installs first, else an error. */
        @JavascriptInterface
        public String updInstall() {
            if (!updater.canInstall()) { main.post(() -> { try { updater.openInstallPermission(); } catch (Exception ignored) { } }); return "permission"; }
            try { updater.install(); return ""; } catch (Exception e) { return String.valueOf(e.getMessage()); }
        }

        @JavascriptInterface
        public void updCleanup() { updater.cleanup(); }

        @JavascriptInterface
        public int versionCode() {
            try { return (int) (Build.VERSION.SDK_INT >= 28 ? getPackageManager().getPackageInfo(getPackageName(), 0).getLongVersionCode() : getPackageManager().getPackageInfo(getPackageName(), 0).versionCode); }
            catch (Exception e) { return 0; }
        }

        @JavascriptInterface
        public void keepAwake(final boolean on) {
            main.post(() -> {
                if (on) getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public String version() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }
    }
}
