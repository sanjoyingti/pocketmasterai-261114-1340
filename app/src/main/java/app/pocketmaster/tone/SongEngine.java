package app.pocketmaster.tone;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.database.Cursor;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.security.MessageDigest;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Audio work for the song features: decode a song file, play parts of it, separate the guitar,
 * measure it, record the pedal over USB, and play a probe into the pedal ("Learn my pedal").
 * All methods are blocking; MainActivity runs them on worker threads.
 */
final class SongEngine {
    static final int RATE = 44100;
    static final int MAX_SECONDS = 8 * 60;
    static final String MODEL_URL = "https://huggingface.co/StemSplitio/htdemucs-6s-onnx/resolve/49df9b6989cf2150840ea65b0bef77a2e471b678/htdemucs_6s_fp16weights.onnx";
    static final String MODEL_SHA256 = "7ce55792e2231c93fbf92de95f5fd5b3a5e6c89f7db690dfd693e8f1dce56869";
    static final long MODEL_SIZE = 136428532L;

    interface Progress { void at(String stage, double fraction); }

    private final Context ctx;
    private short[][] song;            // decoded song, 44.1 kHz stereo
    private String songName = "";
    private float[][] partGuitar, partRest, partMix;   // last separated range
    private int partStart;
    private volatile AudioTrack track;
    private final AtomicBoolean stopPlay = new AtomicBoolean(false);
    private Separator separator;

    SongEngine(Context ctx) { this.ctx = ctx; }

    File modelFile() { return new File(new File(ctx.getFilesDir(), "models"), "htdemucs_6s_fp16weights.onnx"); }
    boolean modelReady() { File f = modelFile(); return f.exists() && f.length() == MODEL_SIZE; }
    File backingFile() { return new File(ctx.getFilesDir(), "backing.wav"); }
    File learnDir() { File d = new File(ctx.getFilesDir(), "learned"); d.mkdirs(); return d; }

    // ================================================================= model download
    void downloadModel(Progress p, AtomicBoolean cancel) throws Exception {
        File f = modelFile(), part = new File(f.getPath() + ".part");
        f.getParentFile().mkdirs();
        HttpURLConnection c = (HttpURLConnection) new URL(MODEL_URL).openConnection();
        c.setConnectTimeout(20000); c.setReadTimeout(60000); c.setInstanceFollowRedirects(true);
        int code = c.getResponseCode();
        if (code != 200) throw new IOException("download failed (" + code + ")");
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        long done = 0, lastTick = 0;
        try (InputStream in = c.getInputStream(); OutputStream out = new BufferedOutputStream(new FileOutputStream(part))) {
            byte[] buf = new byte[1 << 16]; int n;
            while ((n = in.read(buf)) > 0) {
                if (cancel.get()) throw new InterruptedException("cancelled");
                out.write(buf, 0, n); sha.update(buf, 0, n); done += n;
                if (done - lastTick > 1 << 20) { lastTick = done; p.at("Downloading the guitar separation model", (double) done / MODEL_SIZE); }
            }
        } finally { c.disconnect(); }
        StringBuilder hex = new StringBuilder();
        for (byte b : sha.digest()) hex.append(String.format("%02x", b));
        if (done != MODEL_SIZE || !hex.toString().equals(MODEL_SHA256)) { part.delete(); throw new IOException("the downloaded model is damaged; try again"); }
        if (!part.renameTo(f)) throw new IOException("could not save the model");
    }

    // ================================================================= decoding
    String displayName(Uri uri) {
        try (Cursor cu = ctx.getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cu != null && cu.moveToFirst()) return cu.getString(0);
        } catch (Exception ignored) { }
        return "song";
    }

    /** Decode any audio file Android can play -> 44.1 kHz stereo; returns {name, seconds, peaks[]}. */
    JSONObject open(Uri uri, Progress p, AtomicBoolean cancel) throws Exception {
        MediaExtractor ex = new MediaExtractor();
        ex.setDataSource(ctx, uri, null);
        int trackIdx = -1; MediaFormat fmt = null;
        for (int i = 0; i < ex.getTrackCount(); i++) {
            MediaFormat f = ex.getTrackFormat(i);
            String mime = f.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith("audio/")) { trackIdx = i; fmt = f; break; }
        }
        if (trackIdx < 0) throw new IOException("this file has no audio the phone can read");
        ex.selectTrack(trackIdx);
        long durUs = fmt.containsKey(MediaFormat.KEY_DURATION) ? fmt.getLong(MediaFormat.KEY_DURATION) : 0;
        MediaCodec dec = MediaCodec.createDecoderByType(fmt.getString(MediaFormat.KEY_MIME));
        dec.configure(fmt, null, null, 0);
        dec.start();
        int srcRate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE), chans = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
        ShortGrow L = new ShortGrow(), R = new ShortGrow();
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        boolean inDone = false, outDone = false;
        long maxFrames = (long) MAX_SECONDS * srcRate;
        try {
            while (!outDone) {
                if (cancel.get()) throw new InterruptedException("cancelled");
                if (!inDone) {
                    int ii = dec.dequeueInputBuffer(10000);
                    if (ii >= 0) {
                        ByteBuffer ib = dec.getInputBuffer(ii);
                        int sz = ex.readSampleData(ib, 0);
                        if (sz < 0 || L.n > maxFrames) { dec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inDone = true; }
                        else { dec.queueInputBuffer(ii, 0, sz, ex.getSampleTime(), 0); ex.advance(); }
                    }
                }
                int oi = dec.dequeueOutputBuffer(info, 10000);
                if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat of = dec.getOutputFormat();
                    srcRate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE); chans = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                } else if (oi >= 0) {
                    ByteBuffer ob = dec.getOutputBuffer(oi);
                    ob.position(info.offset); ob.limit(info.offset + info.size);
                    java.nio.ShortBuffer sb = ob.order(ByteOrder.nativeOrder()).asShortBuffer();
                    int frames = sb.remaining() / Math.max(1, chans);
                    for (int f = 0; f < frames; f++) {
                        short l = sb.get(f * chans), r = chans > 1 ? sb.get(f * chans + 1) : l;
                        L.add(l); R.add(r);
                    }
                    dec.releaseOutputBuffer(oi, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outDone = true;
                    if (durUs > 0 && L.n % (srcRate * 5) < frames) p.at("Reading the song", Math.min(1.0, L.n / (durUs / 1e6 * srcRate)));
                }
            }
        } finally { dec.stop(); dec.release(); ex.release(); }
        if (L.n < srcRate) throw new IOException("the song is too short");
        song = new short[][]{resample(L.trim(), srcRate), resample(R.trim(), srcRate)};
        songName = displayName(uri);
        partGuitar = partRest = partMix = null;
        JSONObject o = new JSONObject();
        o.put("name", songName);
        o.put("seconds", song[0].length / (double) RATE);
        o.put("peaks", peaks(800));
        return o;
    }

    static final class ShortGrow {
        short[] a = new short[1 << 20]; int n;
        void add(short v) { if (n == a.length) a = java.util.Arrays.copyOf(a, a.length * 2); a[n++] = v; }
        short[] trim() { return java.util.Arrays.copyOf(a, n); }
    }

    /** Cubic (Catmull-Rom) resampling to 44.1 kHz; plenty for analysis and listening back. */
    static short[] resample(short[] x, int from) {
        if (from == RATE) return x;
        int n = (int) ((long) x.length * RATE / from);
        short[] out = new short[n];
        double step = (double) from / RATE;
        for (int i = 0; i < n; i++) {
            double pos = i * step; int k = (int) pos; double t = pos - k;
            double p0 = x[Math.max(0, k - 1)], p1 = x[Math.min(x.length - 1, k)], p2 = x[Math.min(x.length - 1, k + 1)], p3 = x[Math.min(x.length - 1, k + 2)];
            double v = p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
            out[i] = (short) Math.max(-32768, Math.min(32767, Math.round(v)));
        }
        return out;
    }

    JSONArray peaks(int bins) throws Exception {
        JSONArray a = new JSONArray();
        int n = song[0].length, per = Math.max(1, n / bins);
        for (int b = 0; b < bins; b++) {
            int m = 0;
            for (int i = b * per; i < Math.min(n, (b + 1) * per); i++) m = Math.max(m, Math.max(Math.abs(song[0][i]), Math.abs(song[1][i])));
            a.put(Math.round(m / 327.68) / 100.0);
        }
        return a;
    }

    float[][] range(int from, int to) {
        float[][] o = new float[2][to - from];
        for (int c = 0; c < 2; c++) for (int i = from; i < to; i++) o[c][i - from] = song[c][i] / 32768f;
        return o;
    }

    // ================================================================= separation + analysis
    private Separator separator() throws Exception {
        if (separator == null) separator = new Separator(modelFile().getPath(), Math.max(1, Math.min(4, Runtime.getRuntime().availableProcessors() - 1)));
        return separator;
    }

    /** Separate [startSec, endSec] and measure the guitar part. -> analysis JSON. */
    String analyzeRange(double startSec, double endSec, Progress p, AtomicBoolean cancel) throws Exception {
        if (song == null) throw new IOException("choose a song first");
        int from = (int) Math.max(0, startSec * RATE), to = (int) Math.min(song[0].length, endSec * RATE);
        if (to - from < RATE * 3) throw new IOException("choose at least 3 seconds");
        if (to - from > RATE * 60) to = from + RATE * 60;
        p.at("Loading the separation model", 0.02);
        Separator s = separator();
        float[][] mix = range(from, to);
        float[][][] r = s.separate(mix, (d, t) -> p.at("Separating the guitar from the song", 0.05 + 0.85 * d / t), cancel);
        partGuitar = r[0]; partRest = r[1]; partMix = mix; partStart = from;
        p.at("Measuring the guitar tone", 0.93);
        ToneAnalyzer.Result res = ToneAnalyzer.analyze(r[0], mix);
        // how much of the range is guitar at all (a lead over a band can be quiet)
        double g = 0, m = 0;
        for (int i = 0; i < mix[0].length; i++) { g += r[0][0][i] * r[0][0][i]; m += mix[0][i] * mix[0][i]; }
        JSONObject o = new JSONObject(res.toJson());
        o.put("guitarShareDb", Math.round(10 * Math.log10(Math.max(g, 1e-12) / Math.max(m, 1e-12)) * 10) / 10.0);
        o.put("seconds", Math.round((to - from) / (double) RATE * 10) / 10.0);
        return o.toString();
    }

    /** Whole song without the guitar, written to backing.wav (streams, so long songs fit in memory). */
    void makeBacking(Progress p, AtomicBoolean cancel) throws Exception {
        if (song == null) throw new IOException("choose a song first");
        Separator s = separator();
        int n = song[0].length, block = RATE * 30;
        File tmp = new File(backingFile().getPath() + ".part");
        try (RandomAccessFile out = new RandomAccessFile(tmp, "rw")) {
            out.setLength(0); out.write(new byte[44]);
            for (int b = 0; b < n; b += block) {
                // 4 s of context either side, then keep the middle: no seams at block joins
                int from = Math.max(0, b - RATE * 4), to = Math.min(n, b + block + RATE * 4);
                final int bb = b;
                float[][][] r = s.separate(range(from, to), (d, t) -> p.at("Removing the guitar from the song", Math.min(0.99, (bb + (double) d / t * block) / n)), cancel);
                int keepFrom = b - from, keepTo = Math.min(n, b + block) - from;
                ByteBuffer bytes = ByteBuffer.allocate((keepTo - keepFrom) * 4).order(ByteOrder.LITTLE_ENDIAN);
                for (int i = keepFrom; i < keepTo; i++) {
                    bytes.putShort(clip16(r[1][0][i])); bytes.putShort(clip16(r[1][1][i]));
                }
                out.write(bytes.array());
            }
            writeWavHeader(out, (int) (out.length() - 44));
        }
        if (!tmp.renameTo(backingFile())) throw new IOException("could not save the backing track");
    }

    static short clip16(float v) { return (short) Math.max(-32768, Math.min(32767, Math.round(v * 32767))); }

    static void writeWavHeader(RandomAccessFile f, int dataBytes) throws IOException {
        ByteBuffer h = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
        h.put("RIFF".getBytes()).putInt(36 + dataBytes).put("WAVE".getBytes()).put("fmt ".getBytes()).putInt(16)
            .putShort((short) 1).putShort((short) 2).putInt(RATE).putInt(RATE * 4).putShort((short) 4).putShort((short) 16)
            .put("data".getBytes()).putInt(dataBytes);
        f.seek(0); f.write(h.array());
    }

    // ================================================================= playback
    /** what: "song" (range of the original), "guitar", "rest" (last separated range), "backing" (file). */
    void play(String what, double startSec, double endSec, boolean loop) throws Exception {
        stop();
        stopPlay.set(false);
        int minBuf = AudioTrack.getMinBufferSize(RATE, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        AudioTrack t = new AudioTrack.Builder()
            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).build())
            .setBufferSizeInBytes(Math.max(minBuf * 2, RATE)).setTransferMode(AudioTrack.MODE_STREAM).build();
        track = t;
        t.play();
        short[] buf = new short[4096];
        do {
            if ("backing".equals(what)) {
                File f = backingFile();
                if (!f.exists()) throw new IOException("make the backing track first");
                try (FileInputStream in = new FileInputStream(f)) {
                    long skip = 44 + (long) (startSec * RATE) * 4;
                    in.skip(skip);
                    byte[] bb = new byte[8192]; int n;
                    while (!stopPlay.get() && (n = in.read(bb)) > 0) {
                        ByteBuffer.wrap(bb, 0, n).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(buf, 0, n / 2);
                        t.write(buf, 0, n / 2);
                    }
                }
            } else {
                float[][] src = null; int off = 0, len;
                if ("song".equals(what)) {
                    if (song == null) throw new IOException("choose a song first");
                    off = (int) (startSec * RATE); len = (int) Math.min(song[0].length, endSec * RATE) - off;
                } else {
                    src = "guitar".equals(what) ? partGuitar : partRest;
                    if (src == null) throw new IOException("separate a part first");
                    len = src[0].length;
                }
                for (int i = 0; i < len && !stopPlay.get(); ) {
                    int k = 0;
                    for (; k < buf.length / 2 && i < len; k++, i++) {
                        if (src == null) { buf[2 * k] = song[0][off + i]; buf[2 * k + 1] = song[1][off + i]; }
                        else { buf[2 * k] = clip16(src[0][i]); buf[2 * k + 1] = clip16(src[1][i]); }
                    }
                    t.write(buf, 0, 2 * k);
                }
            }
        } while (loop && !stopPlay.get());
        if (!stopPlay.get()) { try { Thread.sleep(300); } catch (InterruptedException ignored) { } }
        t.stop(); t.release();
        if (track == t) track = null;
    }

    void stop() {
        stopPlay.set(true);
        AudioTrack t = track;
        if (t != null) { try { t.pause(); t.flush(); } catch (Exception ignored) { } }
    }

    // ================================================================= the pedal over USB audio
    AudioDeviceInfo pedalInput() {
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_USB_DEVICE || t == AudioDeviceInfo.TYPE_USB_HEADSET) return d;
        }
        return null;
    }

    JSONArray outputs() throws Exception {
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        JSONArray a = new JSONArray();
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE || t == AudioDeviceInfo.TYPE_TELEPHONY || t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) continue;
            JSONObject o = new JSONObject();
            o.put("id", d.getId()); o.put("type", t); o.put("name", String.valueOf(d.getProductName()) + " (" + typeName(t) + ")");
            a.put(o);
        }
        return a;
    }
    static String typeName(int t) {
        switch (t) {
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: case AudioDeviceInfo.TYPE_WIRED_HEADPHONES: return "headphone jack";
            case AudioDeviceInfo.TYPE_USB_DEVICE: return "USB audio";
            case AudioDeviceInfo.TYPE_USB_HEADSET: return "USB headset adapter";
            case AudioDeviceInfo.TYPE_AUX_LINE: return "line out";
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP: return "Bluetooth";
            default: return "type " + t;
        }
    }

    /** Record the pedal's output for `seconds` (the user plays) -> measurements of what was heard. */
    String recordPedal(double seconds, Progress p, AtomicBoolean cancel) throws Exception {
        float[][] rec = record(seconds, null, null, p, cancel);
        ToneAnalyzer.Result r = ToneAnalyzer.analyze(rec, null);
        JSONObject o = new JSONObject(r.toJson());
        double s = 0; for (float v : rec[0]) s += v * v;
        o.put("rmsDb", Math.round(10 * Math.log10(Math.max(s / rec[0].length, 1e-12)) * 10) / 10.0);
        if (r.activeSec < seconds * 0.3) o.put("warning", "very little playing was heard");
        return o.toString();
    }

    /** Record stereo from the pedal; optionally play `probe` to output device `outId` at the same time. */
    float[][] record(double seconds, short[] probe, Integer outId, Progress p, AtomicBoolean cancel) throws Exception {
        AudioDeviceInfo in = pedalInput();
        if (in == null) throw new IOException("the phone does not see the pedal's USB audio. Connect it with the USB cable (Bluetooth carries no recording)");
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord ar = null;
        // UNPROCESSED keeps the pedal's sound untouched; phones without it fall back to a clean source
        for (int src : new int[]{MediaRecorder.AudioSource.UNPROCESSED, MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC}) {
            try {
                AudioRecord a = new AudioRecord.Builder().setAudioSource(src)
                    .setAudioFormat(new AudioFormat.Builder().setSampleRate(RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_IN_STEREO).build())
                    .setBufferSizeInBytes(Math.max(min * 4, RATE * 2)).build();
                if (a.getState() == AudioRecord.STATE_INITIALIZED) { ar = a; break; }
                a.release();
            } catch (SecurityException e) { throw new IOException("allow the microphone permission so the app can hear the pedal");
            } catch (Exception ignored) { /* try the next source */ }
        }
        if (ar == null) throw new IOException("the phone could not open the pedal's USB audio for recording");
        ar.setPreferredDevice(in);
        int n = (int) (seconds * RATE);
        short[] buf = new short[n * 2];
        Thread player = null;
        final AtomicBoolean done = new AtomicBoolean(false);
        if (probe != null) {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            AudioDeviceInfo out = null;
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) if (outId != null && d.getId() == outId) out = d;
            if (out == null) throw new IOException("the chosen audio output is not connected");
            final AudioDeviceInfo route = out;
            player = new Thread(() -> {
                AudioTrack t = new AudioTrack.Builder()
                    .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
                    .setAudioFormat(new AudioFormat.Builder().setSampleRate(RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                    .setBufferSizeInBytes(RATE).setTransferMode(AudioTrack.MODE_STREAM).build();
                t.setPreferredDevice(route);
                t.play();
                for (int i = 0; i < probe.length && !done.get(); i += 2048) t.write(probe, i, Math.min(2048, probe.length - i));
                try { Thread.sleep(200); } catch (InterruptedException ignored) { }
                t.stop(); t.release();
            });
        }
        ar.startRecording();
        if (player != null) player.start();
        int got = 0;
        try {
            while (got < buf.length) {
                if (cancel.get()) throw new InterruptedException("cancelled");
                int r = ar.read(buf, got, Math.min(4096, buf.length - got));
                if (r < 0) throw new IOException("recording failed (" + r + ")");
                got += r;
                if (p != null && got % (RATE / 2) < 4096) p.at("Listening to the pedal", (double) got / buf.length);
            }
        } finally { done.set(true); ar.stop(); ar.release(); if (player != null) player.join(2000); }
        float[][] o = new float[2][n];
        for (int i = 0; i < n; i++) { o[0][i] = buf[2 * i] / 32768f; o[1][i] = buf[2 * i + 1] / 32768f; }
        return o;
    }

    /** Learn my pedal: play the probe riff into the pedal input and keep what comes back (aligned, mono, 16-bit). */
    String learnOne(String key, short[] probe, int outId, Progress p, AtomicBoolean cancel) throws Exception {
        probe = safeProbe(probe);
        double secs = probe.length / (double) RATE + 1.0;
        float[][] rec = record(secs, probe, outId, p, cancel);
        float[] mono = new float[rec[0].length];
        for (int i = 0; i < mono.length; i++) mono[i] = (rec[0][i] + rec[1][i]) * 0.5f;
        // align: the output starts after the round trip; find it by cross-correlating the onset envelope
        int lag = align(probe, mono);
        int len = Math.min(probe.length, mono.length - lag);
        double s = 0; for (int i = 0; i < len; i++) s += mono[lag + i] * mono[lag + i];
        double rms = Math.sqrt(s / Math.max(1, len));
        if (rms < 1e-4) throw new IOException("nothing came back from the pedal. Check the cable from the phone's audio output into the pedal's guitar input");
        File f = new File(learnDir(), key + ".pcm");
        ByteBuffer bb = ByteBuffer.allocate(len * 2).order(ByteOrder.LITTLE_ENDIAN);
        float k = (float) (0.25 / rms);                 // stored levelled; the true level is kept in the index
        for (int i = 0; i < len; i++) bb.putShort(clip16(mono[lag + i] * k));
        try (FileOutputStream out = new FileOutputStream(f)) { out.write(bb.array()); }
        JSONObject o = new JSONObject();
        o.put("key", key); o.put("rmsDb", Math.round(20 * Math.log10(rms) * 10) / 10.0); o.put("latencyMs", Math.round(lag * 1000.0 / RATE));
        return o.toString();
    }

    /** Guitar-level signal only: peak capped at -12 dBFS (about a real pickup), 200 ms fade in/out. */
    static short[] safeProbe(short[] x) {
        int peak = 1; for (short v : x) peak = Math.max(peak, Math.abs(v));
        double k = Math.min(1.0, 8192.0 / peak);
        short[] o = new short[x.length]; int fade = RATE / 5;
        for (int i = 0; i < x.length; i++) {
            double g = k * Math.min(1.0, Math.min(i, x.length - 1 - i) / (double) fade);
            o[i] = (short) Math.round(x[i] * g);
        }
        return o;
    }

    static int align(short[] probe, float[] rec) {
        int hop = 64, np = probe.length / hop, nr = rec.length / hop;
        double[] a = new double[np], b = new double[nr];
        for (int i = 0; i < np; i++) { double s = 0; for (int k = 0; k < hop; k++) { double v = probe[i * hop + k] / 32768.0; s += v * v; } a[i] = Math.sqrt(s); }
        for (int i = 0; i < nr; i++) { double s = 0; for (int k = 0; k < hop; k++) { double v = rec[i * hop + k]; s += v * v; } b[i] = Math.sqrt(s); }
        int best = 0; double bv = Double.NEGATIVE_INFINITY;
        for (int lag = 0; lag < Math.min(nr - np / 2, (int) (0.6 * RATE / hop)); lag++) {
            double v = 0; for (int i = 0; i < np && i + lag < nr; i++) v += a[i] * b[i + lag];
            if (v > bv) { bv = v; best = lag; }
        }
        return best * hop;
    }

    /** A learned recording as base64 16-bit mono PCM, or "" if missing. */
    String learned(String key) {
        File f = new File(learnDir(), key + ".pcm");
        if (!f.exists()) return "";
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] b = new byte[(int) f.length()]; int o = 0, n;
            while (o < b.length && (n = in.read(b, o, b.length - o)) > 0) o += n;
            return android.util.Base64.encodeToString(b, android.util.Base64.NO_WRAP);
        } catch (IOException e) { return ""; }
    }

    void forgetLearned() { File[] fs = learnDir().listFiles(); if (fs != null) for (File f : fs) f.delete(); }
}
