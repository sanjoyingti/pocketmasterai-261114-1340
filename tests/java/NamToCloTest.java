import app.pocketmaster.tone.NamToClo;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.nio.file.Paths;

/** Compares the Java converter with the reference outputs (native Rust generator, via PocketCake's tests). */
public class NamToCloTest {
    static float[] f32(String path) throws Exception {
        ByteBuffer b = ByteBuffer.wrap(Files.readAllBytes(Paths.get(path))).order(ByteOrder.LITTLE_ENDIAN);
        float[] out = new float[b.remaining() / 4];
        for (int i = 0; i < out.length; i++) out[i] = b.getFloat();
        return out;
    }
    public static void main(String[] a) throws Exception {
        String dir = a[0], diPath = a[1];
        float[] di = f32(diPath);
        boolean allOk = true;
        for (String name : new String[]{"ref_input", "synthetic_tiles"}) {
            String json = new String(Files.readAllBytes(Paths.get(dir, name + ".nam")), "UTF-8");
            float[] g = f32(Paths.get(dir, name + "_golden.bin").toString());
            long t = System.nanoTime();
            NamToClo.Result r = NamToClo.convert(json, di, null, null);
            double sec = (System.nanoTime() - t) / 1e9;
            double dA = 0, dB = 0, dG = 0;
            for (int i = 0; i < 128; i++) dA = Math.max(dA, Math.abs(r.arrayA[i] - g[i]));
            for (int i = 0; i < 2048; i++) dB = Math.max(dB, Math.abs(r.arrayB[i] - g[128 + i]));
            for (int i = 0; i < 4; i++) dG = Math.max(dG, Math.abs(r.gains[i] - g[2176 + i]));
            boolean ok = dA < 1e-4 && dB < 1e-4 && dG < 1e-4;
            allOk &= ok;
            System.out.printf("%s: %s  diffA=%.3g diffB=%.3g diffGains=%.3g  (%.1fs) gains=[%.5f %.5f %.5f %.5f] golden=[%.5f %.5f %.5f %.5f]%n",
                name, ok ? "MATCH" : "DIFFERENT", dA, dB, dG, sec, r.gains[0], r.gains[1], r.gains[2], r.gains[3], g[2176], g[2177], g[2178], g[2179]);
        }
        // rejected formats
        for (String bad : new String[]{"{}", "not json", "{\"architecture\":\"LSTM\",\"config\":{},\"weights\":[]}",
                "{\"architecture\":\"WaveNet\",\"config\":{\"layers\":[{\"input_size\":1,\"condition_size\":1,\"channels\":2,\"dilations\":[1],\"kernel_size\":3,\"head_size\":1,\"gated\":true}]},\"weights\":[1]}"}) {
            try { NamToClo.convert(bad, di, null, null); System.out.println("NOT REJECTED: " + bad); allOk = false; }
            catch (Exception e) { System.out.println("rejected ok: " + e.getMessage()); }
        }
        System.out.println(allOk ? "ALL OK" : "FAILED");
        System.exit(allOk ? 0 : 1);
    }
}
