package com.phis.musicplay;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 曲库文件、路径边界校验、封面缩略图缓存、私有歌词与 .meta.json 边车存储。
 * 由 Bridge 门面委托调用，不直接暴露给 WebView。
 */
final class BridgeStorage {

    private static final int MAX_COVER_CACHE = 160;
    private static final int THUMB_MAX_DIM = 160;
    private static final int THUMB_JPEG_QUALITY = 80;
    private static final long MAX_TEXT_FILE_BYTES = 2L * 1024 * 1024;

    private final Activity act;
    private final SharedPreferences sp;
    private final LinkedHashMap<String, String> coverCache =
            new LinkedHashMap<String, String>(200, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > MAX_COVER_CACHE;
                }
            };

    /** 缓存已规范化的白名单根目录路径（在 setRootDir 时失效），避免每次桥调用重复 getCanonicalFile */
    private volatile List<String> cachedRootPaths = null;

    BridgeStorage(Activity act, SharedPreferences sp) {
        this.act = act;
        this.sp = sp;
    }

    void invalidateRootCache() {
        cachedRootPaths = null;
    }

    String listAudio() {
        return AudioStore.listJson(act);
    }

    int rescan() {
        try { return AudioStore.rescan(act); } catch (Exception e) { return 0; }
    }

    boolean mediaStoreOk() {
        try { return AudioStore.mediaStoreOk(); } catch (Exception e) { return false; }
    }

    void clearTagCache() {
        try { AudioStore.clearTagCache(act); } catch (Exception ignored) { }
        synchronized (coverCache) {
            coverCache.clear();
        }
        try {
            File td = thumbDir();
            File[] fs = td.listFiles();
            if (fs != null) {
                for (File f : fs) {
                    if (f.isFile()) f.delete();
                }
            }
        } catch (Exception ignored) { }
    }

    static List<String> allowedRootPathsForContext(Context ctx) {
        Set<String> set = new LinkedHashSet<String>();
        File pubMusic = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC);
        File extFiles = ctx != null ? ctx.getExternalFilesDir(null) : null;
        File[] roots = new File[]{
                AudioStore.rootDir(),
                pubMusic != null ? new File(pubMusic, "music-play") : null,
                pubMusic,
                extFiles != null ? new File(extFiles, "music") : null,
                extFiles != null ? new File(extFiles, "lyrics") : null,
        };
        for (File r : roots) {
            if (r == null) continue;
            try {
                set.add(PlaybackPathGuard.resolveCanonicalPath(r));
            } catch (Exception ignored) { }
        }
        return new ArrayList<String>(set);
    }

    private List<String> allowedRootPaths() {
        List<String> cached = cachedRootPaths;
        if (cached != null) return cached;
        List<String> list = allowedRootPathsForContext(act);
        cachedRootPaths = list;
        return list;
    }

    /**
     * 路径边界校验（P0-2）：只允许读写/删曲库白名单目录或 App 外部私有 music/lyrics 目录内的规范路径，
     * 符号链接逃逸到白名单外时拒绝。
     */
    boolean isInsideAllowedRoot(File f) {
        return PlaybackPathGuard.isInsideCanonicalRoots(f, allowedRootPaths());
    }

    /** 校验本地播放文件路径：必须是允许根目录内的常规文件，返回规范路径或 null */
    String resolveAllowedPlaybackFile(String path) {
        return PlaybackPathGuard.resolveAllowedPlaybackFile(path, allowedRootPaths());
    }

    /** 供 PlaybackService / PlayerEngine 复用的本地播放/封面路径校验 */
    static String resolveAllowedPlaybackFile(Context ctx, String path) {
        return PlaybackPathGuard.resolveAllowedPlaybackFile(path, allowedRootPathsForContext(ctx));
    }

    private static boolean isAllowedTextPath(String path) {
        if (path == null) return false;
        String low = path.toLowerCase(Locale.ROOT);
        return low.endsWith(".lrc") || low.endsWith(".meta.json");
    }

    String readText(String path) {
        try {
            if (!isAllowedTextPath(path)) return null;
            File f = new File(path);
            if (!isInsideAllowedRoot(f) || !f.isFile() || f.length() > MAX_TEXT_FILE_BYTES) return null;
            BufferedReader r = new BufferedReader(new InputStreamReader(new FileInputStream(f), "UTF-8"));
            try {
                StringBuilder sb = new StringBuilder();
                String line;
                boolean first = true;
                while ((line = r.readLine()) != null) {
                    if (first) {
                        first = false;
                        if (line.startsWith("\uFEFF")) line = line.substring(1);
                    }
                    sb.append(line).append('\n');
                }
                return sb.toString();
            } finally {
                try { r.close(); } catch (Exception ignored) { }
            }
        } catch (Exception e) {
            return null;
        }
    }

    /** 允许在白名单目录内原子写入 .lrc 或 .meta.json 边车文本 */
    boolean writeText(String path, String text) {
        if (path == null || text == null || !isAllowedTextPath(path)) return false;
        if (text.length() > MAX_TEXT_FILE_BYTES) return false;
        File tmp = null;
        FileOutputStream fos = null;
        try {
            File f = new File(path);
            if (!isInsideAllowedRoot(f)) return false;
            File parent = f.getParentFile();
            if (parent == null) return false;
            if (!parent.exists() && !parent.mkdirs()) return false;
            if (!isInsideAllowedRoot(parent)) return false;
            tmp = new File(parent, f.getName() + ".tmp");
            fos = new FileOutputStream(tmp);
            fos.write(text.getBytes("UTF-8"));
            fos.flush();
            fos.close();
            fos = null;
            if (tmp.renameTo(f)) {
                tmp = null;
                return true;
            }
            // FAT/FUSE 降级安全替换
            if (f.exists()) {
                File bak = new File(parent, f.getName() + ".bak." + System.nanoTime());
                if (f.renameTo(bak)) {
                    if (tmp.renameTo(f)) {
                        tmp = null;
                        try { bak.delete(); } catch (Exception ignored) { }
                        return true;
                    }
                    try { bak.renameTo(f); } catch (Exception ignored) { }
                }
            }
            return false;
        } catch (Exception e) {
            return false;
        } finally {
            if (fos != null) try { fos.close(); } catch (Exception ignored) { }
            if (tmp != null && tmp.exists()) try { tmp.delete(); } catch (Exception ignored) { }
        }
    }

    boolean lrcExists(String audioPath) {
        try {
            File f = new File(audioPath.replaceAll("\\.[^.]+$", "") + ".lrc");
            return isInsideAllowedRoot(f) && f.exists();
        } catch (Exception e) {
            return false;
        }
    }

    private File thumbDir() {
        File d = new File(act.getCacheDir(), "thumbs");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    private static String sha256Short(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] dig = md.digest(s.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder(32);
            for (int i = 0; i < 16 && i < dig.length; i++) {
                sb.append(String.format(Locale.US, "%02x", dig[i] & 0xFF));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(s.hashCode());
        }
    }

    private static byte[] readFileBytes(File f, int maxBytes) {
        FileInputStream fis = null;
        try {
            long len = f.length();
            if (len <= 0 || len > maxBytes) return null;
            byte[] buf = new byte[(int) len];
            fis = new FileInputStream(f);
            int read = 0;
            while (read < buf.length) {
                int n = fis.read(buf, read, buf.length - read);
                if (n <= 0) break;
                read += n;
            }
            if (read == buf.length) return buf;
            byte[] trimmed = new byte[read];
            System.arraycopy(buf, 0, trimmed, 0, read);
            return trimmed;
        } catch (Exception e) {
            return null;
        } finally {
            if (fis != null) try { fis.close(); } catch (Exception ignored) { }
        }
    }

    /** 将内嵌/边车封面缩放至 <= 160px JPEG（quality 80），显著降低内存与 JNI Base64 开销 */
    private static byte[] encodeThumbJpeg(byte[] raw) {
        if (raw == null || raw.length == 0) return null;
        Bitmap decoded = null;
        Bitmap scaled = null;
        try {
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(raw, 0, raw.length, opts);
            int w = opts.outWidth;
            int h = opts.outHeight;
            if (w <= 0 || h <= 0) return raw;
            int sample = 1;
            while ((w / (sample * 2)) >= THUMB_MAX_DIM && (h / (sample * 2)) >= THUMB_MAX_DIM) {
                sample *= 2;
            }
            opts.inJustDecodeBounds = false;
            opts.inSampleSize = sample;
            opts.inPreferredConfig = Bitmap.Config.RGB_565;
            decoded = BitmapFactory.decodeByteArray(raw, 0, raw.length, opts);
            if (decoded == null) return raw;
            int dw = decoded.getWidth();
            int dh = decoded.getHeight();
            Bitmap outBmp = decoded;
            if (dw > THUMB_MAX_DIM || dh > THUMB_MAX_DIM) {
                float ratio = Math.min((float) THUMB_MAX_DIM / dw, (float) THUMB_MAX_DIM / dh);
                int nw = Math.max(1, Math.round(dw * ratio));
                int nh = Math.max(1, Math.round(dh * ratio));
                scaled = Bitmap.createScaledBitmap(decoded, nw, nh, true);
                outBmp = scaled;
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream(8192);
            if (!outBmp.compress(Bitmap.CompressFormat.JPEG, THUMB_JPEG_QUALITY, bos)) {
                return raw;
            }
            return bos.toByteArray();
        } catch (Throwable t) {
            return raw;
        } finally {
            if (scaled != null && scaled != decoded) try { scaled.recycle(); } catch (Throwable ignored) { }
            if (decoded != null) try { decoded.recycle(); } catch (Throwable ignored) { }
        }
    }

    String cover(String path) {
        if (path == null) return "";
        synchronized (coverCache) {
            if (coverCache.containsKey(path)) return coverCache.get(path);
        }
        File audioFile = new File(path);
        try {
            if (!isInsideAllowedRoot(audioFile) || !audioFile.isFile()) return "";
        } catch (Exception e) {
            return "";
        }
        File sideJpg = new File(path.replaceAll("\\.[^.]+$", "") + ".jpg");
        long sideMtime = (sideJpg.isFile() && isInsideAllowedRoot(sideJpg)) ? sideJpg.lastModified() : 0L;
        String keyStr = path + "|" + audioFile.length() + "|" + audioFile.lastModified() + "|" + sideMtime;
        File thumbFile = new File(thumbDir(), sha256Short(keyStr) + ".jpg");

        // ① 命中磁盘缩略图缓存
        if (thumbFile.isFile() && thumbFile.length() > 0 && thumbFile.length() < 512 * 1024) {
            byte[] cachedBytes = readFileBytes(thumbFile, 512 * 1024);
            if (cachedBytes != null && cachedBytes.length > 0) {
                String out = "data:image/jpeg;base64," + Base64.encodeToString(cachedBytes, Base64.NO_WRAP);
                synchronized (coverCache) {
                    coverCache.put(path, out);
                }
                return out;
            }
        }

        // ② 解码内嵌封面或边车 .jpg，缩略为 <=160px JPEG 后写盘缓存
        byte[] rawPic = null;
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(path);
            byte[] pic = mmr.getEmbeddedPicture();
            if (pic != null && pic.length > 0) rawPic = pic;
        } catch (Exception ignored) {
        } finally {
            try { mmr.release(); } catch (Exception ignored) { }
        }
        if (rawPic == null && sideMtime > 0 && sideJpg.length() > 0 && sideJpg.length() < 10 * 1024 * 1024) {
            rawPic = readFileBytes(sideJpg, 10 * 1024 * 1024);
        }

        String out = "";
        if (rawPic != null && rawPic.length > 0) {
            byte[] thumbBytes = encodeThumbJpeg(rawPic);
            if (thumbBytes != null && thumbBytes.length > 0) {
                File tmpThumb = new File(thumbFile.getParentFile(), thumbFile.getName() + ".tmp");
                FileOutputStream fos = null;
                try {
                    fos = new FileOutputStream(tmpThumb);
                    fos.write(thumbBytes);
                    fos.flush();
                    fos.close();
                    fos = null;
                    if (!tmpThumb.renameTo(thumbFile)) {
                        tmpThumb.delete();
                    }
                } catch (Exception ignored) {
                    if (fos != null) try { fos.close(); } catch (Exception ignored2) { }
                    try { tmpThumb.delete(); } catch (Exception ignored2) { }
                }
                out = "data:image/jpeg;base64," + Base64.encodeToString(thumbBytes, Base64.NO_WRAP);
            }
        }
        synchronized (coverCache) {
            coverCache.put(path, out);
        }
        return out;
    }

    boolean saveLyric(String audioPath, String text) {
        try {
            File dir = new File(act.getExternalFilesDir(null), "lyrics");
            if (!dir.exists()) dir.mkdirs();
            String key = Integer.toHexString(audioPath.hashCode());
            File f = new File(dir, key + ".lrc");
            FileOutputStream fo = new FileOutputStream(f);
            try {
                fo.write(text.getBytes("UTF-8"));
            } finally {
                try { fo.close(); } catch (Exception ignored) { }
            }
            sp.edit().putString("lrcpath:" + f.getName(), audioPath).apply();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    String loadLyricByBase(String audioPath) {
        try {
            File dir = new File(act.getExternalFilesDir(null), "lyrics");
            if (!dir.exists()) return null;
            String base = audioPath.substring(audioPath.lastIndexOf('/') + 1).replaceAll("\\.[^.]+$", "");
            File[] files = dir.listFiles();
            if (files == null) return null;
            for (File f : files) {
                String saved = sp.getString("lrcpath:" + f.getName(), "");
                if (saved.isEmpty()) continue;
                String sb = saved.substring(saved.lastIndexOf('/') + 1).replaceAll("\\.[^.]+$", "");
                if (sb.equals(base)) return readText(f.getAbsolutePath());
            }
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    String loadLyric(String audioPath) {
        try {
            File dir = new File(act.getExternalFilesDir(null), "lyrics");
            String key = Integer.toHexString(audioPath.hashCode());
            File f = new File(dir, key + ".lrc");
            if (!f.exists()) return null;
            return readText(f.getAbsolutePath());
        } catch (Exception e) {
            return null;
        }
    }

    /** 清理 App 私有目录中与该曲目关联的缓存歌词（绝不触碰公共曲库目录） */
    boolean deletePrivateLyric(String audioPath) {
        if (audioPath == null || audioPath.isEmpty()) return false;
        try {
            File dir = new File(act.getExternalFilesDir(null), "lyrics");
            if (!dir.exists()) return true;
            String key = Integer.toHexString(audioPath.hashCode());
            SharedPreferences.Editor ed = sp.edit();
            File exact = new File(dir, key + ".lrc");
            if (exact.exists()) exact.delete();
            ed.remove("lrcpath:" + exact.getName());

            int slash = audioPath.lastIndexOf('/');
            String fileName = slash >= 0 ? audioPath.substring(slash + 1) : audioPath;
            String base = fileName.replaceAll("\\.[^.]+$", "");
            File[] files = dir.listFiles();
            if (files != null && !base.isEmpty()) {
                for (File f : files) {
                    String saved = sp.getString("lrcpath:" + f.getName(), "");
                    if (saved.isEmpty()) continue;
                    int sSlash = saved.lastIndexOf('/');
                    String sf = sSlash >= 0 ? saved.substring(sSlash + 1) : saved;
                    String sb = sf.replaceAll("\\.[^.]+$", "");
                    if (sb.equals(base)) {
                        f.delete();
                        ed.remove("lrcpath:" + f.getName());
                    }
                }
            }
            ed.apply();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static final class AudioCount {
        int n;
        boolean listable;
    }

    private static AudioCount countAudio(File d) {
        AudioCount r = new AudioCount();
        try {
            File[] fs = d.listFiles();
            if (fs == null) return r;
            r.listable = true;
            for (File f : fs) {
                String n = f.getName().toLowerCase(Locale.ROOT);
                if (n.endsWith(".mp3") || n.endsWith(".flac") || n.endsWith(".m4a")
                        || n.endsWith(".wav") || n.endsWith(".ogg") || n.endsWith(".aac")
                        || n.endsWith(".opus")) {
                    r.n++;
                }
            }
        } catch (Exception ignored) { }
        return r;
    }

    String storageInfo() {
        JSONObject o = new JSONObject();
        try {
            File pub = AudioStore.rootDir();
            File pri = AudioStore.privateDir(act);
            o.put("public", pub.getAbsolutePath());
            o.put("publicExists", pub.exists());
            o.put("publicPick", AudioStore.pickWritableDir(act).getAbsolutePath());
            o.put("private", pri.getAbsolutePath());
            o.put("privateExists", pri.exists());
            AudioCount c1 = countAudio(pub);
            AudioCount c2 = countAudio(pri);
            o.put("publicAudio", c1.n);
            o.put("privateAudio", c2.n);
            o.put("publicListable", c1.listable);
            o.put("privateListable", c2.listable);
            o.put("allFiles", hasAllFiles());
            o.put("sdk", Build.VERSION.SDK_INT);
        } catch (Exception e) {
            try { o.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) { }
        }
        return o.toString();
    }

    boolean hasAllFiles() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                return Environment.isExternalStorageManager();
            }
            return true;
        } catch (Throwable t) {
            return true;
        }
    }

    boolean openAllFilesSettings() {
        try {
            if (Build.VERSION.SDK_INT < 30) return false;
            Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
            i.setData(Uri.parse("package:" + act.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            act.startActivity(i);
            return true;
        } catch (Exception e) {
            try {
                Intent i2 = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                i2.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                act.startActivity(i2);
                return true;
            } catch (Exception e2) {
                return false;
            }
        }
    }

    String removeFile(String path) {
        JSONObject o = new JSONObject();
        try {
            File f = new File(path);
            if (!isInsideAllowedRoot(f)) {
                o.put("ok", false);
                o.put("reason", "路径不在曲库目录内");
                return o.toString();
            }
            String lower = path.toLowerCase(Locale.ROOT);
            boolean isAudio = lower.endsWith(".mp3") || lower.endsWith(".flac") || lower.endsWith(".m4a")
                    || lower.endsWith(".wav") || lower.endsWith(".ogg") || lower.endsWith(".aac")
                    || lower.endsWith(".opus") || lower.endsWith(".wma") || lower.endsWith(".ape");
            if (!isAudio) {
                o.put("ok", false);
                o.put("reason", "只允许删除曲库中的音频文件");
                return o.toString();
            }
            boolean existed = f.exists();
            boolean ok = existed ? f.delete() : true;
            if (ok) {
                synchronized (coverCache) {
                    coverCache.remove(path);
                }
                String base = path.replaceAll("\\.[^.]+$", "");
                File lrc = new File(base + ".lrc");
                if (lrc.exists() && isInsideAllowedRoot(lrc)) lrc.delete();
                File meta = new File(base + ".meta.json");
                if (meta.exists() && isInsideAllowedRoot(meta)) meta.delete();
                try {
                    act.getContentResolver().delete(
                            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                            MediaStore.MediaColumns.DATA + "=?",
                            new String[]{path});
                } catch (Throwable t) {
                    Diag.write("bridge", "MediaStore 删除失败（文件已删，索引可能残留）: " + t);
                }
                MediaScannerConnection.scanFile(act, new String[]{path}, null, null);
            }
            o.put("ok", ok);
            if (!ok) {
                boolean need = !hasAllFiles();
                o.put("needPerm", need);
                o.put("reason", need ? "需要「所有文件访问权限」" : "文件删不掉（可能被其他程序占用）");
            }
            return o.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"reason\":\"删除异常\"}";
        }
    }

    int bitrate(String path) {
        if (path == null || !isInsideAllowedRoot(new File(path))) return 0;
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(path);
            String v = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE);
            return v == null ? 0 : Math.round(Integer.parseInt(v) / 1000f);
        } catch (Exception e) {
            return 0;
        } finally {
            try { mmr.release(); } catch (Exception ignored) { }
        }
    }

    String rootDir() {
        return AudioStore.rootDir().getAbsolutePath();
    }

    String setRootDir(String pathOrSub) {
        try {
            if (AudioStore.setCustomRootDir(act, pathOrSub)) {
                sp.edit().putString("custom_root_dir", pathOrSub == null ? "" : pathOrSub.trim()).apply();
                invalidateRootCache();
            }
        } catch (Exception ignored) { }
        return AudioStore.rootDir().getAbsolutePath();
    }

    boolean mkdir(String name) {
        try {
            if (name == null || name.trim().isEmpty()) return false;
            String safe = name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
            if (safe.isEmpty() || ".".equals(safe) || "..".equals(safe)) return false;
            File d = new File(AudioStore.rootDir(), safe);
            if (!isInsideAllowedRoot(d)) return false;
            return d.exists() || d.mkdirs();
        } catch (Exception e) {
            return false;
        }
    }
}
