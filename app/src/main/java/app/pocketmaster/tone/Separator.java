package app.pocketmaster.tone;

import java.nio.FloatBuffer;
import java.util.Collections;
import java.util.concurrent.atomic.AtomicBoolean;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

/**
 * Splits a song into guitar and "everything else" with HT-Demucs 6-stem (Meta, MIT; ONNX export by
 * StemSplit, MIT, huggingface.co/StemSplitio/htdemucs-6s-onnx). Same chunking as the export's
 * reference infer.py: 7.8 s segments, 25 % overlap, linear cross-fade, overlap-add.
 */
public final class Separator implements AutoCloseable {
    public interface Progress { void at(int done, int total); }

    public static final int RATE = 44100, SEG = 343980, GUITAR = 4;
    public static final String[] STEMS = {"drums", "bass", "other", "vocals", "guitar", "piano"};

    private final OrtEnvironment env;
    private final OrtSession session;

    public Separator(String modelPath, int threads) throws Exception {
        env = OrtEnvironment.getEnvironment();
        OrtSession.SessionOptions so = new OrtSession.SessionOptions();
        // full graph optimisation of this model needs several GB of memory; without it ~1.1 GB is enough
        so.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.NO_OPT);
        so.setMemoryPatternOptimization(false);
        so.setCPUArenaAllocator(false);
        so.setIntraOpNumThreads(Math.max(1, threads));
        session = env.createSession(modelPath, so);
    }

    /** -> {guitar[2][n], rest[2][n]} for stereo 44.1 kHz audio. */
    public float[][][] separate(float[][] mix, Progress progress, AtomicBoolean cancel) throws Exception {
        int total = mix[0].length, overlap = SEG / 4, stride = SEG - overlap;
        int chunks = Math.max(1, (total + stride - 1) / stride);
        float[] window = new float[SEG];
        for (int i = 0; i < SEG; i++) window[i] = 1f;
        for (int i = 0; i < overlap; i++) { float f = overlap == 1 ? 1f : (float) i / (overlap - 1); window[i] = f; window[SEG - 1 - i] = f; }
        float[][] guitar = new float[2][total], rest = new float[2][total];
        float[] weight = new float[total];
        float[] in = new float[2 * SEG];
        for (int c = 0; c < chunks; c++) {
            if (cancel != null && cancel.get()) throw new InterruptedException("cancelled");
            int start = c * stride, end = Math.min(start + SEG, total), len = end - start;
            java.util.Arrays.fill(in, 0f);
            for (int ch = 0; ch < 2; ch++) System.arraycopy(mix[Math.min(ch, mix.length - 1)], start, in, ch * SEG, len);
            try (OnnxTensor t = OnnxTensor.createTensor(env, FloatBuffer.wrap(in), new long[]{1, 2, SEG});
                 OrtSession.Result res = session.run(Collections.singletonMap("mix", t))) {
                FloatBuffer out = ((OnnxTensor) res.get(0)).getFloatBuffer();     // [1, 6, 2, SEG]
                for (int s = 0; s < STEMS.length; s++) {
                    float[][] dst = s == GUITAR ? guitar : rest;
                    for (int ch = 0; ch < 2; ch++) {
                        int base = (s * 2 + ch) * SEG;
                        float[] d = dst[ch];
                        for (int i = 0; i < len; i++) d[start + i] += out.get(base + i) * window[i];
                    }
                }
            }
            for (int i = 0; i < len; i++) weight[start + i] += window[i];
            if (progress != null) progress.at(c + 1, chunks);
        }
        for (int i = 0; i < total; i++) {
            float w = Math.max(weight[i], 1e-8f);
            guitar[0][i] /= w; guitar[1][i] /= w; rest[0][i] /= w; rest[1][i] /= w;
        }
        return new float[][][]{guitar, rest};
    }

    @Override public void close() throws Exception { session.close(); }
}
