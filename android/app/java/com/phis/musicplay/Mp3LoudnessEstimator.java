package com.phis.musicplay;

import android.content.Context;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.Build;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 全格式音频真实响度测算器（MediaExtractor + MediaCodec PCM 解码 + ITU-R BS.1770-4 K-weighted Gated LUFS）。
 *
 * 保持类名 Mp3LoudnessEstimator 不变以兼容既有架构守门测试；实际支持 MP3/FLAC/M4A/AAC/OGG/Opus/WAV。
 * 所有耗时解码都在后台单工作线程执行（按需播控队列严格优先于批量扫盘队列），绝不阻塞 WebView UI 线程。
 */
final class Mp3LoudnessEstimator {

    private static final String TAG = "MusicPlay";
    private static final String CACHE_FILE = "loudness-cache-v1.json";
    private static final String JOURNAL_FILE = "loudness-cache-v1.ndjson";
    private static final int JOURNAL_COMPACT_THRESHOLD = 500;
    private static final int JOURNAL_FLUSH_BATCH_SIZE = 25;

    private static final double DEFAULT_TARGET_LUFS = -14.0;
    private static final double MIN_AUTO_GAIN_DB = -14.0;
    private static final double MAX_AUTO_GAIN_DB = 9.0;
    private static final double LIMITER_CEILING_DB = -1.0;
    private static final double MAX_LIMITER_DRIVE_DB = 2.0;
    private static final double ABS_GATE_POWER = Math.pow(10.0, (-70.0 + 0.691) / 10.0);

    private static final double[] SAMPLE_RATIOS = {0.12, 0.30, 0.50, 0.70, 0.86};
    private static final long LONG_TRACK_THRESHOLD_US = 90_000_000L;
    private static final long WINDOW_DECODE_US = 12_000_000L;
    private static final long SHORT_MAX_DECODE_US = 120_000_000L;
    private static final long FALLBACK_MAX_DECODE_US = 75_000_000L;
    private static final long SEEK_WARMUP_SKIP_US = 150_000L;

    static final class Result {
        final float lufs;
        final float peakDb;
        final float gainDb;

        Result(float lufs, float peakDb, float gainDb) {
            this.lufs = lufs;
            this.peakDb = peakDb;
            this.gainDb = gainDb;
        }
    }

    private final Context ctx;
    private final BridgeStorage storage;
    private final BridgeNet.JsEval jsEval;

    private final Object loadLock = new Object();
    private final Object ioLock = new Object();
    private static final class ValidatedEntry {
        final long size;
        final long mtime;
        final Result result;

        ValidatedEntry(long size, long mtime, Result result) {
            this.size = size;
            this.mtime = mtime;
            this.result = result;
        }
    }

    private volatile ConcurrentHashMap<String, Result> cacheMap = null;
    private final ConcurrentHashMap<String, ValidatedEntry> validatedPathCache = new ConcurrentHashMap<>();
    private final ByteArrayOutputStream pendingJournalBuf = new ByteArrayOutputStream(4096);
    private int pendingJournalCount = 0;
    private final AtomicInteger journalEntries = new AtomicInteger(0);

    private final Object queueLock = new Object();
    private final Deque<String> prioQueue = new ArrayDeque<>();
    private final Set<String> pendingPrio = new HashSet<>();
    private final Deque<String> batchQueue = new ArrayDeque<>();
    private final AtomicBoolean batchRunning = new AtomicBoolean(false);
    private final AtomicBoolean batchStop = new AtomicBoolean(false);
    private volatile boolean workerShutdown = false;
    private int batchTotal = 0;
    private int batchDone = 0;
    private int batchOk = 0;
    private int batchFail = 0;
    private Thread workerThread = null;

    Mp3LoudnessEstimator(Context ctx, BridgeStorage storage, BridgeNet.JsEval jsEval) {
        this.ctx = ctx.getApplicationContext();
        this.storage = storage;
        this.jsEval = jsEval;
        startWorker();
    }

    private void startWorker() {
        synchronized (queueLock) {
            if (workerThread != null || workerShutdown) return;
            workerThread = new Thread(this::workerLoop, "mp-loudness");
            workerThread.setDaemon(true);
            workerThread.start();
        }
    }

    private void workerLoop() {
        while (!workerShutdown) {
            String prioPath = null;
            String batchPath = null;
            synchronized (queueLock) {
                while (!workerShutdown && prioQueue.isEmpty() && batchQueue.isEmpty()) {
                    try {
                        queueLock.wait();
                    } catch (InterruptedException ignored) {
                        if (workerShutdown) return;
                    }
                }
                if (workerShutdown) return;
                if (!prioQueue.isEmpty()) {
                    prioPath = prioQueue.pollFirst();
                } else if (!batchQueue.isEmpty()) {
                    batchPath = batchQueue.pollFirst();
                }
            }

            if (prioPath != null) {
                try {
                    Result r = getOrMeasureBlocking(prioPath);
                    if (r != null && jsEval != null && !workerShutdown) {
                        int cachedCount = ensureCacheLoaded().size();
                        jsEval.eval("window.onLoudnessReady&&window.onLoudnessReady("
                                + BridgeNet.safeJsQuote(prioPath) + ","
                                + r.lufs + "," + r.peakDb + "," + r.gainDb + "," + cachedCount + ")");
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "按需 LUFS 测算失败: " + prioPath, t);
                } finally {
                    boolean idle;
                    synchronized (queueLock) {
                        pendingPrio.remove(prioPath);
                        idle = prioQueue.isEmpty() && batchQueue.isEmpty();
                    }
                    if (idle) {
                        flushJournal();
                    }
                }
                continue;
            }

            if (batchPath != null) {
                if (batchStop.get()) {
                    finishBatchLocked();
                    continue;
                }
                boolean ok = false;
                try {
                    Result r = getOrMeasureBlocking(batchPath);
                    ok = (r != null);
                    if (ok && jsEval != null && !workerShutdown) {
                        int cachedCount = ensureCacheLoaded().size();
                        jsEval.eval("window.onLoudnessReady&&window.onLoudnessReady("
                                + BridgeNet.safeJsQuote(batchPath) + ","
                                + r.lufs + "," + r.peakDb + "," + r.gainDb + "," + cachedCount + ")");
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "批量 LUFS 测算失败: " + batchPath, t);
                }
                boolean isEnd = false;
                int d, tot, k, fl;
                synchronized (queueLock) {
                    batchDone++;
                    if (ok) batchOk++;
                    else batchFail++;
                    d = batchDone;
                    tot = batchTotal;
                    k = batchOk;
                    fl = batchFail;
                    if (batchStop.get() || batchQueue.isEmpty()) {
                        batchQueue.clear();
                        batchRunning.set(false);
                        isEnd = true;
                    }
                }
                if (jsEval != null && !workerShutdown) {
                    jsEval.eval("window.onLoudnessScanProgress&&window.onLoudnessScanProgress("
                            + d + "," + tot + "," + k + "," + fl + ")");
                }
                if (isEnd) {
                    compactCache(true);
                    if (jsEval != null && !workerShutdown) {
                        jsEval.eval("window.onLoudnessScanDone&&window.onLoudnessScanDone("
                                + d + "," + tot + "," + k + "," + fl + ")");
                    }
                }
            }
        }
    }

    private void finishBatchLocked() {
        int d, tot, k, fl;
        synchronized (queueLock) {
            batchQueue.clear();
            batchRunning.set(false);
            d = batchDone;
            tot = batchTotal;
            k = batchOk;
            fl = batchFail;
        }
        compactCache(true);
        if (jsEval != null && !workerShutdown) {
            jsEval.eval("window.onLoudnessScanDone&&window.onLoudnessScanDone("
                    + d + "," + tot + "," + k + "," + fl + ")");
        }
    }

    // ---------------- 公开给 Bridge 的接口 ----------------

    /** 兼容旧同步签名：绝不阻塞 UI 线程，命中缓存立即返回，未命中入队异步测算并返回 0f */
    float estimateGainDb(String path) {
        Result r = lookupCached(path);
        if (r != null) return r.gainDb;
        analyzeAsync(path);
        return 0f;
    }

    String loudnessInfoJson(String path) {
        try {
            Result r = lookupCached(path);
            JSONObject o = new JSONObject();
            if (r != null) {
                o.put("measured", true);
                o.put("lufs", r.lufs);
                o.put("peakDb", r.peakDb);
                o.put("gainDb", r.gainDb);
            } else {
                o.put("measured", false);
            }
            return o.toString();
        } catch (Throwable t) {
            return "{\"measured\":false}";
        }
    }

    void analyzeAsync(String path) {
        if (path == null || path.isEmpty() || workerShutdown) return;
        Result cached = lookupCached(path);
        if (cached != null) {
            if (jsEval != null) {
                int cachedCount = ensureCacheLoaded().size();
                jsEval.eval("window.onLoudnessReady&&window.onLoudnessReady("
                        + BridgeNet.safeJsQuote(path) + ","
                        + cached.lufs + "," + cached.peakDb + "," + cached.gainDb + "," + cachedCount + ")");
            }
            return;
        }
        synchronized (queueLock) {
            if (!pendingPrio.add(path)) return;
            prioQueue.addLast(path);
            queueLock.notifyAll();
        }
    }

    void startBatchScan(String pathsJson) {
        if (workerShutdown || pathsJson == null || pathsJson.isEmpty()) return;
        if (!batchRunning.compareAndSet(false, true)) return;
        final String rawJson = pathsJson;
        Thread prep = new Thread(() -> {
            try {
                JSONArray arr = new JSONArray(rawJson);
                List<String> todo = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    String p = arr.optString(i, "");
                    if (!p.isEmpty() && lookupCached(p) == null) todo.add(p);
                }
                if (todo.isEmpty()) {
                    batchRunning.set(false);
                    if (jsEval != null && !workerShutdown) {
                        jsEval.eval("window.onLoudnessScanDone&&window.onLoudnessScanDone(0,0,0,0)");
                    }
                    return;
                }
                synchronized (queueLock) {
                    batchQueue.clear();
                    batchQueue.addAll(todo);
                    batchTotal = todo.size();
                    batchDone = 0;
                    batchOk = 0;
                    batchFail = 0;
                    batchStop.set(false);
                    queueLock.notifyAll();
                }
            } catch (Throwable t) {
                batchRunning.set(false);
                Log.w(TAG, "startBatchScan 参数解析失败", t);
            }
        }, "mp-loudness-prep");
        prep.setDaemon(true);
        prep.start();
    }

    void stopBatchScan() {
        batchStop.set(true);
        synchronized (queueLock) {
            queueLock.notifyAll();
        }
    }

    void clearCache() {
        synchronized (loadLock) {
            synchronized (ioLock) {
                if (cacheMap != null) cacheMap.clear();
                else cacheMap = new ConcurrentHashMap<>();
                validatedPathCache.clear();
                pendingJournalBuf.reset();
                pendingJournalCount = 0;
                journalEntries.set(0);
                deleteQuietly(new File(ctx.getFilesDir(), CACHE_FILE));
                deleteQuietly(new File(ctx.getFilesDir(), JOURNAL_FILE));
                deleteQuietly(new File(ctx.getFilesDir(), CACHE_FILE + ".tmp"));
            }
        }
    }

    String statsJson() {
        int count = ensureCacheLoaded().size();
        try {
            return new JSONObject()
                    .put("cached", count)
                    .put("scanning", batchRunning.get())
                    .toString();
        } catch (Throwable t) {
            return "{\"cached\":" + count + ",\"scanning\":false}";
        }
    }

    void shutdown() {
        workerShutdown = true;
        batchStop.set(true);
        synchronized (queueLock) {
            queueLock.notifyAll();
        }
        compactCache(true);
    }

    // ---------------- 磁盘缓存（ConcurrentHashMap + 追加式 NDJSON 日志） ----------------

    private static void deleteQuietly(File f) {
        try {
            if (f != null && f.exists()) f.delete();
        } catch (Throwable ignored) { }
    }

    private ConcurrentHashMap<String, Result> ensureCacheLoaded() {
        ConcurrentHashMap<String, Result> map = cacheMap;
        if (map != null) return map;
        synchronized (loadLock) {
            map = cacheMap;
            if (map != null) return map;
            ConcurrentHashMap<String, Result> loaded = new ConcurrentHashMap<>();
            File snapshot = new File(ctx.getFilesDir(), CACHE_FILE);
            if (snapshot.exists()) {
                BufferedReader r = null;
                try {
                    r = new BufferedReader(new InputStreamReader(new FileInputStream(snapshot), "UTF-8"));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                    JSONObject raw = new JSONObject(sb.toString());
                    Iterator<String> keys = raw.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        JSONObject o = raw.optJSONObject(key);
                        if (o == null || !o.has("lufs") || !o.has("gainDb")) continue;
                        double lufs = o.optDouble("lufs", Double.NaN);
                        double peakDb = o.optDouble("peakDb", Double.NaN);
                        double gainDb = o.optDouble("gainDb", Double.NaN);
                        if (Double.isNaN(lufs) || Double.isNaN(gainDb)) continue;
                        loaded.put(key, new Result((float) lufs, Double.isNaN(peakDb) ? -1.0f : (float) peakDb, (float) gainDb));
                    }
                } catch (Throwable ignored) {
                    loaded.clear();
                } finally {
                    if (r != null) try { r.close(); } catch (Throwable ignored) { }
                }
            }
            int replayed = 0;
            File journal = new File(ctx.getFilesDir(), JOURNAL_FILE);
            if (journal.exists()) {
                BufferedReader jr = null;
                try {
                    jr = new BufferedReader(new InputStreamReader(new FileInputStream(journal), "UTF-8"));
                    String line;
                    while ((line = jr.readLine()) != null) {
                        if (line.isEmpty()) continue;
                        try {
                            JSONObject rec = new JSONObject(line);
                            String op = rec.optString("op", "set");
                            String key = rec.optString("k", "");
                            if (key.isEmpty()) continue;
                            if ("del".equals(op)) {
                                loaded.remove(key);
                                replayed++;
                            } else if ("set".equals(op)) {
                                if (!rec.has("lufs") || !rec.has("gainDb")) continue;
                                double lufs = rec.optDouble("lufs", Double.NaN);
                                double peakDb = rec.optDouble("peakDb", Double.NaN);
                                double gainDb = rec.optDouble("gainDb", Double.NaN);
                                if (Double.isNaN(lufs) || Double.isNaN(gainDb)) continue;
                                loaded.put(key, new Result((float) lufs, Double.isNaN(peakDb) ? -1.0f : (float) peakDb, (float) gainDb));
                                replayed++;
                            }
                        } catch (Throwable ignored) {
                            // 静默丢弃崩溃时截断或损坏的日志行
                        }
                    }
                } catch (Throwable ignored) {
                    // 忽略日志读取异常，保留已加载的基础快照
                } finally {
                    if (jr != null) try { jr.close(); } catch (Throwable ignored) { }
                }
            }
            journalEntries.set(replayed);
            cacheMap = loaded;
            return loaded;
        }
    }

    private static String cacheKey(File f) {
        return f.getAbsolutePath() + "|" + f.length() + "|" + f.lastModified();
    }

    private Result lookupCached(String path) {
        if (path == null || path.isEmpty()) return null;
        File f = new File(path);
        ValidatedEntry fast = validatedPathCache.get(path);
        if (fast != null) {
            if (f.isFile() && f.length() == fast.size && f.lastModified() == fast.mtime) {
                return fast.result;
            }
            validatedPathCache.remove(path, fast);
        }
        if (!storage.isInsideAllowedRoot(f) || !f.isFile()) return null;
        Result res = ensureCacheLoaded().get(cacheKey(f));
        if (res != null) {
            validatedPathCache.put(path, new ValidatedEntry(f.length(), f.lastModified(), res));
        }
        return res;
    }

    void putCache(File f, Result res) {
        putCache(f != null ? f.getAbsolutePath() : null, f, res);
    }

    private void putCache(String originalPath, File f, Result res) {
        if (f == null || res == null) return;
        if (Float.isNaN(res.lufs) || Float.isInfinite(res.lufs)
                || Float.isNaN(res.gainDb) || Float.isInfinite(res.gainDb)) return;
        String key = cacheKey(f);
        ensureCacheLoaded().put(key, res);
        ValidatedEntry entry = new ValidatedEntry(f.length(), f.lastModified(), res);
        String abs = f.getAbsolutePath();
        validatedPathCache.put(abs, entry);
        if (originalPath != null && !originalPath.isEmpty() && !originalPath.equals(abs)) {
            validatedPathCache.put(originalPath, entry);
        }
        appendJournalEntry(key, res);
    }

    void appendJournalEntry(String key, Result res) {
        byte[] lineBytes;
        try {
            JSONObject rec = new JSONObject();
            rec.put("op", "set");
            rec.put("k", key);
            rec.put("lufs", res.lufs);
            rec.put("peakDb", Float.isNaN(res.peakDb) || Float.isInfinite(res.peakDb) ? -1.0f : res.peakDb);
            rec.put("gainDb", res.gainDb);
            lineBytes = (rec.toString() + "\n").getBytes("UTF-8");
        } catch (Throwable ignored) {
            return;
        }
        int count;
        synchronized (ioLock) {
            try {
                pendingJournalBuf.write(lineBytes);
                pendingJournalCount++;
                count = journalEntries.incrementAndGet();
                if (pendingJournalCount >= JOURNAL_FLUSH_BATCH_SIZE) {
                    flushJournalLocked();
                }
            } catch (Throwable ignored) {
                return;
            }
        }
        if (count >= JOURNAL_COMPACT_THRESHOLD) {
            compactCache(false);
        }
    }

    void flushJournal() {
        synchronized (ioLock) {
            flushJournalLocked();
        }
    }

    private void flushJournalLocked() {
        if (pendingJournalCount <= 0 || pendingJournalBuf.size() == 0) {
            pendingJournalCount = 0;
            return;
        }
        File dir = ctx.getFilesDir();
        if (dir != null && !dir.exists()) dir.mkdirs();
        File journal = new File(dir, JOURNAL_FILE);
        FileOutputStream fos = null;
        try {
            fos = new FileOutputStream(journal, true);
            pendingJournalBuf.writeTo(fos);
            fos.flush();
            pendingJournalBuf.reset();
            pendingJournalCount = 0;
        } catch (Throwable ignored) {
        } finally {
            if (fos != null) try { fos.close(); } catch (Throwable ignored2) { }
        }
    }

    private void compactCache(boolean force) {
        synchronized (ioLock) {
            ConcurrentHashMap<String, Result> map = cacheMap;
            if (map == null) {
                flushJournalLocked();
                return;
            }
            File dir = ctx.getFilesDir();
            File journal = new File(dir, JOURNAL_FILE);
            if (!force && journalEntries.get() < JOURNAL_COMPACT_THRESHOLD) return;
            if (journalEntries.get() == 0 && pendingJournalCount == 0 && !journal.exists()) return;
            if (dir != null && !dir.exists()) dir.mkdirs();
            JSONObject snapshot = new JSONObject();
            try {
                for (Map.Entry<String, Result> entry : map.entrySet()) {
                    Result r = entry.getValue();
                    if (r == null) continue;
                    JSONObject o = new JSONObject();
                    o.put("lufs", r.lufs);
                    o.put("peakDb", r.peakDb);
                    o.put("gainDb", r.gainDb);
                    snapshot.put(entry.getKey(), o);
                }
            } catch (Throwable ignored) {
                flushJournalLocked();
                return;
            }
            File target = new File(dir, CACHE_FILE);
            File tmp = new File(dir, CACHE_FILE + ".tmp");
            FileOutputStream fos = null;
            try {
                fos = new FileOutputStream(tmp);
                fos.write(snapshot.toString().getBytes("UTF-8"));
                fos.flush();
                fos.close();
                fos = null;
                if (!tmp.renameTo(target)) {
                    throw new java.io.IOException("rename 失败");
                }
                deleteQuietly(journal);
                pendingJournalBuf.reset();
                pendingJournalCount = 0;
                journalEntries.set(0);
            } catch (Throwable ignored) {
                if (fos != null) try { fos.close(); } catch (Throwable ignored2) { }
                deleteQuietly(tmp);
                flushJournalLocked();
            }
        }
    }

    private Result getOrMeasureBlocking(String path) {
        Result hit = lookupCached(path);
        if (hit != null) return hit;
        File f = new File(path);
        if (!storage.isInsideAllowedRoot(f) || !f.isFile() || f.length() < 512) return null;
        Result measured = measureFile(f);
        if (measured != null) putCache(path, f, measured);
        return measured;
    }

    // ---------------- ITU-R BS.1770-4 解码与测算 ----------------

    private static float round1(double v) {
        return Math.round(v * 10.0) / 10.0f;
    }

    private static double clamp(double v, double lo, double hi) {
        return v < lo ? lo : Math.min(v, hi);
    }

    private static float computeStandardGainDb(double lufs, double peakDb) {
        double raw = clamp(DEFAULT_TARGET_LUFS - lufs, MIN_AUTO_GAIN_DB, MAX_AUTO_GAIN_DB);
        if (raw > 0.0) {
            double maxSafe = Math.max(0.0, LIMITER_CEILING_DB - peakDb) + MAX_LIMITER_DRIVE_DB;
            raw = Math.min(raw, maxSafe);
        }
        return round1(raw);
    }

    private static final class LufsAccumulator {
        int fs;
        int nch;
        int hop;
        double s1b0, s1b1, s1b2, s1a1, s1a2;
        double s2b0, s2b1, s2b2, s2a1, s2a2;
        double[] weights;
        double[] z1a, z1b, z2a, z2b;

        final List<List<Double>> windows = new ArrayList<>();
        List<Double> curSubs = null;
        double blockSum = 0.0;
        int blockCount = 0;
        double totalWeightedEnergy = 0.0;
        long totalFrames = 0;
        double maxAbs = 0.0;

        LufsAccumulator(int sampleRate, int channelCount) {
            configure(sampleRate, channelCount);
        }

        void configure(int sampleRate, int channelCount) {
            int newFs = sampleRate >= 8000 ? sampleRate : 48000;
            int newCh = Math.max(1, channelCount);
            if (newFs == fs && newCh == nch && z1a != null) return;
            fs = newFs;
            nch = newCh;
            hop = Math.max(1, (int) Math.round(fs * 0.1));

            double k1 = Math.tan(Math.PI * 1681.974450955533 / fs);
            double vh = Math.pow(10.0, 3.999843853973347 / 20.0);
            double vb = Math.pow(vh, 0.4996667741545416);
            double q1 = 0.7071752369554196;
            double a01 = 1.0 + k1 / q1 + k1 * k1;
            s1b0 = (vh + (vb * k1) / q1 + k1 * k1) / a01;
            s1b1 = (2.0 * (k1 * k1 - vh)) / a01;
            s1b2 = (vh - (vb * k1) / q1 + k1 * k1) / a01;
            s1a1 = (2.0 * (k1 * k1 - 1.0)) / a01;
            s1a2 = (1.0 - k1 / q1 + k1 * k1) / a01;

            double k2 = Math.tan(Math.PI * 38.13547087602444 / fs);
            double q2 = 0.5003270373238773;
            double a02 = 1.0 + k2 / q2 + k2 * k2;
            s2b0 = 1.0 / a02;
            s2b1 = -2.0 / a02;
            s2b2 = 1.0 / a02;
            s2a1 = (2.0 * (k2 * k2 - 1.0)) / a02;
            s2a2 = (1.0 - k2 / q2 + k2 * k2) / a02;

            weights = new double[nch];
            if (nch == 1) {
                weights[0] = 2.0;
            } else if (nch == 2) {
                weights[0] = 1.0;
                weights[1] = 1.0;
            } else {
                for (int c = 0; c < nch; c++) {
                    if (c <= 2) weights[c] = 1.0;
                    else if (c == 3 && nch >= 6) weights[c] = 0.0;
                    else weights[c] = 1.41;
                }
            }
            z1a = new double[nch];
            z1b = new double[nch];
            z2a = new double[nch];
            z2b = new double[nch];
            startWindow();
        }

        void startWindow() {
            curSubs = new ArrayList<>(128);
            windows.add(curSubs);
            blockSum = 0.0;
            blockCount = 0;
            if (z1a != null) {
                for (int c = 0; c < nch; c++) {
                    z1a[c] = 0.0;
                    z1b[c] = 0.0;
                    z2a[c] = 0.0;
                    z2b[c] = 0.0;
                }
            }
        }

        void feedPcm(ByteBuffer buf, int sizeBytes, boolean isFloat) {
            if (buf == null || sizeBytes <= 0 || nch <= 0) return;
            buf.order(ByteOrder.LITTLE_ENDIAN);
            int bytesPerSample = isFloat ? 4 : 2;
            int frameBytes = bytesPerSample * nch;
            int frames = sizeBytes / frameBytes;
            if (frames <= 0) return;

            if (curSubs == null) startWindow();

            for (int f = 0; f < frames; f++) {
                double framePower = 0.0;
                for (int c = 0; c < nch; c++) {
                    double x = isFloat ? buf.getFloat() : (buf.getShort() / 32768.0);
                    double ax = x < 0.0 ? -x : x;
                    if (ax > maxAbs) maxAbs = ax;
                    double w = weights[c];
                    if (w == 0.0) continue;

                    double y1 = s1b0 * x + z1a[c];
                    z1a[c] = s1b1 * x - s1a1 * y1 + z1b[c];
                    z1b[c] = s1b2 * x - s1a2 * y1;

                    double y2 = s2b0 * y1 + z2a[c];
                    z2a[c] = s2b1 * y1 - s2a1 * y2 + z2b[c];
                    z2b[c] = s2b2 * y1 - s2a2 * y2;

                    framePower += w * y2 * y2;
                }
                blockSum += framePower;
                blockCount++;
                totalWeightedEnergy += framePower;
                totalFrames++;
                if (blockCount == hop) {
                    curSubs.add(blockSum / hop);
                    blockSum = 0.0;
                    blockCount = 0;
                }
            }
        }

        Result finalizeResult() {
            if (totalFrames <= 0) return null;
            double peakDb = maxAbs > 1e-6 ? 20.0 * Math.log10(maxAbs) : -120.0;

            List<Double> gatedBlocks = new ArrayList<>();
            double absSum = 0.0;
            for (List<Double> subs : windows) {
                if (subs == null || subs.size() < 4) continue;
                for (int j = 0; j <= subs.size() - 4; j++) {
                    double z = 0.25 * (subs.get(j) + subs.get(j + 1) + subs.get(j + 2) + subs.get(j + 3));
                    if (z > ABS_GATE_POWER) {
                        gatedBlocks.add(z);
                        absSum += z;
                    }
                }
            }

            double meanPower;
            if (!gatedBlocks.isEmpty()) {
                double zAbs = absSum / gatedBlocks.size();
                double relThreshold = Math.pow(10.0, ((-0.691 + 10.0 * Math.log10(zAbs)) - 10.0 + 0.691) / 10.0);
                double relSum = 0.0;
                int relCnt = 0;
                for (double z : gatedBlocks) {
                    if (z > relThreshold) {
                        relSum += z;
                        relCnt++;
                    }
                }
                if (relCnt == 0) return null;
                meanPower = relSum / relCnt;
            } else {
                double fallbackPower = totalWeightedEnergy / totalFrames;
                if (!(fallbackPower > ABS_GATE_POWER)) return null;
                meanPower = fallbackPower;
            }

            if (!(meanPower > 0.0) || Double.isNaN(meanPower) || Double.isInfinite(meanPower)) return null;
            double lufs = -0.691 + 10.0 * Math.log10(meanPower);
            if (Double.isNaN(lufs) || Double.isInfinite(lufs)) return null;

            float rLufs = round1(lufs);
            float rPeak = round1(peakDb);
            float gain = computeStandardGainDb(rLufs, rPeak);
            return new Result(rLufs, rPeak, gain);
        }
    }

    private Result measureFile(File f) {
        MediaExtractor ex = null;
        MediaCodec codec = null;
        try {
            ex = new MediaExtractor();
            ex.setDataSource(f.getAbsolutePath());
            int audioIdx = -1;
            MediaFormat fmt = null;
            String mime = null;
            int nTracks = ex.getTrackCount();
            for (int i = 0; i < nTracks; i++) {
                MediaFormat tf = ex.getTrackFormat(i);
                String m = tf.getString(MediaFormat.KEY_MIME);
                if (m != null && m.startsWith("audio/")) {
                    audioIdx = i;
                    fmt = tf;
                    mime = m;
                    break;
                }
            }
            if (audioIdx < 0 || fmt == null || mime == null) return null;
            ex.selectTrack(audioIdx);

            int sr = fmt.containsKey(MediaFormat.KEY_SAMPLE_RATE) ? fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE) : 44100;
            int ch = fmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT) ? fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT) : 2;
            long durUs = fmt.containsKey(MediaFormat.KEY_DURATION) ? fmt.getLong(MediaFormat.KEY_DURATION) : -1L;

            codec = MediaCodec.createDecoderByType(mime);
            codec.configure(fmt, null, null, 0);
            codec.start();

            LufsAccumulator acc = new LufsAccumulator(sr, ch);
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean[] isFloatHolder = new boolean[]{false};
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && fmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                try {
                    isFloatHolder[0] = fmt.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT;
                } catch (Throwable ignored) { }
            }

            if (durUs > LONG_TRACK_THRESHOLD_US) {
                long deadline = System.currentTimeMillis() + 4500L;
                long firstTarget = Math.round(durUs * SAMPLE_RATIOS[0]);
                boolean seekOk = decodeWindow(ex, codec, info, acc, isFloatHolder, firstTarget, WINDOW_DECODE_US, SEEK_WARMUP_SKIP_US, deadline);
                if (!seekOk || acc.totalFrames == 0) {
                    ex.seekTo(0, MediaExtractor.SEEK_TO_CLOSEST_SYNC);
                    codec.flush();
                    acc.startWindow();
                    decodeWindow(ex, codec, info, acc, isFloatHolder, 0L, FALLBACK_MAX_DECODE_US, 0L, deadline);
                } else {
                    for (int w = 1; w < SAMPLE_RATIOS.length; w++) {
                        if (System.currentTimeMillis() > deadline) break;
                        acc.startWindow();
                        long target = Math.round(durUs * SAMPLE_RATIOS[w]);
                        decodeWindow(ex, codec, info, acc, isFloatHolder, target, WINDOW_DECODE_US, SEEK_WARMUP_SKIP_US, deadline);
                    }
                }
            } else {
                long deadline = System.currentTimeMillis() + 4000L;
                decodeWindow(ex, codec, info, acc, isFloatHolder, 0L, SHORT_MAX_DECODE_US, 0L, deadline);
            }

            return acc.finalizeResult();
        } catch (Throwable t) {
            Log.w(TAG, "MediaCodec LUFS 解码失败: " + f.getName(), t);
            return null;
        } finally {
            if (codec != null) {
                try { codec.stop(); } catch (Throwable ignored) { }
                try { codec.release(); } catch (Throwable ignored) { }
            }
            if (ex != null) {
                try { ex.release(); } catch (Throwable ignored) { }
            }
        }
    }

    private static boolean decodeWindow(
            MediaExtractor ex,
            MediaCodec codec,
            MediaCodec.BufferInfo info,
            LufsAccumulator acc,
            boolean[] isFloatHolder,
            long startUs,
            long maxDecodeUs,
            long skipInitialUs,
            long deadlineMs
    ) {
        if (startUs > 0) {
            ex.seekTo(startUs, MediaExtractor.SEEK_TO_CLOSEST_SYNC);
            codec.flush();
            if (ex.getSampleTime() < 0) return false;
        }
        boolean inputEos = false;
        boolean outputEos = false;
        long skippedUs = 0L;
        long decodedUs = 0L;
        int idleTries = 0;

        while (!outputEos && System.currentTimeMillis() <= deadlineMs) {
            if (!inputEos) {
                int inIdx = codec.dequeueInputBuffer(5000L);
                if (inIdx >= 0) {
                    ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                    if (inBuf != null) {
                        int sampleSize = ex.readSampleData(inBuf, 0);
                        if (sampleSize < 0) {
                            codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputEos = true;
                        } else {
                            long pts = ex.getSampleTime();
                            codec.queueInputBuffer(inIdx, 0, sampleSize, Math.max(0L, pts), 0);
                            ex.advance();
                        }
                    }
                }
            }

            int outIdx = codec.dequeueOutputBuffer(info, 5000L);
            if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (inputEos && ++idleTries > 40) break;
            } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                idleTries = 0;
                MediaFormat outFmt = codec.getOutputFormat();
                int newSr = outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE) ? outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE) : acc.fs;
                int newCh = outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT) ? outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT) : acc.nch;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && outFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                    try {
                        isFloatHolder[0] = outFmt.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT;
                    } catch (Throwable ignored) { }
                }
                acc.configure(newSr, newCh);
            } else if (outIdx >= 0) {
                idleTries = 0;
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                    outputEos = true;
                }
                if (info.size > 0) {
                    int bytesPerFrame = (isFloatHolder[0] ? 4 : 2) * acc.nch;
                    long framesHere = bytesPerFrame > 0 ? info.size / bytesPerFrame : 0L;
                    long frameDurUs = (framesHere > 0 && acc.fs > 0) ? (framesHere * 1_000_000L) / acc.fs : 0L;
                    if (skippedUs < skipInitialUs) {
                        skippedUs += frameDurUs;
                    } else {
                        ByteBuffer outBuf = codec.getOutputBuffer(outIdx);
                        if (outBuf != null) {
                            outBuf.position(info.offset);
                            outBuf.limit(info.offset + info.size);
                            ByteBuffer dup = outBuf.slice();
                            acc.feedPcm(dup, info.size, isFloatHolder[0]);
                            decodedUs += frameDurUs;
                        }
                    }
                }
                codec.releaseOutputBuffer(outIdx, false);
                if (decodedUs >= maxDecodeUs) break;
            }
        }
        return true;
    }
}
