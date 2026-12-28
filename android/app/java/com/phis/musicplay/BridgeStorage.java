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
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 曲库文件、路径边界校验、封面缩略图缓存、私有歌词与 .meta.json 边车存储。
 * 由 Bridge 门面委托调用，不直接暴露给 WebView。
 */
final class BridgeStorage {

    private static final int MAX_COVER_CACHE = 160;
    private static final int THUMB_MAX_DIM = 160;
    private static final int THUMB_JPEG_QUALITY = 80;
    private static final long MAX_TEXT_FILE_BYTES = 2L * 1024 * 1024;
    private static final int COVER_WORKER_THREADS = 2;
    private static final int COVER_QUEUE_CAPACITY = 32;

    private final Activity act;
    private final SharedPreferences sp;
    private final BridgeNet.JsEval js;
    private final ExecutorService coverPool;
    private volatile boolean closed = false;
    private final ExecutorService scanPool;
    private final ExecutorService ioPool;
    private final Object listScanLock = new Object();
    private boolean listScanRunning = false;
    private final List<String> pendingListReqIds = new ArrayList<String>();
    private final Object storageInfoLock = new Object();
    private boolean storageInfoRunning = false;
    private final List<String> pendingStorageInfoReqIds = new ArrayList<String>();
    private final LinkedHashMap<String, String> coverCache =
            new LinkedHashMap<String, String>(200, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > MAX_COVER_CACHE;
                }
            };

    /** 缓存已规范化的白名单根目录路径（在 setRootDir 时失效），避免每次桥调用重复 getCanonicalFile */
    private volatile List<String> cachedRootPaths = null;
    private static volatile String cachedStaticRootsKey = null;
    private static volatile List<String> cachedStaticRoots = null;

    /** 私有歌词按去扩展名基名建立的懒加载内存索引：base -> Set<lrc文件名> */
    private final Object lyricIndexLock = new Object();
    private Map<String, Set<String>> lyricBaseIndex = null;

    BridgeStorage(Activity act, SharedPreferences sp, BridgeNet.JsEval js) {
        this.act = act;
        this.sp = sp;
        this.js = js;
        this.coverPool = new ThreadPoolExecutor(
                COVER_WORKER_THREADS,
                COVER_WORKER_THREADS,
                0L,
                TimeUnit.MILLISECONDS,
                new LinkedBlockingQueue<Runnable>(COVER_QUEUE_CAPACITY),
                namedDaemonFactory("mp-cover-")
        );
        this.scanPool = Executors.newSingleThreadExecutor(namedDaemonFactory("mp-scan-"));
        this.ioPool = Executors.newFixedThreadPool(2, namedDaemonFactory("mp-io-"));
    }

    private static ThreadFactory namedDaemonFactory(final String prefix) {
        final AtomicInteger seq = new AtomicInteger(1);
        return new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, prefix + seq.getAndIncrement());
                t.setDaemon(true);
                return t;
            }
        };
    }

    void shutdown() {
        closed = true;
        try { coverPool.shutdownNow(); } catch (Throwable ignored) { }
        try { scanPool.shutdownNow(); } catch (Throwable ignored) { }
        try { ioPool.shutdownNow(); } catch (Throwable ignored) { }
    }

    void invalidateRootCache() {
        cachedRootPaths = null;
        cachedStaticRootsKey = null;
        cachedStaticRoots = null;
    }

    String listAudio() {
        return AudioStore.listJson(act);
    }

    void listAudioAsync(final String reqId) {
        final String safeReqId = reqId == null ? "" : reqId;
        synchronized (listScanLock) {
            pendingListReqIds.add(safeReqId);
            if (listScanRunning) return;
            listScanRunning = true;
        }
        try {
            scanPool.execute(new Runnable() {
                @Override
                public void run() {
                    boolean ok = false;
                    String payloadOrErr;
                    try {
                        payloadOrErr = AudioStore.listJson(act);
                        ok = true;
                    } catch (Throwable t) {
                        payloadOrErr = t.getMessage() != null ? t.getMessage() : String.valueOf(t);
                    }
                    List<String> reqIds;
                    synchronized (listScanLock) {
                        reqIds = new ArrayList<String>(pendingListReqIds);
                        pendingListReqIds.clear();
                        listScanRunning = false;
                    }
                    if (js != null) {
                        String quotedPayload = BridgeNet.jsStr(payloadOrErr);
                        String okStr = ok ? "true" : "false";
                        for (String id : reqIds) {
                            js.eval("window.__onListAudioResp&&window.__onListAudioResp("
                                    + BridgeNet.jsStr(id) + "," + okStr + "," + quotedPayload + ")");
                        }
                    }
                }
            });
        } catch (Throwable t) {
            List<String> reqIds;
            synchronized (listScanLock) {
                reqIds = new ArrayList<String>(pendingListReqIds);
                pendingListReqIds.clear();
                listScanRunning = false;
            }
            if (js != null) {
                String err = BridgeNet.jsStr(t.getMessage() != null ? t.getMessage() : String.valueOf(t));
                for (String id : reqIds) {
                    js.eval("window.__onListAudioResp&&window.__onListAudioResp("
                            + BridgeNet.jsStr(id) + ",false," + err + ")");
                }
            }
        }
    }

    void storageInfoAsync(final String reqId) {
        final String safeReqId = reqId == null ? "" : reqId;
        synchronized (storageInfoLock) {
            pendingStorageInfoReqIds.add(safeReqId);
            if (storageInfoRunning) return;
            storageInfoRunning = true;
        }
        try {
            scanPool.execute(new Runnable() {
                @Override
                public void run() {
                    boolean ok = false;
                    String payloadOrErr;
                    try {
                        payloadOrErr = storageInfo();
                        ok = true;
                    } catch (Throwable t) {
                        payloadOrErr = t.getMessage() != null ? t.getMessage() : String.valueOf(t);
                    }
                    List<String> reqIds;
                    synchronized (storageInfoLock) {
                        reqIds = new ArrayList<String>(pendingStorageInfoReqIds);
                        pendingStorageInfoReqIds.clear();
                        storageInfoRunning = false;
                    }
                    if (js != null) {
                        String quotedPayload = BridgeNet.jsStr(payloadOrErr);
                        String okStr = ok ? "true" : "false";
                        for (String id : reqIds) {
                            js.eval("window.__onStorageInfoResp&&window.__onStorageInfoResp("
                                    + BridgeNet.jsStr(id) + "," + okStr + "," + quotedPayload + ")");
                        }
                    }
                }
            });
        } catch (Throwable t) {
            List<String> reqIds;
            synchronized (storageInfoLock) {
                reqIds = new ArrayList<String>(pendingStorageInfoReqIds);
                pendingStorageInfoReqIds.clear();
                storageInfoRunning = false;
            }
            if (js != null) {
                String err = BridgeNet.jsStr(t.getMessage() != null ? t.getMessage() : String.valueOf(t));
                for (String id : reqIds) {
                    js.eval("window.__onStorageInfoResp&&window.__onStorageInfoResp("
                            + BridgeNet.jsStr(id) + ",false," + err + ")");
                }
            }
        }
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
        File extFiles = ctx != null ? ctx.getExternalFilesDir(null) : null;
        File rootDir = AudioStore.rootDir();
        String key = (rootDir != null ? rootDir.getAbsolutePath() : "") + "|"
                + (extFiles != null ? extFiles.getAbsolutePath() : "");
        List<String> cached = cachedStaticRoots;
        if (cached != null && key.equals(cachedStaticRootsKey)) {
            return cached;
        }
        Set<String> set = new LinkedHashSet<String>();
        File pubMusic = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC);
        File[] roots = new File[]{
                rootDir,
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
        List<String> out = new ArrayList<String>(set);
        cachedStaticRoots = out;
        cachedStaticRootsKey = key;
        return out;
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
                File tmpThumb = new File(
                        thumbFile.getParentFile(),
                        thumbFile.getName() + "." + Thread.currentThread().getId() + "." + System.nanoTime() + ".tmp"
                );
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

    void coverAsync(final String reqId, final String path) {
        final String safeReqId = reqId == null ? "" : reqId;
        if (closed || js == null) return;
        try {
            coverPool.execute(new Runnable() {
                @Override
                public void run() {
                    if (closed) return;
                    String dataUri = "";
                    try {
                        dataUri = cover(path);
                        if (dataUri == null) dataUri = "";
                    } catch (Throwable ignored) {
                        dataUri = "";
                    }
                    if (closed) return;
                    js.eval("window.__onCoverResp&&window.__onCoverResp("
                            + BridgeNet.jsStr(safeReqId) + ","
                            + BridgeNet.jsStr(dataUri) + ")");
                }
            });
        } catch (Exception e) {
            if (!closed) {
                js.eval("window.__onCoverResp&&window.__onCoverResp("
                        + BridgeNet.jsStr(safeReqId) + ",\"\")");
            }
        }
    }

    private static String extractLyricBase(String audioPath) {
        if (audioPath == null || audioPath.isEmpty()) return "";
        int slash = audioPath.lastIndexOf('/');
        String fileName = slash >= 0 ? audioPath.substring(slash + 1) : audioPath;
        return fileName.replaceAll("\\.[^.]+$", "");
    }

    private Map<String, Set<String>> ensureLyricBaseIndexLocked() {
        if (lyricBaseIndex != null) return lyricBaseIndex;
        Map<String, Set<String>> index = new HashMap<String, Set<String>>();
        try {
            Map<String, ?> all = sp != null ? sp.getAll() : null;
            if (all != null) {
                for (Map.Entry<String, ?> entry : all.entrySet()) {
                    String k = entry.getKey();
                    Object v = entry.getValue();
                    if (k == null || !k.startsWith("lrcpath:") || !(v instanceof String)) continue;
                    String fileName = k.substring("lrcpath:".length());
                    String saved = (String) v;
                    if (fileName.isEmpty() || saved.isEmpty()) continue;
                    String sb = extractLyricBase(saved);
                    if (sb.isEmpty()) continue;
                    Set<String> set = index.get(sb);
                    if (set == null) {
                        set = new LinkedHashSet<String>();
                        index.put(sb, set);
                    }
                    set.add(fileName);
                }
            }
        } catch (Exception ignored) { }
        lyricBaseIndex = index;
        return index;
    }

    private void indexRemoveFileLocked(String base, String fileName) {
        if (lyricBaseIndex == null || base == null || base.isEmpty() || fileName == null || fileName.isEmpty()) return;
        Set<String> set = lyricBaseIndex.get(base);
        if (set != null) {
            set.remove(fileName);
            if (set.isEmpty()) lyricBaseIndex.remove(base);
        }
    }

    private void indexPutFileLocked(String base, String fileName) {
        if (lyricBaseIndex == null || base == null || base.isEmpty() || fileName == null || fileName.isEmpty()) return;
        Set<String> set = lyricBaseIndex.get(base);
        if (set == null) {
            set = new LinkedHashSet<String>();
            lyricBaseIndex.put(base, set);
        }
        set.add(fileName);
    }

    boolean saveLyric(String audioPath, String text) {
        try {
            File dir = new File(act.getExternalFilesDir(null), "lyrics");
            if (!dir.exists()) dir.mkdirs();
            String key = Integer.toHexString(audioPath.hashCode());
            File f = new File(dir, key + ".lrc");
            String fileName = f.getName();
            String prevSaved = sp.getString("lrcpath:" + fileName, "");
            FileOutputStream fo = new FileOutputStream(f);
            try {
                fo.write(text.getBytes("UTF-8"));
            } finally {
                try { fo.close(); } catch (Exception ignored) { }
            }
            sp.edit().putString("lrcpath:" + fileName, audioPath).apply();
            synchronized (lyricIndexLock) {
                if (lyricBaseIndex != null) {
                    if (prevSaved != null && !prevSaved.isEmpty()) {
                        String oldBase = extractLyricBase(prevSaved);
                        indexRemoveFileLocked(oldBase, fileName);
                    }
                    indexPutFileLocked(extractLyricBase(audioPath), fileName);
                }
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    String loadLyricByBase(String audioPath) {
        if (audioPath == null || audioPath.isEmpty()) return null;
        try {
            File dir = new File(act.getExternalFilesDir(null), "lyrics");
            if (!dir.exists()) return null;
            String base = extractLyricBase(audioPath);
            if (base.isEmpty()) return null;
            List<String> candidates;
            synchronized (lyricIndexLock) {
                Map<String, Set<String>> index = ensureLyricBaseIndexLocked();
                Set<String> set = index.get(base);
                if (set == null || set.isEmpty()) return null;
                candidates = new ArrayList<String>(set);
            }
            for (String fileName : candidates) {
                File f = new File(dir, fileName);
                if (f.isFile()) {
                    String txt = readText(f.getAbsolutePath());
                    if (txt != null) return txt;
                } else if (!f.exists()) {
                    synchronized (lyricIndexLock) {
                        indexRemoveFileLocked(base, fileName);
                    }
                }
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
            String exactName = exact.getName();
            String exactPrev = sp.getString("lrcpath:" + exactName, "");
            if (exact.exists()) exact.delete();
            ed.remove("lrcpath:" + exactName);

            String base = extractLyricBase(audioPath);
            List<String> toDelete = null;
            synchronized (lyricIndexLock) {
                Map<String, Set<String>> index = ensureLyricBaseIndexLocked();
                if (exactPrev != null && !exactPrev.isEmpty()) {
                    indexRemoveFileLocked(extractLyricBase(exactPrev), exactName);
                }
                if (!base.isEmpty()) {
                    Set<String> matched = index.remove(base);
                    if (matched != null && !matched.isEmpty()) {
                        toDelete = new ArrayList<String>(matched);
                    }
                }
            }
            if (toDelete != null) {
                for (String fileName : toDelete) {
                    if (exactName.equals(fileName)) continue;
                    File f = new File(dir, fileName);
                    if (f.exists()) f.delete();
                    ed.remove("lrcpath:" + fileName);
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

    private static void countAudioRecursive(File d, AudioCount r, Set<String> visitedCanonDirs, int depth) {
        if (d == null || depth > 3) return;
        String canon;
        try {
            canon = d.getCanonicalPath();
        } catch (Exception e) {
            canon = d.getAbsolutePath();
        }
        if (!visitedCanonDirs.add(canon)) return;
        try {
            File[] fs = d.listFiles();
            if (fs == null) return;
            if (depth == 0) r.listable = true;
            for (File f : fs) {
                if (f.isDirectory()) {
                    countAudioRecursive(f, r, visitedCanonDirs, depth + 1);
                } else if (AudioStore.isAudio(f.getName()) && f.length() > 0) {
                    r.n++;
                }
            }
        } catch (Exception ignored) { }
    }

    private static AudioCount countAudio(File d, Set<String> visitedCanonDirs) {
        AudioCount r = new AudioCount();
        countAudioRecursive(d, r, visitedCanonDirs, 0);
        return r;
    }

    String storageInfo() {
        JSONObject o = new JSONObject();
        try {
            File pub = AudioStore.rootDir();
            File pubMusic = AudioStore.publicMusicDir();
            File pri = AudioStore.privateDir(act);
            o.put("public", pub.getAbsolutePath());
            o.put("publicExists", pub.exists());
            o.put("publicPick", (pub.exists() && pub.canWrite() ? pub : pri).getAbsolutePath());
            o.put("private", pri.getAbsolutePath());
            o.put("privateExists", pri.exists());

            List<File> roots = AudioStore.deduplicateRoots(pub, pubMusic, pri);
            File priCanon;
            try {
                priCanon = pri.getCanonicalFile();
            } catch (Exception e) {
                priCanon = pri.getAbsoluteFile();
            }
            Set<String> visitedCanonDirs = new HashSet<String>();
            int publicAudio = 0;
            int privateAudio = 0;
            boolean publicListable = false;
            boolean privateListable = false;
            for (File root : roots) {
                AudioCount c = countAudio(root, visitedCanonDirs);
                if (AudioStore.isSameOrChild(root, priCanon)) {
                    privateAudio += c.n;
                    if (c.listable) privateListable = true;
                } else {
                    publicAudio += c.n;
                    if (c.listable) publicListable = true;
                }
            }
            o.put("publicAudio", publicAudio);
            o.put("privateAudio", privateAudio);
            o.put("publicListable", publicListable);
            o.put("privateListable", privateListable);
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

    void loadTrackLyricAsync(final String reqId, final String audioPath) {
        final String safeReqId = reqId == null ? "" : reqId;
        if (closed || js == null) return;
        try {
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    if (closed) return;
                    String txt = null;
                    try {
                        if (audioPath != null && !audioPath.isEmpty()) {
                            String lrcPath = audioPath.replaceAll("\\.[^.]+$", "") + ".lrc";
                            txt = readText(lrcPath);
                            if (txt == null) txt = loadLyric(audioPath);
                            if (txt == null) txt = loadLyricByBase(audioPath);
                        }
                    } catch (Throwable ignored) {
                        txt = null;
                    }
                    if (closed) return;
                    js.eval("window.__onLyricResp&&window.__onLyricResp("
                            + BridgeNet.jsStr(safeReqId) + ","
                            + BridgeNet.jsStr(txt == null ? "" : txt) + ")");
                }
            });
        } catch (Throwable t) {
            if (!closed) {
                js.eval("window.__onLyricResp&&window.__onLyricResp("
                        + BridgeNet.jsStr(safeReqId) + ",\"\")");
            }
        }
    }

    void saveLyricAsync(final String reqId, final String audioPath, final String text) {
        final String safeReqId = reqId == null ? "" : reqId;
        if (closed || js == null) return;
        try {
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    if (closed) return;
                    boolean ok = false;
                    try {
                        ok = saveLyric(audioPath, text);
                    } catch (Throwable ignored) {
                        ok = false;
                    }
                    if (closed) return;
                    js.eval("window.__onSaveLyricResp&&window.__onSaveLyricResp("
                            + BridgeNet.jsStr(safeReqId) + "," + (ok ? "true" : "false") + ")");
                }
            });
        } catch (Throwable t) {
            if (!closed) {
                js.eval("window.__onSaveLyricResp&&window.__onSaveLyricResp("
                        + BridgeNet.jsStr(safeReqId) + ",false)");
            }
        }
    }

    void bitrateAsync(final String reqId, final String path) {
        final String safeReqId = reqId == null ? "" : reqId;
        if (closed || js == null) return;
        try {
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    if (closed) return;
                    int kbps = 0;
                    try {
                        kbps = bitrate(path);
                    } catch (Throwable ignored) {
                        kbps = 0;
                    }
                    if (closed) return;
                    js.eval("window.__onBitrateResp&&window.__onBitrateResp("
                            + BridgeNet.jsStr(safeReqId) + "," + kbps + ")");
                }
            });
        } catch (Throwable t) {
            if (!closed) {
                js.eval("window.__onBitrateResp&&window.__onBitrateResp("
                        + BridgeNet.jsStr(safeReqId) + ",0)");
            }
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
