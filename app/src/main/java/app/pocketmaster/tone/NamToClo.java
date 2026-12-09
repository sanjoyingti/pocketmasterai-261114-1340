package app.pocketmaster.tone;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * NAM (.nam WaveNet) amp capture -> Sonicake Pocket Master clone model (.clo arrays).
 *
 * Java port of PocketCake's CloDsp (github.com/aisk/PocketCake, MIT), itself a port of
 * SonicMaster's generator (github.com/Skyggedans/SonicMaster, MIT). The pedal's clone engine is a
 * fixed chain: 128-tap pre-filter -> asymmetric saturator -> 2048-tap post-filter at 44.1 kHz.
 * The WaveNet is probed with a reference guitar DI at five levels and that chain is fitted to
 * its responses. The only change from the reference is that the WaveNet runs streaming (block by
 * block through all layers) instead of whole-signal-per-layer, so it needs a few MB instead of
 * hundreds; every output sample is computed with the same operations in the same order.
 */
public final class NamToClo {
    public interface Progress { void update(String stage, double fraction); }

    public static final int ARRAY_A = 128, ARRAY_B = 2048;
    static final int SRC_RATE = 48000, DEVICE_RATE = 44100;
    static final double[] FIT_LEVELS = {0.1, 0.03, 0.01, 0.003};
    static final double LOUD = 1.0;
    static final double[] PROBE_LEVELS = {0.1, 0.03, 0.01, 0.003, 1.0};
    static final int FIT_START = 300000, FIT_END = 1500000, RUN_LEN = 1600000;
    /** DC-block biquad the official tool writes into every uploaded clone model. */
    public static final double[] UPLOAD_BIQUAD = {
        0.9963043928146362, -1.9926087856292725, 0.9963043928146362, -1.9925950765609741, 0.9926224946975708};

    /** Result: arrayA[128], arrayB[2048] (f32 values), gains [posmax, negmax, posRate, negRate] (f32-rounded). */
    public static final class Result {
        public final float[] arrayA, arrayB; public final double[] gains;
        Result(float[] a, float[] b, double[] g) { arrayA = a; arrayB = b; gains = g; }
    }

    // ===================================================================== entry point
    public static Result convert(String namJson, float[] referenceDi44100, Progress progress, AtomicBoolean cancel)
            throws Exception {
        if (progress == null) progress = (s, f) -> { };
        final Progress pr = progress;
        final Model model = Model.parse(namJson);
        pr.update("Preparing the test signal", 0.0);
        final double[] di48 = resampleDiTo48(referenceDi44100);
        final double[][] responses = new double[PROBE_LEVELS.length][];
        int threads = Math.max(1, Math.min(PROBE_LEVELS.length, Runtime.getRuntime().availableProcessors()));
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        final double[] done = new double[PROBE_LEVELS.length];
        try {
            List<Future<?>> fs = new ArrayList<>();
            for (int li = 0; li < PROBE_LEVELS.length; li++) {
                final int idx = li;
                fs.add(pool.submit(() -> {
                    double lvl = PROBE_LEVELS[idx];
                    double[] scaled = new double[di48.length];
                    for (int i = 0; i < di48.length; i++) scaled[i] = di48[i] * lvl;
                    responses[idx] = WaveNet.run(scaled, model, cancel, f -> {
                        synchronized (done) {
                            done[idx] = f;
                            double s = 0; for (double d : done) s += d;
                            pr.update("Playing the test signal through the capture", 0.05 + 0.8 * s / PROBE_LEVELS.length);
                        }
                    });
                    return null;
                }));
            }
            for (Future<?> f : fs) f.get();
        } finally {
            pool.shutdownNow();
        }
        if (cancel != null && cancel.get()) throw new InterruptedException("cancelled");
        pr.update("Fitting the pedal's amp engine", 0.88);
        Fit.Out fit = Fit.multilevel(di48, responses);
        double[] firA = resample(fit.a48, DEVICE_RATE, SRC_RATE, -1);
        double[] firB = resample(fit.b48, DEVICE_RATE, SRC_RATE, -1);
        float[] a = new float[ARRAY_A], b = new float[ARRAY_B];
        for (int i = 0; i < ARRAY_A && i < firA.length; i++) a[i] = (float) firA[i];
        for (int i = 0; i < ARRAY_B && i < firB.length; i++) b[i] = (float) firB[i];
        double[] g = {(float) fit.posMax, (float) fit.negMax, (float) fit.posRate, (float) fit.negRate};
        for (float v : a) if (!Float.isFinite(v)) throw new IllegalStateException("conversion produced invalid numbers");
        for (float v : b) if (!Float.isFinite(v)) throw new IllegalStateException("conversion produced invalid numbers");
        for (double v : g) if (!Double.isFinite(v) || v <= 0) throw new IllegalStateException("conversion produced invalid gains");
        pr.update("Done", 1.0);
        return new Result(a, b, g);
    }

    // ===================================================================== resampling
    static double[] resampleDiTo48(float[] di44) {
        double[] x = new double[di44.length];
        for (int i = 0; i < x.length; i++) x[i] = di44[i];
        return resample(x, SRC_RATE, DEVICE_RATE, RUN_LEN);
    }

    private static double sinc(double x) {
        if (Math.abs(x) < 1e-9) return 1.0;
        double p = Math.PI * x;
        return Math.sin(p) / p;
    }

    private static double blackman(double d, double half) {
        if (Math.abs(d) > half) return 0.0;
        double n = (d + half) / (2.0 * half);
        return 0.42 - 0.5 * Math.cos(2.0 * Math.PI * n) + 0.08 * Math.cos(4.0 * Math.PI * n);
    }

    /** Windowed-sinc arbitrary-ratio resample (maxOut < 0 = no cap). Outputs are independent. */
    static double[] resample(final double[] x, int up, int down, int maxOut) {
        final double ratio = (double) up / down;
        int natural = (int) Math.floor(x.length * ratio);
        int outLen = maxOut >= 0 ? Math.min(natural, maxOut) : natural;
        final int half = 16;
        final double cutoff = (double) Math.min(up, down) / Math.max(up, down);
        final double[] out = new double[outLen];
        final int chunk = 65536;
        int chunks = (outLen + chunk - 1) / chunk;
        java.util.stream.IntStream.range(0, chunks).parallel().forEach(c -> {
            int from = c * chunk, to = Math.min(out.length, (c + 1) * chunk);
            for (int kk = from; kk < to; kk++) {
                double center = kk / ratio;
                int i0 = (int) Math.floor(center);
                double acc = 0.0;
                for (int j = i0 - half; j <= i0 + half; j++) {
                    if (j < 0 || j >= x.length) continue;
                    double d = center - j;
                    double w = cutoff * sinc(cutoff * d) * blackman(d, half);
                    acc += x[j] * w;
                }
                out[kk] = acc;
            }
        });
        return out;
    }

    // ===================================================================== .nam model
    static final class Layer {
        double[][][] convW; double[] convB; double[][] mixinW; double[][] outW; double[] outB; int dil;
        boolean tanh; double slope;
    }

    static final class LayerArray {
        double[][] rechW; Layer[] layers; double[][][] hrW; double[] hrB; int channels;
    }

    static final class Model {
        LayerArray[] arrays; double headScale;

        static final String[] FILM = {"conv_pre_film", "conv_post_film", "input_mixin_pre_film", "input_mixin_post_film",
            "activation_pre_film", "activation_post_film", "layer1x1_post_film", "head1x1_post_film", "film_params"};

        @SuppressWarnings("unchecked")
        static Model parse(String json) {
            Object root;
            try { root = new Json(json).value(); } catch (RuntimeException e) { throw new IllegalArgumentException("invalid .nam JSON: " + e.getMessage()); }
            if (!(root instanceof Map)) throw new IllegalArgumentException("invalid .nam JSON: root is not an object");
            Map<String, Object> cur = (Map<String, Object>) root;
            // unwrap SlimmableContainer -> highest max_value submodel (ties: last)
            while ("SlimmableContainer".equals(cur.get("architecture"))) {
                Map<String, Object> cfg = obj(cur, "config");
                List<Object> subs = list(cfg, "submodels");
                if (subs.isEmpty()) throw new IllegalArgumentException("invalid .nam: missing submodels");
                Map<String, Object> best = null; double bestVal = Double.NEGATIVE_INFINITY; boolean first = true;
                for (Object s : subs) {
                    Map<String, Object> sm = (Map<String, Object>) s;
                    double v = sm.get("max_value") instanceof Double ? (Double) sm.get("max_value") : 0.0;
                    if (first || v >= bestVal) { best = sm; bestVal = v; first = false; }
                }
                cur = obj(best, "model");
            }
            Object arch = cur.get("architecture");
            if (arch != null && !"WaveNet".equals(arch)) throw new IllegalArgumentException("Unsupported NAM architecture: " + arch);
            List<Object> rawW = list(cur, "weights");
            double[] w = new double[rawW.size()];
            for (int i = 0; i < w.length; i++) {
                if (!(rawW.get(i) instanceof Double)) throw new IllegalArgumentException("invalid .nam: non-numeric weight");
                w[i] = (Double) rawW.get(i);
            }
            return parseWaveNet(obj(cur, "config"), w);
        }

        @SuppressWarnings("unchecked")
        static Map<String, Object> obj(Map<String, Object> m, String k) {
            Object v = m == null ? null : m.get(k);
            if (!(v instanceof Map)) throw new IllegalArgumentException("invalid .nam: missing object `" + k + "`");
            return (Map<String, Object>) v;
        }

        @SuppressWarnings("unchecked")
        static List<Object> list(Map<String, Object> m, String k) {
            Object v = m.get(k);
            if (!(v instanceof List)) throw new IllegalArgumentException("invalid .nam: missing array `" + k + "`");
            return (List<Object>) v;
        }

        static int ju(Map<String, Object> m, String k) {
            Object v = m.get(k);
            if (!(v instanceof Double)) throw new IllegalArgumentException("invalid .nam: missing usize `" + k + "`");
            double d = (Double) v;
            if (d < 0 || d > Integer.MAX_VALUE || Double.isNaN(d)) throw new IllegalArgumentException("invalid .nam: out-of-range `" + k + "`");
            return (int) d;
        }

        static int[] intList(Object v, String k) {
            if (!(v instanceof List)) throw new IllegalArgumentException("invalid .nam: missing list `" + k + "`");
            List<?> l = (List<?>) v; int[] r = new int[l.size()];
            for (int i = 0; i < r.length; i++) {
                if (!(l.get(i) instanceof Double)) throw new IllegalArgumentException("invalid .nam: non-numeric `" + k + "`");
                double d = (Double) l.get(i);
                if (d < 0 || d > Integer.MAX_VALUE) throw new IllegalArgumentException("invalid .nam: out-of-range `" + k + "`");
                r[i] = (int) d;
            }
            return r;
        }

        static boolean isTrue(Map<String, Object> m, String k) { return Boolean.TRUE.equals(m.get(k)); }

        @SuppressWarnings("unchecked")
        static boolean featureActive(Map<String, Object> m, String k) {
            if (!m.containsKey(k)) return false;
            Object v = m.get(k);
            if (v == null) return false;
            if (v instanceof Map) return Boolean.TRUE.equals(((Map<String, Object>) v).get("active"));
            return true;
        }

        static void assertSupported(Map<String, Object> la) {
            boolean gated = isTrue(la, "gated");
            if (!gated && la.get("gating_mode") instanceof List) {
                for (Object m : (List<?>) la.get("gating_mode")) if (!"none".equals(m)) { gated = true; break; }
            }
            if (gated) throw new IllegalArgumentException("gated WaveNet not supported");
            if (la.get("bottleneck") instanceof Double && (int) (double) (Double) la.get("bottleneck") != ju(la, "channels"))
                throw new IllegalArgumentException("WaveNet bottleneck not supported");
            if (featureActive(la, "head1x1") || featureActive(la, "head_1x1_config"))
                throw new IllegalArgumentException("WaveNet head 1x1 not supported");
            for (String k : FILM) if (featureActive(la, k)) throw new IllegalArgumentException("WaveNet FiLM not supported");
        }

        @SuppressWarnings("unchecked")
        static double[] parseAct(Object v) {               // {isTanh 1/0, slope}
            String name = "Tanh";
            if (v instanceof String) name = (String) v;
            else if (v instanceof Map && ((Map<String, Object>) v).get("type") instanceof String) name = (String) ((Map<String, Object>) v).get("type");
            switch (name) {
                case "Tanh": return new double[]{1, 0};
                case "LeakyReLU": {
                    Object s = v instanceof Map ? ((Map<String, Object>) v).get("negative_slope") : null;
                    return new double[]{0, s instanceof Double ? (Double) s : 0.01};
                }
                case "ReLU": return new double[]{0, 0};
                default: throw new IllegalArgumentException("unsupported activation `" + name + "`");
            }
        }

        static double[][] layerActs(Map<String, Object> cfg, int n) {
            Object a = cfg.get("activation");
            if (a != null) {
                if (a instanceof List) {
                    List<?> l = (List<?>) a; double[][] r = new double[l.size()][];
                    for (int i = 0; i < r.length; i++) r[i] = parseAct(l.get(i));
                    return r;
                }
                double[] one = parseAct(a); double[][] r = new double[n][];
                Arrays.fill(r, one);
                return r;
            }
            double[][] r = new double[n][]; Arrays.fill(r, new double[]{1, 0});
            return r;
        }

        static final class Cursor {
            final double[] w; int pos;
            Cursor(double[] w) { this.w = w; }
            double[] take(int n) {
                if (n < 0 || pos + n > w.length) throw new IllegalArgumentException("invalid .nam: weights array too short for the config");
                double[] s = Arrays.copyOfRange(w, pos, pos + n); pos += n; return s;
            }
            /** PyTorch Conv1d [out][in][k] then bias[out] -> kernels[k][out][in]. */
            Object[] conv1d(int cin, int cout, int ks, boolean bias) {
                double[] raw = take(cout * cin * ks);
                double[][][] k = new double[ks][cout][cin];
                for (int t = 0; t < ks; t++) for (int o = 0; o < cout; o++) for (int i = 0; i < cin; i++) k[t][o][i] = raw[(o * cin + i) * ks + t];
                return new Object[]{k, bias ? take(cout) : new double[cout]};
            }
            Object[] conv1x1(int cin, int cout, boolean bias) {
                double[] raw = take(cout * cin);
                double[][] m = new double[cout][cin];
                for (int o = 0; o < cout; o++) System.arraycopy(raw, o * cin, m[o], 0, cin);
                return new Object[]{m, bias ? take(cout) : null};
            }
        }

        @SuppressWarnings("unchecked")
        static Model parseWaveNet(Map<String, Object> config, double[] weights) {
            Cursor cur = new Cursor(weights);
            Model m = new Model();
            m.headScale = config.get("head_scale") instanceof Double ? (Double) config.get("head_scale") : 1.0;
            List<Object> layersCfg = list(config, "layers");
            List<LayerArray> arrays = new ArrayList<>();
            for (Object o : layersCfg) {
                if (!(o instanceof Map)) throw new IllegalArgumentException("invalid .nam: layer config is not an object");
                Map<String, Object> la = (Map<String, Object>) o;
                assertSupported(la);
                int inputSize = ju(la, "input_size"), conditionSize = ju(la, "condition_size"), channels = ju(la, "channels");
                int[] dil = intList(la.get("dilations"), "dilations");
                int[] kernels;
                if (la.get("kernel_sizes") != null) kernels = intList(la.get("kernel_sizes"), "kernel_sizes");
                else { kernels = new int[dil.length]; Arrays.fill(kernels, ju(la, "kernel_size")); }
                if (kernels.length < dil.length) throw new IllegalArgumentException("invalid .nam: missing kernel_sizes entries");
                int headOut, headKs; boolean headBias;
                if (la.get("head") instanceof Map) {
                    Map<String, Object> h = (Map<String, Object>) la.get("head");
                    headOut = ju(h, "out_channels"); headKs = ju(h, "kernel_size"); headBias = !Boolean.FALSE.equals(h.get("bias"));
                } else { headOut = ju(la, "head_size"); headKs = 1; headBias = isTrue(la, "head_bias"); }
                double[][] acts = layerActs(la, dil.length);
                if (acts.length < dil.length) throw new IllegalArgumentException("invalid .nam: missing activation entries");
                if (channels == 0 || headOut == 0 || headKs == 0) throw new IllegalArgumentException("invalid .nam: zero-sized layer");
                LayerArray a = new LayerArray();
                a.channels = channels;
                a.rechW = (double[][]) cur.conv1x1(inputSize, channels, false)[0];
                a.layers = new Layer[dil.length];
                for (int li = 0; li < dil.length; li++) {
                    if (kernels[li] == 0) throw new IllegalArgumentException("invalid .nam: zero kernel size");
                    Layer L = new Layer();
                    Object[] c = cur.conv1d(channels, channels, kernels[li], true);
                    L.convW = (double[][][]) c[0]; L.convB = (double[]) c[1];
                    L.mixinW = (double[][]) cur.conv1x1(conditionSize, channels, false)[0];
                    Object[] ow = cur.conv1x1(channels, channels, true);
                    L.outW = (double[][]) ow[0]; L.outB = (double[]) ow[1];
                    L.dil = dil[li]; L.tanh = acts[li][0] == 1; L.slope = acts[li][1];
                    if (L.mixinW[0].length != 1) throw new IllegalArgumentException("invalid .nam: condition_size must be 1");
                    a.layers[li] = L;
                }
                Object[] hr = cur.conv1d(channels, headOut, headKs, headBias);
                a.hrW = (double[][][]) hr[0]; a.hrB = (double[]) hr[1];
                arrays.add(a);
            }
            if (arrays.isEmpty()) throw new IllegalArgumentException("invalid .nam: missing layers");
            for (int i = 0; i < arrays.size(); i++) {
                int want = i == 0 ? 1 : arrays.get(i - 1).channels;
                if (arrays.get(i).rechW[0].length != want) throw new IllegalArgumentException("invalid .nam: layer input_size does not match the previous layer");
            }
            m.arrays = arrays.toArray(new LayerArray[0]);
            return m;
        }
    }

    // ===================================================================== streaming WaveNet
    interface Fraction { void at(double f); }

    static final class WaveNet {
        static final int BLOCK = 1024;

        static double tanh(double x) {
            if (x > 20.0) return 1.0;
            if (x < -20.0) return -1.0;
            double e2 = Math.exp(2.0 * x);
            return (e2 - 1.0) / (e2 + 1.0);
        }

        /** History-carrying buffer: rows[c][hist + BLOCK]; columns [0, hist) hold the previous samples. */
        static final class Hist {
            final double[][] buf; final int hist;
            Hist(int rows, int hist) { this.hist = hist; buf = new double[rows][hist + BLOCK]; }
            void shift(int n) {                     // keep the last `hist` samples of [0, hist + n)
                if (hist == 0) return;
                for (double[] r : buf) System.arraycopy(r, n, r, 0, hist);
            }
        }

        /** out[o][j] for global times t0+j: zero, + per tap (ascending) sum_i k[o][i]*x[i][tt-shift] (only tt >= shift), + bias. */
        static void conv(double[][] x, int xHist, double[][][] kernels, double[] b, int dil, long t0, int n, double[][] out) {
            int cout = kernels[0].length, k = kernels.length, cin = x.length;
            for (int o = 0; o < cout; o++) Arrays.fill(out[o], 0, n, 0.0);
            for (int ki = 0; ki < k; ki++) {
                double[][] kernel = kernels[ki];
                int shift = dil * (k - 1 - ki);
                int jStart = (int) Math.max(0, shift - t0);
                if (jStart >= n) continue;
                int base = xHist - shift;              // x column for output j = base + j
                for (int o = 0; o < cout; o++) {
                    double[] ko = kernel[o], oo = out[o];
                    for (int j = jStart; j < n; j++) {
                        int src = base + j;
                        double acc = 0.0;
                        for (int i = 0; i < cin; i++) acc += ko[i] * x[i][src];
                        oo[j] += acc;
                    }
                }
            }
            for (int o = 0; o < cout; o++) { double bo = b[o]; double[] oo = out[o]; for (int j = 0; j < n; j++) oo[j] += bo; }
        }

        /** out[r][j] = sum_i m[r][i] * x[i][xOff + j] (from 0, i ascending). */
        static void mat(double[][] m, double[][] x, int xOff, double[][] out, int n) {
            int kk = m[0].length;
            for (int r = 0; r < m.length; r++) {
                double[] mr = m[r], or = out[r];
                for (int j = 0; j < n; j++) {
                    double acc = 0.0;
                    for (int i = 0; i < kk; i++) acc += mr[i] * x[i][xOff + j];
                    or[j] = acc;
                }
            }
        }

        static double[] run(double[] mono, Model model, AtomicBoolean cancel, Fraction fr) {
            int T = mono.length, A = model.arrays.length;
            // per array: residual stream history for each layer's input, head-acc history for the head conv
            Hist[][] layerIn = new Hist[A][];
            Hist[] headAcc = new Hist[A];
            double[][][] post = new double[A][][], mix = new double[A][][], ow = new double[A][][], headOut = new double[A][][];
            for (int a = 0; a < A; a++) {
                LayerArray la = model.arrays[a];
                layerIn[a] = new Hist[la.layers.length];
                for (int l = 0; l < la.layers.length; l++) {
                    Layer L = la.layers[l];
                    layerIn[a][l] = new Hist(la.channels, L.dil * (L.convW.length - 1));
                }
                headAcc[a] = new Hist(la.channels, la.hrW.length - 1);
                post[a] = new double[la.channels][BLOCK];
                mix[a] = new double[la.channels][BLOCK];
                ow[a] = new double[la.channels][BLOCK];
                headOut[a] = new double[la.hrW[0].length][BLOCK];
            }
            double[][] cond = new double[1][BLOCK];
            double[] out = new double[T];
            long lastTick = 0;
            for (int t0 = 0; t0 < T; t0 += BLOCK) {
                if (cancel != null && cancel.get()) throw new RuntimeException(new InterruptedException("cancelled"));
                int n = Math.min(BLOCK, T - t0);
                System.arraycopy(mono, t0, cond[0], 0, n);
                double[][] x = cond; int xOff = 0;       // input to this array's rechannel
                double[][] prevHead = null;               // head output of the previous array
                for (int a = 0; a < A; a++) {
                    LayerArray la = model.arrays[a];
                    int ch = la.channels;
                    // rechannel -> first layer's input
                    Hist in0 = layerIn[a][0];
                    // write into the "current" columns of layer 0's input buffer
                    for (int r = 0; r < ch; r++) {
                        double[] mr = la.rechW[r], dst = in0.buf[r];
                        for (int j = 0; j < n; j++) {
                            double acc = 0.0;
                            for (int i = 0; i < mr.length; i++) acc += mr[i] * x[i][xOff + j];
                            dst[in0.hist + j] = acc;
                        }
                    }
                    // head accumulator for this block: 0 + previous head, then + each layer's activation
                    Hist hacc = headAcc[a];
                    for (int c = 0; c < ch; c++) {
                        double[] dst = hacc.buf[c];
                        for (int j = 0; j < n; j++) {
                            double v = 0.0;
                            if (prevHead != null && c < prevHead.length) v += prevHead[c][j];
                            dst[hacc.hist + j] = v;
                        }
                    }
                    for (int l = 0; l < la.layers.length; l++) {
                        Layer L = la.layers[l];
                        Hist in = layerIn[a][l];
                        conv(in.buf, in.hist, L.convW, L.convB, L.dil, t0, n, post[a]);
                        mat(L.mixinW, cond, 0, mix[a], n);
                        for (int c = 0; c < ch; c++) {
                            double[] row = mix[a][c], pc = post[a][c], ac = hacc.buf[c];
                            if (L.tanh) {
                                for (int j = 0; j < n; j++) { double p = tanh(pc[j] + row[j]); pc[j] = p; ac[hacc.hist + j] += p; }
                            } else {
                                double slope = L.slope;
                                for (int j = 0; j < n; j++) { double v = pc[j] + row[j]; double p = v >= 0.0 ? v : slope * v; pc[j] = p; ac[hacc.hist + j] += p; }
                            }
                        }
                        mat(L.outW, post[a], 0, ow[a], n);
                        // next layer's input (or this array's residual output) = input + (1x1 + bias)
                        double[][] dstBuf; int dstOff;
                        if (l + 1 < la.layers.length) { dstBuf = layerIn[a][l + 1].buf; dstOff = layerIn[a][l + 1].hist; }
                        else { dstBuf = null; dstOff = 0; }
                        for (int c = 0; c < ch; c++) {
                            double[] row = ow[a][c], src = in.buf[c]; double bc = L.outB[c];
                            if (dstBuf != null) {
                                double[] dst = dstBuf[c];
                                for (int j = 0; j < n; j++) dst[dstOff + j] = src[in.hist + j] + (row[j] + bc);
                            } else {
                                // last layer: keep the residual output in post (reused as the next array's input)
                                for (int j = 0; j < n; j++) post[a][c][j] = src[in.hist + j] + (row[j] + bc);
                            }
                        }
                    }
                    // head rechannel conv over the accumulated activations
                    conv(hacc.buf, hacc.hist, la.hrW, la.hrB, 1, t0, n, headOut[a]);
                    // shift histories now that this block is done
                    for (int l = 0; l < la.layers.length; l++) layerIn[a][l].shift(n);
                    hacc.shift(n);
                    x = post[a]; xOff = 0;
                    prevHead = headOut[a];
                }
                double[] h0 = prevHead[0];
                for (int j = 0; j < n; j++) out[t0 + j] = model.headScale * h0[j];
                if (fr != null && t0 - lastTick >= 65536) { lastTick = t0; fr.at((double) t0 / T); }
            }
            if (fr != null) fr.at(1.0);
            return out;
        }
    }

    // ===================================================================== FFT
    static final class Fft {
        final int n; final int[] rev; final double[] cos, sin;
        Fft(int n) {
            this.n = n; rev = new int[n]; cos = new double[n / 2]; sin = new double[n / 2];
            int bits = 0; while ((1 << bits) < n) bits++;
            for (int i = 0; i < n; i++) { int r = 0; for (int b = 0; b < bits; b++) if ((i & (1 << b)) != 0) r |= 1 << (bits - 1 - b); rev[i] = r; }
            for (int i = 0; i < n / 2; i++) { double ang = 2.0 * Math.PI * i / n; cos[i] = Math.cos(ang); sin[i] = Math.sin(ang); }
        }
        /** In-place, unnormalized. Forward e^{-i}, inverse e^{+i}. */
        void transform(double[] re, double[] im, boolean inverse) {
            for (int i = 0; i < n; i++) {
                int j = rev[i];
                if (j > i) { double t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
            }
            for (int len = 2; len <= n; len <<= 1) {
                int half = len >> 1, step = n / len;
                for (int i = 0; i < n; i += len) {
                    for (int j = 0; j < half; j++) {
                        int m = j * step;
                        double wr = cos[m], wi = inverse ? sin[m] : -sin[m];
                        int a = i + j, b = a + half;
                        double tr = wr * re[b] - wi * im[b], ti = wr * im[b] + wi * re[b];
                        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
                    }
                }
            }
        }
    }

    // ===================================================================== multi-level fit
    static final class Fit {
        static final int NFFT = 8192, BINS = NFFT / 2 + 1, HOP = NFFT / 4;
        static final double POW2NEG = 0.9438743126816935, POW2POS = 1.0594630943592953;
        static final Fft FFT = new Fft(NFFT);
        static final double[] HANN = new double[NFFT];
        static { for (int i = 0; i < NFFT; i++) HANN[i] = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * i / NFFT); }

        static final class Out { double[] a48, b48; double posMax, negMax, posRate, negRate; }

        static double[] irfft(double[] re, double[] im) {
            double[] fr = new double[NFFT], fi = new double[NFFT];
            for (int k = 0; k < BINS; k++) { fr[k] = re[k]; fi[k] = im[k]; }
            for (int k = 1; k < NFFT / 2; k++) { fr[NFFT - k] = re[k]; fi[NFFT - k] = -im[k]; }
            FFT.transform(fr, fi, true);
            return fr;
        }

        /** H = sum(Y conj X) / (sum |X|^2 + reg * max). Frames FFT'd in parallel, accumulated in order. */
        static double[][] welch(final double[][] xs, final double[][] ys, double reg) {
            final List<int[]> frames = new ArrayList<>();
            for (int p = 0; p < xs.length; p++) {
                int lim = Math.min(xs[p].length, ys[p].length);
                for (int s = 0; s + NFFT <= lim; s += HOP) frames.add(new int[]{p, s});
            }
            double[] sxyRe = new double[BINS], sxyIm = new double[BINS], sxx = new double[BINS];
            int batch = Math.max(1, Runtime.getRuntime().availableProcessors() * 4);
            for (int first = 0; first < frames.size(); first += batch) {
                final int f0 = first, cnt = Math.min(batch, frames.size() - first);
                final double[][][] bufs = new double[cnt][4][NFFT];
                java.util.stream.IntStream.range(0, cnt).parallel().forEach(s -> {
                    int[] fr = frames.get(f0 + s); double[] x = xs[fr[0]], y = ys[fr[0]]; int st = fr[1];
                    double[] xr = bufs[s][0], xi = bufs[s][1], yr = bufs[s][2], yi = bufs[s][3];
                    for (int i = 0; i < NFFT; i++) { xr[i] = x[st + i] * HANN[i]; xi[i] = 0.0; yr[i] = y[st + i] * HANN[i]; yi[i] = 0.0; }
                    FFT.transform(xr, xi, false); FFT.transform(yr, yi, false);
                });
                for (int s = 0; s < cnt; s++) {
                    double[] xr = bufs[s][0], xi = bufs[s][1], yr = bufs[s][2], yi = bufs[s][3];
                    for (int i = 0; i < BINS; i++) {
                        double axr = xr[i], axi = xi[i], ayr = yr[i], ayi = yi[i];
                        sxyRe[i] += ayr * axr + ayi * axi;
                        sxyIm[i] += ayi * axr - ayr * axi;
                        sxx[i] += axr * axr + axi * axi;
                    }
                }
            }
            double mx = 0.0; for (int i = 0; i < BINS; i++) if (sxx[i] > mx) mx = sxx[i];
            double eps = reg * mx;
            double[] hr = new double[BINS], hi = new double[BINS];
            for (int i = 0; i < BINS; i++) { double den = sxx[i] + eps; hr[i] = sxyRe[i] / den; hi[i] = sxyIm[i] / den; }
            return new double[][]{hr, hi};
        }

        static double[] firify(double[][] h, int taps) {
            double[] ir = irfft(h[0], h[1]); double[] out = new double[taps];
            for (int i = 0; i < taps; i++) out[i] = ir[i] / NFFT;
            return out;
        }

        static double[] minphase(double[] mag, int taps) {
            double[] re = new double[NFFT], im = new double[NFFT];
            for (int i = 0; i < NFFT; i++) { int bin = i < BINS ? i : NFFT - i; re[i] = Math.log(Math.max(mag[bin], 1e-9)); im[i] = 0.0; }
            FFT.transform(re, im, true);
            for (int i = 0; i < NFFT; i++) {
                double w = (i == 0 || i == NFFT / 2) ? 1.0 : (i < NFFT / 2 ? 2.0 : 0.0);
                re[i] = re[i] / NFFT * w; im[i] = 0.0;
            }
            FFT.transform(re, im, false);
            for (int i = 0; i < NFFT; i++) { double ex = Math.exp(re[i]); double ph = im[i]; re[i] = ex * Math.cos(ph); im[i] = ex * Math.sin(ph); }
            FFT.transform(re, im, true);
            double[] out = new double[taps];
            for (int i = 0; i < taps; i++) out[i] = re[i] / NFFT;
            return out;
        }

        static double[] logsmooth(double[] mag) {
            double[] out = new double[BINS]; out[0] = mag[0];
            for (int i = 1; i < BINS; i++) {
                double f = i; int rawLo = (int) (f * POW2NEG); int hi = Math.min((int) (f * POW2POS) + 1, BINS);
                int lo = Math.min(Math.max(rawLo, 1), hi - 1); double sum = 0.0;
                for (int j = lo; j < hi; j++) sum += mag[j];
                out[i] = sum / (hi - lo);
            }
            return out;
        }

        static double[] deconv(final double[] y, double[] b, double reg) {
            double[] sr = new double[NFFT], si = new double[NFFT];
            for (int i = 0; i < b.length && i < NFFT; i++) sr[i] = b[i];
            FFT.transform(sr, si, false);
            double hmax = 0.0;
            for (int i = 0; i < BINS; i++) { double ns = sr[i] * sr[i] + si[i] * si[i]; if (ns > hmax) hmax = ns; }
            final double[] invRe = new double[BINS], invIm = new double[BINS];
            for (int i = 0; i < BINS; i++) { double den = sr[i] * sr[i] + si[i] * si[i] + reg * hmax; invRe[i] = sr[i] / den; invIm[i] = -si[i] / den; }
            double[] out = new double[y.length], norm = new double[y.length];
            int frameCount = y.length >= NFFT ? (y.length - NFFT) / HOP + 1 : 0;
            int batch = Math.max(1, Runtime.getRuntime().availableProcessors() * 4);
            for (int first = 0; first < frameCount; first += batch) {
                final int f0 = first, cnt = Math.min(batch, frameCount - first);
                final double[][][] bufs = new double[cnt][2][NFFT];
                java.util.stream.IntStream.range(0, cnt).parallel().forEach(s -> {
                    int st = (f0 + s) * HOP; double[] yr = bufs[s][0], yi = bufs[s][1];
                    for (int i = 0; i < NFFT; i++) { yr[i] = y[st + i] * HANN[i]; yi[i] = 0.0; }
                    FFT.transform(yr, yi, false);
                    for (int i = 0; i < BINS; i++) { double ar = yr[i], ai = yi[i]; yr[i] = ar * invRe[i] - ai * invIm[i]; yi[i] = ar * invIm[i] + ai * invRe[i]; }
                    for (int k = 1; k < NFFT / 2; k++) { yr[NFFT - k] = yr[k]; yi[NFFT - k] = -yi[k]; }
                    FFT.transform(yr, yi, true);
                });
                for (int s = 0; s < cnt; s++) {
                    int st = (f0 + s) * HOP; double[] yr = bufs[s][0];
                    for (int i = 0; i < NFFT; i++) { out[st + i] += yr[i] / NFFT * HANN[i]; norm[st + i] += HANN[i] * HANN[i]; }
                }
            }
            for (int i = 0; i < out.length; i++) out[i] /= Math.max(norm[i], 1e-3);
            return out;
        }

        static double[] nlFwd(double[] v, double pm, double nm, double pr, double nr) {
            double[] out = new double[v.length];
            for (int i = 0; i < v.length; i++) {
                double x = v[i];
                out[i] = x > 0.0 ? pm * (1.0 - Math.exp(Math.max(-pr * x, -60.0))) : -nm * (1.0 - Math.exp(Math.min(nr * x, 60.0)));
            }
            return out;
        }

        /** -> {c, r} for one side of the saturator. */
        static double[] fitSide(double[][] vs, double[][] ts, double sign, double rMax) {
            final int stride = 16; final double rMin = 0.5;
            final int L = vs.length;
            final double[][] xsl = new double[L][], ysl = new double[L][]; final double[] wl = new double[L];
            for (int li = 0; li < L; li++) {
                double[] v = vs[li], t = ts[li]; int lim = Math.min(v.length, t.length);
                double[] xs = new double[lim / stride + 1], ys = new double[lim / stride + 1]; int cnt = 0;
                for (int i = 0; i < lim; i += stride) { double x = v[i] * sign; if (x > 1e-8) { xs[cnt] = x; ys[cnt] = t[i] * sign; cnt++; } }
                xsl[li] = Arrays.copyOf(xs, cnt); ysl[li] = Arrays.copyOf(ys, cnt);
                double sumsq = 0.0; for (int k = 0; k < cnt; k++) sumsq += ysl[li][k] * ysl[li][k];
                double rms = Math.sqrt(sumsq / Math.max(cnt, 1));
                wl[li] = 1.0 / Math.max(rms, 1e-9);
            }
            final int n = 80;
            final double[] gr = new double[n], gc = new double[n], gres = new double[n]; final boolean[] ok = new boolean[n];
            java.util.stream.IntStream.range(0, n).parallel().forEach(kk -> {
                double r = rMin * Math.pow(rMax / rMin, (double) kk / (n - 1));
                double num = 0.0, den = 0.0;
                for (int li = 0; li < L; li++) {
                    double[] xs = xsl[li], ys = ysl[li]; double w = wl[li];
                    for (int s = 0; s < xs.length; s++) { double e = 1.0 - Math.exp(Math.max(-r * xs[s], -60.0)); num += w * ys[s] * e; den += w * e * e; }
                }
                if (den < 1e-12) return;
                double c = num / den;
                if (c <= 0.0) return;
                double resid = 0.0;
                for (int li = 0; li < L; li++) {
                    double[] xs = xsl[li], ys = ysl[li]; double w = wl[li]; double se = 0.0;
                    for (int s = 0; s < xs.length; s++) { double e = 1.0 - Math.exp(Math.max(-r * xs[s], -60.0)); double d = ys[s] - c * e; se += d * d; }
                    resid += w * se / Math.max(xs.length, 1);
                }
                gr[kk] = r; gc[kk] = c; gres[kk] = resid; ok[kk] = true;
            });
            double best = Double.POSITIVE_INFINITY, bc = 1.0, br = 1.0;
            for (int kk = 0; kk < n; kk++) if (ok[kk] && gres[kk] < best) { best = gres[kk]; bc = gc[kk]; br = gr[kk]; }
            return new double[]{bc, br};
        }

        static double[] fitNl(double[][] vs, double[][] ts) {
            final int stride = 16;
            double[] vq = vs[vs.length - 1];
            double[] mags = new double[vq.length / stride + 1]; int cnt = 0;
            for (int i = 0; i < vq.length; i += stride) { double a = Math.abs(vq[i]); if (a > 1e-8) mags[cnt++] = a; }
            mags = Arrays.copyOf(mags, cnt); Arrays.sort(mags);
            int idx = cnt * 9 / 10;
            double p90 = idx < cnt ? mags[idx] : 1e-3;
            double rMax = Math.max(1.0 / Math.max(p90, 1e-9), 1.0);
            double[] pos = fitSide(vs, ts, 1.0, rMax), neg = fitSide(vs, ts, -1.0, rMax);
            return new double[]{pos[0], neg[0], pos[1], neg[1]};
        }

        static double[] convFir(double[] x, double[] h) {
            double[] y = new double[x.length];
            for (int k = 0; k < h.length && k < x.length; k++) {
                double hk = h[k]; if (hk == 0.0) continue;
                for (int t = k; t < x.length; t++) y[t] += hk * x[t - k];
            }
            return y;
        }

        static double[] seg(double[] x) {
            int end = Math.min(FIT_END, x.length);
            if (end <= FIT_START) throw new IllegalStateException("signal too short for the fit");
            return Arrays.copyOfRange(x, FIT_START, end);
        }

        static double[] scaledSeg(double[] x, double k) { double[] s = seg(x); for (int i = 0; i < s.length; i++) s[i] *= k; return s; }

        static Out multilevel(double[] di48, double[][] resp) {
            // resp is indexed like PROBE_LEVELS
            final int L = FIT_LEVELS.length;
            double quiet = FIT_LEVELS[L - 1];
            final double[][] xsFit = new double[L][], ysFit = new double[L][];
            for (int i = 0; i < L; i++) { xsFit[i] = scaledSeg(di48, FIT_LEVELS[i]); ysFit[i] = seg(resp[i]); }
            double[] xQ = scaledSeg(di48, quiet), xL = scaledSeg(di48, LOUD);
            double[][] hQ = welch(new double[][]{xQ}, new double[][]{seg(resp[L - 1])}, 1e-5);
            double[][] hL = welch(new double[][]{xL}, new double[][]{seg(resp[L])}, 1e-5);
            double[] ratio = new double[BINS];
            for (int i = 0; i < BINS; i++) {
                double nq = Math.sqrt(hQ[0][i] * hQ[0][i] + hQ[1][i] * hQ[1][i]);
                double nl = Math.sqrt(hL[0][i] * hL[0][i] + hL[1][i] * hL[1][i]);
                ratio[i] = nq / Math.max(nl, 1e-9);
            }
            ratio = logsmooth(ratio);
            int bin1k = 1000 * NFFT / SRC_RATE;
            double nrm = Math.max(ratio[bin1k], 1e-9);
            for (int i = 0; i < BINS; i++) ratio[i] /= nrm;
            final double[] a48 = minphase(ratio, ARRAY_A);
            double[] b48 = firify(hL, ARRAY_B);
            final double[][] vs = new double[L][];
            java.util.stream.IntStream.range(0, L).parallel().forEach(i -> vs[i] = convFir(xsFit[i], a48));
            double[] g = {1, 1, 1, 1};
            for (int round = 0; round < 3; round++) {
                final double[] bCur = b48; final double[][] ts = new double[L][];
                java.util.stream.IntStream.range(0, L).parallel().forEach(i -> ts[i] = deconv(ysFit[i], bCur, 3e-3));
                g = fitNl(vs, ts);
                double[][] px = new double[L][];
                for (int i = 0; i < L; i++) px[i] = nlFwd(vs[i], g[0], g[1], g[2], g[3]);
                b48 = firify(welch(px, ysFit, 1e-5), ARRAY_B);
            }
            Out o = new Out(); o.a48 = a48; o.b48 = b48; o.posMax = g[0]; o.negMax = g[1]; o.posRate = g[2]; o.negRate = g[3];
            return o;
        }
    }

    // ===================================================================== minimal JSON reader
    static final class Json {
        final String s; int i;
        Json(String s) { this.s = s; }
        Object value() { ws(); Object v = read(); ws(); if (i != s.length()) throw new RuntimeException("trailing data"); return v; }
        void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
        Object read() {
            ws();
            if (i >= s.length()) throw new RuntimeException("unexpected end");
            char c = s.charAt(i);
            if (c == '{') {
                i++; Map<String, Object> m = new LinkedHashMap<>(); ws();
                if (peek('}')) { i++; return m; }
                while (true) {
                    ws(); String k = str(); ws(); expect(':'); m.put(k, read()); ws();
                    if (peek(',')) { i++; continue; }
                    expect('}'); return m;
                }
            }
            if (c == '[') {
                i++; List<Object> l = new ArrayList<>(); ws();
                if (peek(']')) { i++; return l; }
                while (true) { l.add(read()); ws(); if (peek(',')) { i++; continue; } expect(']'); return l; }
            }
            if (c == '"') return str();
            if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
            if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
            if (s.startsWith("null", i)) { i += 4; return null; }
            if (s.startsWith("NaN", i)) { i += 3; return Double.NaN; }
            if (s.startsWith("Infinity", i)) { i += 8; return Double.POSITIVE_INFINITY; }
            if (s.startsWith("-Infinity", i)) { i += 9; return Double.NEGATIVE_INFINITY; }
            int st = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            if (st == i) throw new RuntimeException("unexpected character at " + i);
            return Double.parseDouble(s.substring(st, i));
        }
        boolean peek(char c) { return i < s.length() && s.charAt(i) == c; }
        void expect(char c) { if (!peek(c)) throw new RuntimeException("expected '" + c + "' at " + i); i++; }
        String str() {
            expect('"'); StringBuilder b = new StringBuilder();
            while (i < s.length()) {
                char c = s.charAt(i++);
                if (c == '"') return b.toString();
                if (c == '\\') {
                    char e = s.charAt(i++);
                    switch (e) {
                        case 'n': b.append('\n'); break; case 't': b.append('\t'); break; case 'r': b.append('\r'); break;
                        case 'b': b.append('\b'); break; case 'f': b.append('\f'); break;
                        case 'u': b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; break;
                        default: b.append(e);
                    }
                } else b.append(c);
            }
            throw new RuntimeException("unterminated string");
        }
    }
}
