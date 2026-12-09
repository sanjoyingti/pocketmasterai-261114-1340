package app.pocketmaster.tone;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * In-app updates: download a new APK, check it really is this app (same package, same signing key,
 * newer version), then hand it to Android's package installer, which asks the user to confirm.
 */
final class Updater {
    static final String ACTION_STATUS = "app.pocketmaster.tone.INSTALL_STATUS";
    interface Progress { void at(long done, long total); }

    private final Activity act;
    Updater(Activity act) { this.act = act; }

    File apkFile() { File d = new File(act.getCacheDir(), "update"); d.mkdirs(); return new File(d, "update.apk"); }

    /** Download to the cache. Follows GitHub's redirect to its file host. -> version name in the file */
    String download(String url, long expectedSize, Progress p, AtomicBoolean cancel) throws Exception {
        if (!url.startsWith("https://")) throw new IOException("updates must come over https");
        File out = apkFile(), part = new File(out.getPath() + ".part");
        String next = url;
        HttpURLConnection c = null;
        for (int hop = 0; hop < 5; hop++) {
            c = (HttpURLConnection) new URL(next).openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(20000); c.setReadTimeout(60000);
            c.setRequestProperty("Accept", "application/octet-stream");
            c.setRequestProperty("User-Agent", "PocketMasterToneAI");
            int code = c.getResponseCode();
            if (code >= 300 && code < 400) {
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc == null || !loc.startsWith("https://")) throw new IOException("bad redirect");
                next = loc; continue;
            }
            if (code != 200) { c.disconnect(); throw new IOException("download failed (" + code + ")"); }
            break;
        }
        long total = c.getContentLengthLong() > 0 ? c.getContentLengthLong() : expectedSize;
        long done = 0, last = 0;
        try (InputStream in = c.getInputStream(); OutputStream o = new BufferedOutputStream(new FileOutputStream(part))) {
            byte[] buf = new byte[1 << 16]; int n;
            while ((n = in.read(buf)) > 0) {
                if (cancel.get()) throw new InterruptedException("cancelled");
                o.write(buf, 0, n); done += n;
                if (done - last > 256 * 1024) { last = done; p.at(done, total); }
            }
        } finally { c.disconnect(); }
        p.at(done, total);
        if (expectedSize > 0 && done != expectedSize) { part.delete(); throw new IOException("the download was incomplete; try again"); }
        if (out.exists()) out.delete();
        if (!part.renameTo(out)) throw new IOException("could not save the update");
        return verify(out);
    }

    /** Same package, same signing certificate, higher version code. -> its version name. */
    @SuppressWarnings("deprecation")
    String verify(File apk) throws Exception {
        PackageManager pm = act.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo neu = pm.getPackageArchiveInfo(apk.getPath(), flags);
        PackageInfo cur = pm.getPackageInfo(act.getPackageName(), flags);
        if (neu == null) { apk.delete(); throw new IOException("the downloaded file is not a valid app"); }
        if (!act.getPackageName().equals(neu.packageName)) { apk.delete(); throw new IOException("the download is a different app"); }
        long nv = Build.VERSION.SDK_INT >= 28 ? neu.getLongVersionCode() : neu.versionCode;
        long cv = Build.VERSION.SDK_INT >= 28 ? cur.getLongVersionCode() : cur.versionCode;
        if (nv <= cv) { apk.delete(); throw new IOException("the download is not newer than this version"); }
        if (!Arrays.equals(certs(neu), certs(cur))) { apk.delete(); throw new IOException("the download is not signed like this app, so it was not installed"); }
        return neu.versionName;
    }

    @SuppressWarnings("deprecation")
    private static byte[] certs(PackageInfo pi) {
        Signature[] s;
        if (Build.VERSION.SDK_INT >= 28 && pi.signingInfo != null) s = pi.signingInfo.getApkContentsSigners();
        else s = pi.signatures;
        if (s == null || s.length == 0) return new byte[0];
        return s[0].toByteArray();
    }

    boolean canInstall() { return Build.VERSION.SDK_INT < 26 || act.getPackageManager().canRequestPackageInstalls(); }

    void openInstallPermission() {
        act.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + act.getPackageName())));
    }

    /** Give the verified APK to the system installer; the result comes back to the activity as ACTION_STATUS. */
    void install() throws Exception {
        File apk = apkFile();
        if (!apk.exists()) throw new IOException("download the update first");
        verify(apk);
        PackageInstaller pi = act.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(act.getPackageName());
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        int id = pi.createSession(params);
        try (PackageInstaller.Session s = pi.openSession(id)) {
            try (OutputStream o = s.openWrite("update.apk", 0, apk.length()); InputStream in = new FileInputStream(apk)) {
                byte[] buf = new byte[1 << 16]; int n;
                while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
                s.fsync(o);
            }
            Intent i = new Intent(act, MainActivity.class).setAction(ACTION_STATUS);
            int f = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent pend = PendingIntent.getActivity(act, 7, i, f);
            s.commit(pend.getIntentSender());
        }
    }

    void cleanup() { File f = apkFile(); if (f.exists()) f.delete(); }
}
