package app.pocketmaster.tone;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * Measures a separated guitar part: EQ shape, how distorted it is, delay, reverb, modulation, stereo
 * width, plus the song's tempo from the full mix. Plain DSP (FFT, autocorrelation, envelopes); the
 * numbers go to the AI as evidence for building the tone, and the band levels drive the EQ match.
 */
public final class ToneAnalyzer {
    public static final int RATE = 44100;
    /** Third-octave band centres used for the EQ shape (Hz). */
    public static final double[] BANDS = {80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000,
        2500, 3150, 4000, 5000, 6300, 8000, 10000};

    public static final class Result {
        public double[] bandsDb = new double[BANDS.length];   // relative to the 400 Hz..2.5 kHz average
        public double centroidHz, gainScore, crest, flatness, rmsDb;
        public String gainClass = "";
        public double delayMs, delayLevel, delayFeedback;      // delayMs = 0 when none found
        public double reverbSec, reverbWetness;
        public double modRateHz, modDepth; public String modKind = "";
        public double width;                                    // 0 mono .. 1 wide stereo
        public double tempoBpm;
        public double activeSec;

        public String toJson() {
            StringBuilder b = new StringBuilder("{");
            b.append("\"bands\":[");
            for (int i = 0; i < BANDS.length; i++) b.append(i > 0 ? "," : "").append("[").append((int) BANDS[i]).append(",").append(r1(bandsDb[i])).append("]");
            b.append("],");
            kv(b, "centroidHz", Math.round(centroidHz)); kv(b, "gainScore", Math.round(gainScore)); kvs(b, "gainClass", gainClass);
            kv(b, "crest", r2(crest)); kv(b, "flatness", r2(flatness)); kv(b, "levelDb", r1(rmsDb));
            kv(b, "delayMs", Math.round(delayMs)); kv(b, "delayLevel", r2(delayLevel)); kv(b, "delayFeedback", r2(delayFeedback));
            if (reverbSec < 0) kvs(b, "reverb", "not measurable here"); else { kv(b, "reverbSec", r2(reverbSec)); kv(b, "reverbWetness", r2(reverbWetness)); }
            if (!modKind.isEmpty()) { kv(b, "modRateHz", r2(modRateHz)); kvs(b, "modKind", modKind); }
            kv(b, "stereoWidth", r2(width)); kv(b, "tempoBpm", r1(tempoBpm)); kv(b, "activeSec", r1(activeSec));
            b.setLength(b.length() - 1);
            return b.append("}").toString();
        }
        private static double r1(double v) { return Double.isFinite(v) ? Math.round(v * 10) / 10.0 : 0; }
        private static double r2(double v) { return Double.isFinite(v) ? Math.round(v * 100) / 100.0 : 0; }
        private static void kv(StringBuilder b, String k, Object v) { b.append('"').append(k).append("\":").append(v).append(','); }
        private static void kvs(StringBuilder b, String k, String v) { b.append('"').append(k).append("\":\"").append(v).append("\","); }
    }

    // ------------------------------------------------------------------ FFT (radix 2)
    static void fft(double[] re, double[] im, boolean inv) {
        int n = re.length;
        for (int i = 1, j = 0; i < n; i++) {
            int bit = n >> 1;
            for (; (j & bit) != 0; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) { double t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
        }
        for (int len = 2; len <= n; len <<= 1) {
            double ang = 2 * Math.PI / len * (inv ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang);
            for (int i = 0; i < n; i += len) {
                double cr = 1, ci = 0;
                for (int k = 0; k < len / 2; k++) {
                    int a = i + k, c = a + len / 2;
                    double tr = re[c] * cr - im[c] * ci, ti = re[c] * ci + im[c] * cr;
                    re[c] = re[a] - tr; im[c] = im[a] - ti; re[a] += tr; im[a] += ti;
                    double nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
                }
            }
        }
    }

    static double db(double p) { return 10 * Math.log10(Math.max(p, 1e-20)); }

    /** Long-term average power spectrum over active frames (frame 4096, hop 2048). */
    static double[] ltas(float[] x, boolean[] activeOut, int frame) {
        int hop = frame / 2, frames = Math.max(0, (x.length - frame) / hop + 1);
        double[] win = new double[frame];
        for (int i = 0; i < frame; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / frame);
        double[] frameRms = new double[frames];
        double maxRms = 0;
        for (int f = 0; f < frames; f++) {
            double s = 0; for (int i = 0; i < frame; i++) { double v = x[f * hop + i]; s += v * v; }
            frameRms[f] = Math.sqrt(s / frame); maxRms = Math.max(maxRms, frameRms[f]);
        }
        double[] acc = new double[frame / 2 + 1]; int used = 0;
        double[] re = new double[frame], im = new double[frame];
        for (int f = 0; f < frames; f++) {
            if (frameRms[f] < maxRms * 0.03) continue;           // skip silence (-30 dB)
            for (int i = 0; i < frame; i++) { re[i] = x[f * hop + i] * win[i]; im[i] = 0; }
            fft(re, im, false);
            for (int k = 0; k < acc.length; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
            used++;
            if (activeOut != null) activeOut[f] = true;
        }
        if (used > 0) for (int k = 0; k < acc.length; k++) acc[k] /= used;
        return acc;
    }

    static double bandPower(double[] spec, int frame, double lo, double hi) {
        double s = 0; int n = 0;
        for (int k = 1; k < spec.length; k++) {
            double f = (double) k * RATE / frame;
            if (f >= lo && f < hi) { s += spec[k]; n++; }
        }
        return n > 0 ? s / n : 1e-20;
    }

    // ------------------------------------------------------------------ main entry
    /** guitar: separated part [2][n]; mix: the original song for the same range [2][n] (tempo). */
    public static Result analyze(float[][] guitar, float[][] mix) {
        Result r = new Result();
        int n = guitar[0].length;
        float[] mono = new float[n];
        double sm = 0, ss = 0;
        for (int i = 0; i < n; i++) {
            float l = guitar[0][i], rr = guitar.length > 1 ? guitar[1][i] : l;
            mono[i] = (l + rr) * 0.5f;
            double m = (l + rr) * 0.5, s = (l - rr) * 0.5; sm += m * m; ss += s * s;
        }
        r.width = Math.min(1.0, Math.sqrt(ss / Math.max(sm, 1e-20)));
        double tot = 0; for (float v : mono) tot += v * v;
        r.rmsDb = db(tot / Math.max(1, n));
        // normalise for the measurements below
        double norm = 1.0 / Math.max(1e-9, Math.sqrt(tot / Math.max(1, n)) * 4);
        for (int i = 0; i < n; i++) mono[i] *= norm;

        // EQ shape
        int frame = 4096;
        boolean[] active = new boolean[Math.max(1, (n - frame) / (frame / 2) + 1)];
        double[] spec = ltas(mono, active, frame);
        int act = 0; for (boolean a : active) if (a) act++;
        r.activeSec = act * (frame / 2.0) / RATE;
        double ref = 0; int refN = 0;
        double[] bp = new double[BANDS.length];
        for (int i = 0; i < BANDS.length; i++) {
            double lo = BANDS[i] / Math.pow(2, 1.0 / 6), hi = BANDS[i] * Math.pow(2, 1.0 / 6);
            bp[i] = bandPower(spec, frame, lo, hi);
            if (BANDS[i] >= 400 && BANDS[i] <= 2500) { ref += db(bp[i]); refN++; }
        }
        ref /= Math.max(1, refN);
        for (int i = 0; i < BANDS.length; i++) r.bandsDb[i] = db(bp[i]) - ref;
        double cn = 0, cd = 0;
        for (int k = 1; k < spec.length; k++) { double f = (double) k * RATE / frame; if (f < 12000) { cn += f * spec[k]; cd += spec[k]; } }
        r.centroidHz = cn / Math.max(cd, 1e-20);

        distortion(mono, r);
        delay(mono, r);
        reverb(mono, r);
        modulation(mono, r);
        r.tempoBpm = mix != null ? tempo(mix) : tempo(guitar);
        return r;
    }

    // ------------------------------------------------------------------ distortion
    /** Crest factor and high-band spectral flatness, combined into a 0..100 gain score. */
    static void distortion(float[] x, Result r) {
        int w = RATE / 20;                      // 50 ms windows
        List<Double> crests = new ArrayList<>();
        double maxRms = 0; int wins = x.length / w;
        double[] rms = new double[wins], peak = new double[wins];
        for (int k = 0; k < wins; k++) {
            double s = 0, p = 0;
            for (int i = k * w; i < (k + 1) * w; i++) { double v = x[i]; s += v * v; p = Math.max(p, Math.abs(v)); }
            rms[k] = Math.sqrt(s / w); peak[k] = p; maxRms = Math.max(maxRms, rms[k]);
        }
        for (int k = 0; k < wins; k++) if (rms[k] > maxRms * 0.1) crests.add(peak[k] / rms[k]);
        r.crest = median(crests, 4.0);
        // flatness of 1.5..6 kHz per frame (distortion fills the spectrum between harmonics)
        int frame = 2048, hop = 1024;
        double[] re = new double[frame], im = new double[frame], win = new double[frame];
        for (int i = 0; i < frame; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / frame);
        List<Double> flats = new ArrayList<>();
        double frameMax = 0;
        int frames = Math.max(0, (x.length - frame) / hop + 1);
        double[] fr = new double[frames];
        for (int f = 0; f < frames; f++) { double s = 0; for (int i = 0; i < frame; i++) { double v = x[f * hop + i]; s += v * v; } fr[f] = s; frameMax = Math.max(frameMax, s); }
        int k0 = (int) (1500.0 * frame / RATE), k1 = (int) (6000.0 * frame / RATE);
        for (int f = 0; f < frames; f++) {
            if (fr[f] < frameMax * 0.01) continue;
            for (int i = 0; i < frame; i++) { re[i] = x[f * hop + i] * win[i]; im[i] = 0; }
            fft(re, im, false);
            double lg = 0, ar = 0; int c = 0;
            for (int k = k0; k <= k1; k++) { double p = re[k] * re[k] + im[k] * im[k] + 1e-18; lg += Math.log(p); ar += p; c++; }
            flats.add(Math.exp(lg / c) / (ar / c));
        }
        r.flatness = median(flats, 0.1);
        // calibrated on a DI guitar driven from clean to saturated through a cab (tests): crest ~3.2 clean -> ~1.85
        // heavy, flatness ~0.009 clean -> ~0.15 heavy
        double c = clamp((3.2 - r.crest) / (3.2 - 1.85), 0, 1);
        double fl = clamp((Math.log10(Math.max(r.flatness, 1e-4)) - Math.log10(0.009)) / (Math.log10(0.15) - Math.log10(0.009)), 0, 1);
        r.gainScore = 100 * (0.4 * c + 0.6 * fl);
        r.gainClass = r.gainScore < 18 ? "clean" : r.gainScore < 38 ? "edge of breakup" : r.gainScore < 62 ? "crunch" : r.gainScore < 82 ? "high gain" : "very high gain";
    }

    // ------------------------------------------------------------------ delay
    /** Waveform autocorrelation (above 300 Hz) at 60..1100 ms: echoes repeat the waveform, played notes don't. */
    static void delay(float[] x, Result r) {
        int n = Math.min(x.length, RATE * 30);
        int N = 1; while (N < 2 * n) N <<= 1;
        double[] re = new double[N], im = new double[N];
        // one-pole high-pass ~300 Hz, plus a little decimation-free smoothing
        double a = Math.exp(-2 * Math.PI * 300 / RATE), prevX = 0, prevY = 0;
        for (int i = 0; i < n; i++) { double y = a * (prevY + x[i] - prevX); prevX = x[i]; prevY = y; re[i] = y; }
        fft(re, im, false);
        for (int k = 0; k < N; k++) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; }
        fft(re, im, true);
        double r0 = re[0];
        if (r0 <= 0) return;
        int lo = (int) (0.06 * RATE), hi = Math.min(n / 2, (int) (1.1 * RATE));
        double[] c = new double[hi + 1];
        for (int lag = lo / 2; lag <= hi; lag++) c[lag] = re[lag] / r0 * ((double) n / (n - lag));   // unbiased
        double best = 0; int bestLag = 0;
        for (int lag = lo; lag < hi; lag++) {
            if (c[lag] <= best) continue;
            // prominence: the peak vs the strongest correlation 3..40% of the lag away from it
            int g0 = Math.max(lo / 2, (int) (lag * 0.6)), g1 = Math.min(hi, (int) (lag * 1.4)), gap = Math.max(RATE * 3 / 1000, lag * 3 / 100);
            double around = 0;
            for (int k = g0; k <= g1; k++) if (Math.abs(k - lag) > gap) around = Math.max(around, c[k]);
            if (c[lag] > 0.08 && c[lag] > 1.5 * Math.max(around, 0.02)) { best = c[lag]; bestLag = lag; }
        }
        if (bestLag == 0) { r.delayMs = 0; return; }
        // reject if it is a sub-multiple artefact: prefer the shortest lag with a comparable peak
        for (int div = 4; div >= 2; div--) {
            int l2 = bestLag / div;
            if (l2 < lo) continue;
            double v = 0;
            for (int d = -8; d <= 8; d++) v = Math.max(v, re[l2 + d] / r0 * ((double) n / (n - l2 - d)));
            if (v > best * 0.7) { bestLag = l2; best = v; break; }
        }
        r.delayMs = 1000.0 * bestLag / RATE;
        r.delayLevel = best;
        int l2 = Math.min(2 * bestLag, n / 2 - 9);
        double v2 = 0;
        for (int d = -8; d <= 8; d++) v2 = Math.max(v2, re[l2 + d] / r0 * ((double) n / (n - l2 - d)));
        r.delayFeedback = clamp(v2 / best, 0, 0.95);
    }

    // ------------------------------------------------------------------ reverb
    /** Reverb holds up the tails: measure the fastest falls 12..40 dB below the recent peak (10 ms envelope).
     *  A dry part can drop 100+ dB/s when notes stop; with reverb the fall is limited to about 60 dB / RT60. */
    static void reverb(float[] x, Result r) {
        int hop = RATE / 100, frames = x.length / hop;
        double[] env = new double[frames];
        for (int f = 0; f < frames; f++) { double s = 0; for (int i = f * hop; i < (f + 1) * hop; i++) s += x[i] * x[i]; env[f] = db(s / hop); }
        double top = Double.NEGATIVE_INFINITY; for (double e : env) top = Math.max(top, e);
        List<Double> rates = new ArrayList<>();
        for (int f = 30; f + 10 < frames; f++) {
            double peak = Double.NEGATIVE_INFINITY; for (int k = f - 30; k <= f; k++) peak = Math.max(peak, env[k]);
            if (peak < top - 25) continue;
            double below = peak - env[f];
            if (below < 12 || below > 40) continue;
            double fall = (env[f] - env[f + 10]) / 0.1;          // dB per second over the next 100 ms
            if (fall > 0) rates.add(fall);
        }
        if (rates.size() < 5) { r.reverbSec = -1; r.reverbWetness = -1; return; }   // not measurable (dense playing)
        double[] a = new double[rates.size()]; for (int i = 0; i < a.length; i++) a[i] = rates.get(i);
        Arrays.sort(a);
        double fast = a[(int) (a.length * 0.9)];               // the fastest falls show how dry it can get
        r.reverbSec = clamp(60.0 / Math.max(fast, 1e-3), 0, 8);
        r.reverbWetness = clamp((r.reverbSec - 0.3) / 2.5, 0, 1);
    }

    // ------------------------------------------------------------------ modulation
    /** Periodic movement (0.2..10 Hz) of loudness (tremolo) or brightness (chorus / phaser / flanger). */
    static void modulation(float[] x, Result r) {
        int hop = RATE / 100, frame = 1024, frames = (x.length - frame) / hop;
        if (frames < 300) return;
        double[] amp = new double[frames], cen = new double[frames];
        double[] re = new double[frame], im = new double[frame];
        for (int f = 0; f < frames; f++) {
            double s = 0;
            for (int i = 0; i < frame; i++) { double v = x[f * hop + i]; re[i] = v * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / frame)); im[i] = 0; s += v * v; }
            fft(re, im, false);
            double cn = 0, cd = 0;
            for (int k = 2; k < frame / 2; k++) { double p = re[k] * re[k] + im[k] * im[k]; cn += k * p; cd += p; }
            amp[f] = db(s / frame); cen[f] = cd > 0 ? cn / cd : 0;
        }
        double[] am = periodicity(amp, 100.0), cm = periodicity(cen, 100.0);
        // the picking rhythm also repeats, so this is only a hint for the AI and needs a strong, regular pulse
        if (am[1] > 0.75) { r.modKind = "regular volume pulse (tremolo, or the picking rhythm)"; r.modRateHz = am[0]; r.modDepth = am[1]; }
        else if (cm[1] > 0.6) { r.modKind = "regular tone sweep (chorus, phaser, flanger or wah)"; r.modRateHz = cm[0]; r.modDepth = cm[1]; }
    }
    /** Strongest repetition rate (Hz) in 0.2..10 Hz of a detrended series, and its normalised strength. */
    static double[] periodicity(double[] s, double fs) {
        int n = s.length;
        double[] d = new double[n];
        int w = (int) fs;                       // remove the 1 s moving average (note-level changes)
        double acc = 0;
        for (int i = 0; i < n; i++) {
            acc += s[i]; if (i >= w) acc -= s[i - w];
            d[i] = s[i] - acc / Math.min(i + 1, w);
        }
        double r0 = 0; for (double v : d) r0 += v * v;
        if (r0 <= 0) return new double[]{0, 0};
        int lo = (int) (fs / 10), hi = (int) (fs / 0.2);
        double best = 0; int bl = 0;
        for (int lag = lo; lag < Math.min(hi, n / 3); lag++) {
            double v = 0; for (int i = 0; i + lag < n; i++) v += d[i] * d[i + lag];
            v = v / r0 * n / (n - lag);
            if (v > best) { best = v; bl = lag; }
        }
        return new double[]{bl > 0 ? fs / bl : 0, best};
    }

    // ------------------------------------------------------------------ tempo
    /** Onset-strength autocorrelation of the full mix, 60..200 BPM. */
    public static double tempo(float[][] mix) {
        int n = mix[0].length, hop = 441, frames = n / hop;    // 10 ms
        if (frames < 400) return 0;
        double[] flux = new double[frames];
        double prev = 0;
        for (int f = 0; f < frames; f++) {
            double s = 0;
            for (int i = f * hop; i < (f + 1) * hop; i++) { double v = mix[0][i] + (mix.length > 1 ? mix[1][i] : 0); s += v * v; }
            double e = Math.log(1e-9 + s);
            flux[f] = Math.max(0, e - prev); prev = e;
        }
        double mean = 0; for (double v : flux) mean += v; mean /= frames;
        for (int i = 0; i < frames; i++) flux[i] -= mean;
        double best = 0, bestBpm = 0;
        for (double bpm = 60; bpm <= 200; bpm += 0.5) {
            double lagF = 6000.0 / bpm;               // frames per beat
            double v = 0;
            for (int mult = 1; mult <= 4; mult++) {
                int lag = (int) Math.round(lagF * mult);
                double c = 0; for (int i = 0; i + lag < frames; i++) c += flux[i] * flux[i + lag];
                v += c / (frames - lag) / mult;
            }
            // mild preference for 80..160 BPM, where most songs are counted
            double w = Math.exp(-Math.pow(Math.log(bpm / 115.0) / 0.6, 2) / 2);
            if (v * w > best) { best = v * w; bestBpm = bpm; }
        }
        return bestBpm;
    }

    static double median(List<Double> v, double dflt) {
        if (v.isEmpty()) return dflt;
        double[] a = new double[v.size()]; for (int i = 0; i < a.length; i++) a[i] = v.get(i);
        Arrays.sort(a);
        return a[a.length / 2];
    }
    static double clamp(double v, double a, double b) { return Math.max(a, Math.min(b, v)); }

    public static String describe(Result r) { return String.format(Locale.US, "%s (%.0f)", r.gainClass, r.gainScore); }
}
