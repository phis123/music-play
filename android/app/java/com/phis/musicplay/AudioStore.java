package com.phis.musicplay;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.media.MediaMetadataRetriever;
import android.media.MediaScannerConnection;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 本地曲库：MediaStore 优先，磁盘兜底（保证「下完就能看到」）。
 *
 * 关键点：
 *  - 磁盘兜底与 MediaStore 返回 empty/&lt;unknown&gt; 时，用 MediaMetadataRetriever 读取内嵌标签。
 *  - 同步扫描目录时用每目录 HashSet 收集 .lrc / .meta.json，免去逐文件 exists() 与嵌套目录重复扫盘。
 *  - 若存在 &lt;base&gt;.meta.json，读入并补齐缺失的 artist/title/album/alias/cover/metaSource，重装/拷机不丢元信息。
 *  - 标签缓存按 path|size|mtime 缓存在 files/tag-cache.json，所有读写经 TAG_CACHE_LOCK 同步并原子 rename。
 */
public class AudioStore {

    private static final String[] EXT = {
            ".mp3", ".flac", ".m4a", ".wav", ".ogg", ".aac", ".opus", ".wma", ".ape"
    };
    private static final long MAX_META_JSON_BYTES = 256L * 1024;
    private static final Pattern SAFE_COVER_URL_PREFIX =
            Pattern.compile("^(?:https?://|data:image/[a-z0-9.+-]+;base64,)", Pattern.CASE_INSENSITIVE);

    private static volatile String customRootPath = null;
    private static volatile File cachedPrivateMusicDir = null;

    /** 上一次 listJson 时 MediaStore 是否可用（权限缺失/异常时为 false，前端据此提示） */
    private static volatile boolean lastMediaStoreOk = true;

    /** 标签缓存：key = path|size|mtime，value = {t,a,al,d} */
    private static final Object TAG_CACHE_LOCK = new Object();
    private static JSONObject tagCache = null;
    private static boolean tagCacheDirty = false;
    private static int tagCacheHit = 0;
    private static int tagCacheMiss = 0;

    /** 侧车 .meta.json 解析缓存：key = meta 文件绝对路径，按 size|mtimeNs 校验新鲜度 */
    private static final Object META_CACHE_LOCK = new Object();
    private static final int MAX_META_CACHE_ENTRIES = 4096;
    private static final class MetaCacheEntry {
        final String stamp;
        final JSONObject meta;
        MetaCacheEntry(String stamp, JSONObject meta) {
            this.stamp = stamp;
            this.meta = meta;
        }
    }
    private static final Map<String, MetaCacheEntry> sidecarMetaCache =
            new LinkedHashMap<String, MetaCacheEntry>(256, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, MetaCacheEntry> eldest) {
                    return size() > MAX_META_CACHE_ENTRIES;
                }
            };
    private static int metaCacheHit = 0;
    private static int metaCacheMiss = 0;

    static File publicMusicDir() {
        return android.os.Environment.getExternalStoragePublicDirectory(
                android.os.Environment.DIRECTORY_MUSIC);
    }

    static boolean isSameOrChild(File candidateCanon, File rootCanon) {
        if (candidateCanon == null || rootCanon == null) return false;
        if (candidateCanon.equals(rootCanon)) return true;
        String rp = rootCanon.getAbsolutePath();
        if (!rp.endsWith(File.separator)) rp += File.separator;
        return candidateCanon.getAbsolutePath().startsWith(rp);
    }

    private static boolean hasParentTraversal(String raw) {
        if (raw == null) return false;
        if (raw.indexOf('\0') >= 0) return true;
        String normalized = raw.replace('\\', '/');
        String[] parts = normalized.split("/");
        for (String p : parts) {
            if ("..".equals(p)) return true;
        }
        return false;
    }

    private static boolean isAllowedCustomRoot(Context ctx, File target) {
        try {
            if (target == null) return false;
            File canon = target.getCanonicalFile();
            File pub = publicMusicDir();
            if (pub != null && isSameOrChild(canon, pub.getCanonicalFile())) return true;
            File priv = ctx != null ? privateDir(ctx) : cachedPrivateMusicDir;
            if (priv != null && isSameOrChild(canon, priv.getCanonicalFile())) return true;
        } catch (Exception ignored) { }
        return false;
    }

    /** 默认曲库根目录：/sdcard/Music/music-play（支持用户在设置中切换子目录或白名单内路径） */
    public static File rootDir() {
        String customPath = customRootPath;
        if (customPath != null && !customPath.trim().isEmpty()) {
            File custom = new File(customPath.trim());
            if (isAllowedCustomRoot(null, custom)) {
                if (!custom.exists()) custom.mkdirs();
                if (custom.exists() && custom.isDirectory() && isAllowedCustomRoot(null, custom)) {
                    return custom;
                }
            } else {
                customRootPath = null;
            }
        }
        File base = publicMusicDir();
        File d = new File(base, "music-play");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    public static boolean setCustomRootDir(String pathOrSub) {
        return setCustomRootDir(null, pathOrSub);
    }

    /**
     * 设定自定义曲库目录（P0-2 严格限制在公共 Music/ 或 App 私有 music/ 目录内，拒绝 .. 逃逸与任意绝对路径）。
     */
    public static boolean setCustomRootDir(Context ctx, String pathOrSub) {
        if (ctx != null) privateDir(ctx);
        if (pathOrSub == null || pathOrSub.trim().isEmpty()) {
            customRootPath = null;
            return true;
        }
        String s = pathOrSub.trim();
        if (hasParentTraversal(s)) return false;
        try {
            File base = publicMusicDir();
            File target = s.startsWith("/") ? new File(s) : new File(base, s);
            if (!isAllowedCustomRoot(ctx, target)) return false;
            if (!target.exists() && !target.mkdirs()) return false;
            File canon = target.getCanonicalFile();
            if (!isAllowedCustomRoot(ctx, canon) || !canon.isDirectory()) return false;
            customRootPath = canon.getAbsolutePath();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    public static boolean mediaStoreOk() { return lastMediaStoreOk; }

    private static volatile int lastTrackCount = -1;
    public static int lastCount() { return lastTrackCount; }

    /** 曲库摘要（仅元信息，不含音频内容），供诊断导出包使用 */
    public static String diagJson(Context ctx) {
        try {
            String raw = listJson(ctx);
            JSONArray arr = new JSONArray(raw);
            JSONArray out = new JSONArray();
            int noArtist = 0, noLrc = 0, noDur = 0;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                JSONObject r = new JSONObject();
                String path = o.optString("path", "");
                r.put("name", path.substring(path.lastIndexOf('/') + 1));
                r.put("size", o.optLong("size", 0));
                r.put("dur", o.optDouble("duration", 0));
                r.put("hasArtist", !o.optString("artist", "").isEmpty());
                r.put("hasLrc", o.optBoolean("hasLrc", false));
                r.put("hasMeta", o.optBoolean("hasMeta", false));
                out.put(r);
                if (o.optString("artist", "").isEmpty()) noArtist++;
                if (!o.optBoolean("hasLrc", false)) noLrc++;
                if (o.optDouble("duration", 0) <= 0) noDur++;
            }
            JSONObject head = new JSONObject();
            head.put("根目录", rootDir().getAbsolutePath());
            head.put("曲目数", arr.length());
            head.put("媒体库可用", lastMediaStoreOk);
            head.put("缺歌手", noArtist);
            head.put("缺歌词", noLrc);
            head.put("缺时长", noDur);
            return new JSONObject().put("summary", head).put("tracks", out).toString(2);
        } catch (Throwable t) {
            return "{\"error\":" + JSONObject.quote(String.valueOf(t)) + "}";
        }
    }

    static boolean isAudio(String name) {
        if (name == null) return false;
        String low = name.toLowerCase(Locale.ROOT);
        for (String e : EXT) if (low.endsWith(e)) return true;
        return false;
    }

    /** App 私有外部目录：不需要任何权限，一定能写能读（Android 11+ 公共目录写不进时的兜底） */
    public static File privateDir(Context ctx) {
        File d = new File(ctx.getExternalFilesDir(null), "music");
        if (!d.exists()) d.mkdirs();
        cachedPrivateMusicDir = d;
        return d;
    }

    /** 挑一个真的写得进去的目录：公共 Music/music-play 优先，不行就私有目录 */
    public static File pickWritableDir(Context ctx) {
        File pub = rootDir();
        try {
            File probe = new File(pub, ".wtest");
            FileOutputStream fos = new FileOutputStream(probe);
            try {
                fos.write(1);
            } finally {
                try { fos.close(); } catch (Exception ignored) { }
            }
            probe.delete();
            return pub;
        } catch (Exception e) {
            return privateDir(ctx);
        }
    }

    /** 简单扫盘（供 rescan 使用，带规范目录去重） */
    private static void collect(File d, List<File> out, Set<String> visitedDirs, int depth) {
        if (d == null || depth > 3) return;
        try {
            String canon = d.getCanonicalPath();
            if (!visitedDirs.add(canon)) return;
        } catch (Exception e) {
            if (!visitedDirs.add(d.getAbsolutePath())) return;
        }
        File[] fs = d.listFiles();
        if (fs == null) return;
        for (File f : fs) {
            if (f.isDirectory()) collect(f, out, visitedDirs, depth + 1);
            else if (isAudio(f.getName()) && f.length() > 0) out.add(f);
        }
    }

    private static final class DiskIndex {
        final List<File> audioFiles = new ArrayList<File>();
        final Set<String> audioPaths = new HashSet<String>();
        final Set<String> scannedDirs = new HashSet<String>();
        final Map<String, Set<String>> lrcByDir = new HashMap<String, Set<String>>();
        final Map<String, Set<String>> metaByDir = new HashMap<String, Set<String>>();
        final Set<String> visitedCanonDirs = new HashSet<String>();

        boolean hasLrc(String audioPath) {
            String dir = parentPathOf(audioPath);
            String base = baseName(audioPath);
            if (dir != null && scannedDirs.contains(dir)) {
                Set<String> s = lrcByDir.get(dir);
                return s != null && s.contains(base + ".lrc");
            }
            return AudioStore.hasLrcFile(audioPath);
        }

        File metaFile(String audioPath) {
            String dir = parentPathOf(audioPath);
            String base = baseName(audioPath);
            String metaName = base + ".meta.json";
            if (dir != null && scannedDirs.contains(dir)) {
                Set<String> s = metaByDir.get(dir);
                if (s == null || !s.contains(metaName)) return null;
                return new File(dir, metaName);
            }
            File f = new File(stripExt(audioPath) + ".meta.json");
            return f.isFile() ? f : null;
        }

        boolean audioExists(String audioPath) {
            String dir = parentPathOf(audioPath);
            if (dir != null && scannedDirs.contains(dir)) {
                return audioPaths.contains(audioPath);
            }
            return new File(audioPath).exists();
        }
    }

    private static void collectDiskIndex(File d, DiskIndex idx, int depth) {
        if (d == null || depth > 3) return;
        String canon;
        try {
            canon = d.getCanonicalPath();
        } catch (Exception e) {
            canon = d.getAbsolutePath();
        }
        if (!idx.visitedCanonDirs.add(canon)) return;
        File[] fs = d.listFiles();
        if (fs == null) return;
        String dirPath = d.getAbsolutePath();
        idx.scannedDirs.add(dirPath);
        Set<String> lrcNames = null;
        Set<String> metaNames = null;
        List<File> subDirs = null;
        for (File f : fs) {
            if (f.isDirectory()) {
                if (subDirs == null) subDirs = new ArrayList<File>();
                subDirs.add(f);
                continue;
            }
            String name = f.getName();
            String low = name.toLowerCase(Locale.ROOT);
            if (low.endsWith(".lrc")) {
                if (lrcNames == null) lrcNames = new HashSet<String>();
                lrcNames.add(name);
            } else if (low.endsWith(".meta.json")) {
                if (metaNames == null) metaNames = new HashSet<String>();
                metaNames.add(name);
            } else if (isAudio(name) && f.length() > 0) {
                idx.audioFiles.add(f);
                idx.audioPaths.add(f.getAbsolutePath());
            }
        }
        if (lrcNames != null) idx.lrcByDir.put(dirPath, lrcNames);
        if (metaNames != null) idx.metaByDir.put(dirPath, metaNames);
        if (subDirs != null) {
            for (File sub : subDirs) collectDiskIndex(sub, idx, depth + 1);
        }
    }

    /** 去掉被祖先目录覆盖的嵌套扫描根，避免 MediaStore 与磁盘重复扫描 */
    static List<File> deduplicateRoots(File... candidates) {
        List<File> valid = new ArrayList<File>();
        for (File f : candidates) {
            if (f == null) continue;
            try {
                valid.add(f.getCanonicalFile());
            } catch (Exception e) {
                valid.add(f.getAbsoluteFile());
            }
        }
        Collections.sort(valid, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                return Integer.compare(a.getAbsolutePath().length(), b.getAbsolutePath().length());
            }
        });
        List<File> out = new ArrayList<File>();
        for (File c : valid) {
            boolean covered = false;
            for (File kept : out) {
                if (isSameOrChild(c, kept)) {
                    covered = true;
                    break;
                }
            }
            if (!covered) out.add(c);
        }
        return out;
    }

    // ---------------- 标签缓存 ----------------

    private static File cacheFile(Context ctx) {
        return new File(ctx.getFilesDir(), "tag-cache.json");
    }

    private static void loadTagCache(Context ctx) {
        synchronized (TAG_CACHE_LOCK) {
            if (tagCache != null) return;
            tagCache = new JSONObject();
            BufferedReader r = null;
            try {
                File f = cacheFile(ctx);
                if (!f.exists()) return;
                StringBuilder sb = new StringBuilder();
                r = new BufferedReader(new InputStreamReader(new FileInputStream(f), "UTF-8"));
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
                tagCache = new JSONObject(sb.toString());
            } catch (Exception ignored) {
                tagCache = new JSONObject();
            } finally {
                if (r != null) try { r.close(); } catch (Exception ignored) { }
            }
        }
    }

    private static void saveTagCache(Context ctx) {
        String payload;
        synchronized (TAG_CACHE_LOCK) {
            if (tagCache == null || !tagCacheDirty) return;
            payload = tagCache.toString();
            tagCacheDirty = false;
        }
        File tmp = null;
        FileOutputStream fos = null;
        try {
            // 原子写：先写临时文件再直接 renameTo 覆盖目标，不提前 delete(target)
            File target = cacheFile(ctx);
            tmp = new File(target.getParentFile(), target.getName() + ".tmp");
            fos = new FileOutputStream(tmp);
            fos.write(payload.getBytes("UTF-8"));
            fos.flush();
            fos.close();
            fos = null;
            if (!tmp.renameTo(target)) {
                throw new java.io.IOException("rename 失败");
            }
        } catch (Exception ignored) {
            synchronized (TAG_CACHE_LOCK) {
                tagCacheDirty = true;
            }
            if (fos != null) try { fos.close(); } catch (Throwable ignored2) { }
            if (tmp != null) try { tmp.delete(); } catch (Throwable ignored2) { }
        }
    }

    private static String fileStamp(File f) {
        // 单次 Files.readAttributes() 同时取 size 与纳秒级 mtime（API 24-25 降级到 length/lastModified）
        long size = 0;
        long ns = 0;
        boolean ok = false;
        try {
            java.nio.file.attribute.BasicFileAttributes at =
                    java.nio.file.Files.readAttributes(f.toPath(), java.nio.file.attribute.BasicFileAttributes.class);
            size = at.size();
            ns = at.lastModifiedTime().to(java.util.concurrent.TimeUnit.NANOSECONDS);
            ok = true;
        } catch (Throwable ignored) { }
        if (!ok) {
            try { size = f.length(); } catch (Throwable ignored) { }
            try { ns = f.lastModified(); } catch (Throwable ignored) { }
        }
        return size + "|" + ns;
    }

    private static String cacheKey(File f) {
        return f.getAbsolutePath() + "|" + fileStamp(f);
    }

    /** 读文件内嵌标签：{title, artist, album, duration}；失败返回 null */
    private static JSONObject tagsOf(Context ctx, File f) {
        loadTagCache(ctx);
        String key = cacheKey(f);
        synchronized (TAG_CACHE_LOCK) {
            try {
                if (tagCache != null && tagCache.has(key)) {
                    tagCacheHit++;
                    return tagCache.getJSONObject(key);
                }
            } catch (Exception ignored) { }
            tagCacheMiss++;
        }
        MediaMetadataRetriever r = new MediaMetadataRetriever();
        JSONObject o = null;
        try {
            r.setDataSource(f.getAbsolutePath());
            String title = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE);
            String artist = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST);
            String album = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM);
            String dur = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            o = new JSONObject();
            o.put("t", nz(title, ""));
            o.put("a", nz(artist, ""));
            o.put("al", nz(album, ""));
            o.put("d", dur == null ? 0 : Long.parseLong(dur));
        } catch (Exception ignored) {
            o = null;
        } finally {
            try { r.release(); } catch (Exception ignored) { }
        }
        // 读取失败不写缓存：否则一次偶发失败会永久把该曲目标签钉成空
        if (o != null) {
            synchronized (TAG_CACHE_LOCK) {
                try {
                    if (tagCache == null) tagCache = new JSONObject();
                    tagCache.put(key, o);
                    tagCacheDirty = true;
                } catch (Exception ignored) { }
            }
        }
        return o;
    }

    public static String listJson(Context ctx) {
        JSONArray arr = new JSONArray();
        Map<String, JSONObject> map = new LinkedHashMap<String, JSONObject>();
        File pubMusic = publicMusicDir();
        File priv = privateDir(ctx);
        List<File> roots = deduplicateRoots(rootDir(), pubMusic, priv);

        // ① 一次性扫盘索引：建立已存在音频集合、每目录 .lrc / .meta.json HashSet
        DiskIndex disk = new DiskIndex();
        for (File root : roots) {
            try {
                collectDiskIndex(root, disk, 0);
            } catch (Exception ignored) { }
        }

        // ② MediaStore 查询（仅查去重后的根，避免重复遍历）
        lastMediaStoreOk = true;
        int msCount = 0;
        for (File root : roots) {
            msCount += collectFromMediaStore(ctx, root.getAbsolutePath(), map, disk);
        }
        if (msCount == 0) lastMediaStoreOk = false;

        // ③ 磁盘兜底：刚下载还没被索引、或索引失败的文件也列出来
        for (File f : disk.audioFiles) {
            try {
                String path = f.getAbsolutePath();
                if (map.containsKey(path)) continue;
                map.put(path, buildFromFile(ctx, f, disk));
            } catch (Exception ignored) { }
        }

        // ④ 补救：MediaStore 已收录但标签是 <unknown>/空 的，用文件内嵌标签补齐；再读 .meta.json 兜底
        for (Map.Entry<String, JSONObject> e : map.entrySet()) {
            String path = e.getKey();
            JSONObject o = e.getValue();
            if (o == null) continue;
            String artist = o.optString("artist", "");
            String title = o.optString("title", "");
            if (artist.isEmpty() || title.isEmpty()) {
                File f = new File(path);
                if (f.exists()) {
                    JSONObject tags = tagsOf(ctx, f);
                    if (tags != null) {
                        try {
                            if (artist.isEmpty()) {
                                String a = tags.optString("a", "");
                                if (!a.isEmpty()) o.put("artist", a);
                            }
                            if (title.isEmpty()) {
                                String t = tags.optString("t", "");
                                if (!t.isEmpty()) o.put("title", t);
                            }
                            if (o.optString("album", "").isEmpty()) {
                                String al = tags.optString("al", "");
                                if (!al.isEmpty()) o.put("album", al);
                            }
                            if (o.optDouble("duration", 0) <= 0) {
                                long d = tags.optLong("d", 0);
                                if (d > 0) o.put("duration", d / 1000.0);
                            }
                        } catch (Exception ignored) { }
                    }
                }
            }
            applySidecarMeta(o, path, disk);
        }

        saveTagCache(ctx);

        lastTrackCount = map.size();
        for (JSONObject o : map.values()) arr.put(o);
        return arr.toString();
    }

    /** 带 (size|mtimeNs) 新鲜度校验的侧车 .meta.json 缓存读取；异常/非法 JSON 返回 null 且不污染缓存 */
    static JSONObject loadSidecarMeta(File mf) {
        try {
            if (mf == null || !mf.isFile()) return null;
            long len = mf.length();
            if (len <= 0 || len > MAX_META_JSON_BYTES) return null;
            String pathKey = mf.getAbsolutePath();
            String stamp = fileStamp(mf);
            synchronized (META_CACHE_LOCK) {
                MetaCacheEntry cached = sidecarMetaCache.get(pathKey);
                if (cached != null && stamp.equals(cached.stamp)) {
                    metaCacheHit++;
                    return cached.meta;
                }
                metaCacheMiss++;
            }
            String text = readSmallUtf8(mf);
            if (text == null || text.isEmpty()) return null;
            JSONObject meta = new JSONObject(text);
            synchronized (META_CACHE_LOCK) {
                sidecarMetaCache.put(pathKey, new MetaCacheEntry(stamp, meta));
            }
            return meta;
        } catch (Exception ignored) {
            return null;
        }
    }

    static void clearSidecarMetaCache() {
        synchronized (META_CACHE_LOCK) {
            sidecarMetaCache.clear();
            metaCacheHit = 0;
            metaCacheMiss = 0;
        }
    }

    static int[] getSidecarMetaCacheStats() {
        synchronized (META_CACHE_LOCK) {
            return new int[]{metaCacheHit, metaCacheMiss};
        }
    }

    /** 读取同目录 &lt;base&gt;.meta.json，补齐缺失的 artist/title/album/alias/cover/metaSource 并标记 hasMeta=true */
    private static void applySidecarMeta(JSONObject o, String audioPath, DiskIndex disk) {
        try {
            File mf = disk.metaFile(audioPath);
            JSONObject meta = loadSidecarMeta(mf);
            if (meta == null) return;
            o.put("hasMeta", true);
            String metaSource = meta.optString("source", "");
            if (!metaSource.isEmpty()) o.put("metaSource", metaSource);

            String curArtist = o.optString("artist", "");
            String mArtist = meta.optString("artist", "");
            if (curArtist.isEmpty() && !mArtist.isEmpty()) {
                o.put("artist", mArtist);
            }

            String base = baseName(audioPath);
            String curTitle = o.optString("title", "");
            String mTitle = meta.optString("title", "");
            if ((curTitle.isEmpty() || curTitle.equals(base)) && !mTitle.isEmpty()) {
                o.put("title", mTitle);
            }

            String curAlbum = o.optString("album", "");
            String parentName = parentNameOf(audioPath);
            String mAlbum = meta.optString("album", "");
            if ((curAlbum.isEmpty() || (!parentName.isEmpty() && curAlbum.equals(parentName))) && !mAlbum.isEmpty()) {
                o.put("album", mAlbum);
            }

            String curCover = o.optString("cover", "");
            String mCover = sanitizeSidecarCover(meta.optString("cover", ""));
            if (curCover.isEmpty() && !mCover.isEmpty()) {
                o.put("cover", mCover);
            }

            if (!o.has("alias") && meta.has("alias")) {
                Object rawAlias = meta.opt("alias");
                if (rawAlias instanceof JSONArray) {
                    JSONArray src = (JSONArray) rawAlias;
                    if (src.length() > 0) {
                        JSONArray copy = new JSONArray();
                        for (int i = 0; i < src.length(); i++) {
                            copy.put(src.opt(i));
                        }
                        o.put("alias", copy);
                    }
                } else if (rawAlias instanceof String) {
                    String s = ((String) rawAlias).trim();
                    if (!s.isEmpty()) {
                        JSONArray ja = new JSONArray();
                        for (String part : s.split("\\|")) {
                            String trimmed = part.trim();
                            if (!trimmed.isEmpty()) ja.put(trimmed);
                        }
                        if (ja.length() > 0) o.put("alias", ja);
                    }
                }
            }

            if (!o.has("songId") && meta.has("songId")) {
                Object sid = meta.opt("songId");
                if (sid != null && sid != JSONObject.NULL) o.put("songId", sid);
            }
            double md = meta.optDouble("duration", 0);
            if (md > 0) {
                o.put("metaDuration", md);
                if (o.optDouble("duration", 0) <= 0) o.put("duration", md);
            }
        } catch (Exception ignored) { }
    }

    /** 校验侧车封面地址：仅放行 http://、https:// 或 data:image/...;base64,，拒绝控制字符与反斜杠 */
    static String sanitizeSidecarCover(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.isEmpty()) return "";
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c <= 0x1F || c == 0x7F || c == '\\') return "";
        }
        if (!SAFE_COVER_URL_PREFIX.matcher(s).find()) return "";
        return s;
    }

    private static String readSmallUtf8(File f) {
        BufferedReader r = null;
        try {
            r = new BufferedReader(new InputStreamReader(new FileInputStream(f), "UTF-8"));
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
        } catch (Exception e) {
            return null;
        } finally {
            if (r != null) try { r.close(); } catch (Exception ignored) { }
        }
    }

    /** 用磁盘文件 + 内嵌标签构造一条曲目 */
    private static JSONObject buildFromFile(Context ctx, File f, DiskIndex disk) {
        String path = f.getAbsolutePath();
        JSONObject o = new JSONObject();
        try {
            JSONObject tags = tagsOf(ctx, f);
            String title = tags == null ? "" : tags.optString("t", "");
            String artist = tags == null ? "" : tags.optString("a", "");
            String album = tags == null ? "" : tags.optString("al", "");
            long durMs = tags == null ? 0 : tags.optLong("d", 0);
            o.put("id", Math.abs(path.hashCode()));
            o.put("title", title.isEmpty() ? baseName(path) : title);
            o.put("artist", artist);
            o.put("album", album.isEmpty() ? (f.getParentFile() != null ? f.getParentFile().getName() : "") : album);
            o.put("duration", durMs > 0 ? durMs / 1000.0 : (tags != null ? 0 : durationOf(path)));
            o.put("path", path);
            o.put("size", f.length());
            o.put("hasLrc", disk.hasLrc(path));
        } catch (Exception e) {
            try {
                o.put("id", Math.abs(path.hashCode()));
                o.put("title", baseName(path));
                o.put("artist", "");
                o.put("album", "");
                o.put("duration", 0);
                o.put("path", path);
                o.put("size", f.length());
                o.put("hasLrc", disk.hasLrc(path));
            } catch (Exception ignored) { }
        }
        return o;
    }

    /** MediaStore：有完整元数据（标题/作者/时长）；返回本次收录条数 */
    private static int collectFromMediaStore(Context ctx, String root, Map<String, JSONObject> map, DiskIndex disk) {
        ContentResolver cr = ctx.getContentResolver();
        int added = 0;
        String[] proj = {
                MediaStore.Audio.Media._ID,
                MediaStore.Audio.Media.TITLE,
                MediaStore.Audio.Media.ARTIST,
                MediaStore.Audio.Media.ALBUM,
                MediaStore.Audio.Media.DURATION,
                MediaStore.Audio.Media.DATA,
                MediaStore.Audio.Media.SIZE,
        };
        Cursor c = null;
        try {
            // 不再用 IS_MUSIC 过滤：部分新下载文件被标成 0 就整条消失
            c = cr.query(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, proj,
                    MediaStore.Audio.Media.DATA + " LIKE ?",
                    new String[]{root + "/%"}, null);
            if (c != null) {
                int iId = c.getColumnIndex(MediaStore.Audio.Media._ID);
                int iTitle = c.getColumnIndex(MediaStore.Audio.Media.TITLE);
                int iArtist = c.getColumnIndex(MediaStore.Audio.Media.ARTIST);
                int iAlbum = c.getColumnIndex(MediaStore.Audio.Media.ALBUM);
                int iDur = c.getColumnIndex(MediaStore.Audio.Media.DURATION);
                int iData = c.getColumnIndex(MediaStore.Audio.Media.DATA);
                int iSize = c.getColumnIndex(MediaStore.Audio.Media.SIZE);
                while (c.moveToNext()) {
                    String path = c.getString(iData);
                    if (path == null || path.isEmpty() || !isAudio(path)) continue;
                    // 索引里残留但磁盘已删除的文件不列出（优先命中已扫描目录集合，免逐文件 stat）
                    if (!disk.audioExists(path)) continue;
                    if (map.containsKey(path)) continue;
                    long durMs = c.getLong(iDur);
                    if (durMs > 0 && durMs < 15000) continue;   // 只在时长已知时跳过铃声
                    JSONObject o = new JSONObject();
                    o.put("id", c.getLong(iId));
                    o.put("title", nz(c.getString(iTitle), baseName(path)));
                    o.put("artist", nz(c.getString(iArtist), ""));
                    o.put("album", nz(c.getString(iAlbum), ""));
                    o.put("duration", durMs / 1000.0);
                    o.put("path", path);
                    o.put("size", c.getLong(iSize));
                    o.put("hasLrc", disk.hasLrc(path));
                    map.put(path, o);
                    added++;
                }
            }
        } catch (Exception ignored) {
            // MediaStore 不可用（权限/异常）时继续走磁盘兜底
        } finally {
            if (c != null) c.close();
        }
        return added;
    }

    /** 让系统重新扫一遍曲库目录（下载完成后调用） */
    public static int rescan(Context ctx) {
        try {
            List<File> files = new ArrayList<File>();
            collect(rootDir(), files, new HashSet<String>(), 0);
            if (files.isEmpty()) return 0;
            String[] paths = new String[files.size()];
            for (int i = 0; i < files.size(); i++) paths[i] = files.get(i).getAbsolutePath();
            MediaScannerConnection.scanFile(ctx, paths, null, null);
            return paths.length;
        } catch (Exception e) {
            return 0;
        }
    }

    /** 清空标签缓存与侧车 .meta.json 缓存，下一次扫描强制重新读 ID3 与侧车 */
    public static void clearTagCache(Context ctx) {
        synchronized (TAG_CACHE_LOCK) {
            try {
                File f = cacheFile(ctx);
                if (f.exists()) f.delete();
            } catch (Exception ignored) { }
            tagCache = new JSONObject();
            tagCacheDirty = false;
        }
        clearSidecarMetaCache();
    }

    private static double durationOf(String path) {
        MediaMetadataRetriever r = new MediaMetadataRetriever();
        try {
            r.setDataSource(path);
            String ms = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (ms != null) return Long.parseLong(ms) / 1000.0;
        } catch (Exception ignored) {
        } finally {
            try { r.release(); } catch (Exception ignored) { }
        }
        return 0;
    }

    private static String stripExt(String path) {
        int dot = path.lastIndexOf('.');
        int slash = path.lastIndexOf('/');
        return dot > slash ? path.substring(0, dot) : path;
    }

    private static String parentPathOf(String path) {
        if (path == null) return null;
        int slash = path.lastIndexOf('/');
        return slash > 0 ? path.substring(0, slash) : null;
    }

    private static String parentNameOf(String path) {
        String parent = parentPathOf(path);
        if (parent == null) return "";
        int slash = parent.lastIndexOf('/');
        return slash >= 0 ? parent.substring(slash + 1) : parent;
    }

    private static String baseName(String path) {
        try {
            String name = path.substring(path.lastIndexOf('/') + 1);
            return name.replaceAll("\\.[^.]+$", "");
        } catch (Exception e) {
            return path;
        }
    }

    private static boolean hasLrcFile(String path) {
        try {
            return new File(stripExt(path) + ".lrc").exists();
        } catch (Exception e) {
            return false;
        }
    }

    private static String nz(String s, String fallback) {
        if (s == null || s.isEmpty() || "<unknown>".equals(s)) return fallback;
        return s;
    }
}
