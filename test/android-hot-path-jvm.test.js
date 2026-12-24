'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const JAVA_DIR = path.join(ROOT, 'android/app/java/com/phis/musicplay')

function writeStub(workDir, rel, content) {
  const full = path.join(workDir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf8')
  return full
}

function generateAndroidStubs(workDir) {
  return [
    writeStub(workDir, 'src/android/Manifest.java', String.raw`package android;
public final class Manifest {
  public static final class permission {
    public static final String READ_MEDIA_AUDIO = "android.permission.READ_MEDIA_AUDIO";
    public static final String READ_EXTERNAL_STORAGE = "android.permission.READ_EXTERNAL_STORAGE";
    public static final String MANAGE_EXTERNAL_STORAGE = "android.permission.MANAGE_EXTERNAL_STORAGE";
    public static final String POST_NOTIFICATIONS = "android.permission.POST_NOTIFICATIONS";
    public static final String SYSTEM_ALERT_WINDOW = "android.permission.SYSTEM_ALERT_WINDOW";
  }
}`),
    writeStub(workDir, 'src/android/content/Context.java', String.raw`package android.content;
import java.io.File;
import android.content.pm.PackageManager;
import android.content.res.Resources;
public class Context {
  public static final String ACTIVITY_SERVICE = "activity";
  public static final String BATTERY_SERVICE = "battery";
  public static final String POWER_SERVICE = "power";
  private File extDir;
  private File filesDir;
  private File cacheDir;
  public void setTestDirs(File ext, File files, File cache) { this.extDir = ext; this.filesDir = files; this.cacheDir = cache; }
  public File getExternalFilesDir(String type) { return extDir; }
  public File getFilesDir() { return filesDir; }
  public File getCacheDir() { return cacheDir; }
  public Context getApplicationContext() { return this; }
  public String getPackageName() { return "com.phis.musicplay"; }
  public PackageManager getPackageManager() { return new PackageManager(); }
  public Resources getResources() { return new Resources(); }
  public Object getSystemService(String name) { return null; }
  public int checkSelfPermission(String perm) { return PackageManager.PERMISSION_GRANTED; }
  public ContentResolver getContentResolver() { return new ContentResolver(); }
  public void startActivity(Intent i) {}
}`),
    writeStub(workDir, 'src/android/app/Activity.java', `package android.app;
import android.content.Context;
public class Activity extends Context {}`),
    writeStub(workDir, 'src/android/app/ActivityManager.java', `package android.app;
public class ActivityManager {
  public int getMemoryClass() { return 256; }
  public boolean isLowRamDevice() { return false; }
}`),
    writeStub(workDir, 'src/android/content/ContentResolver.java', `package android.content;
import android.net.Uri;
public class ContentResolver {
  public int delete(Uri uri, String where, String[] args) { return 0; }
}`),
    writeStub(workDir, 'src/android/content/Intent.java', `package android.content;
import android.net.Uri;
public class Intent {
  public static final int FLAG_ACTIVITY_NEW_TASK = 1;
  public Intent(String action) {}
  public Intent setData(Uri u) { return this; }
  public Intent addFlags(int f) { return this; }
}`),
    writeStub(workDir, 'src/android/content/SharedPreferences.java', `package android.content;
import java.util.*;
public interface SharedPreferences {
  Map<String, ?> getAll();
  String getString(String key, String defValue);
  Editor edit();
  interface Editor {
    Editor putString(String key, String value);
    Editor remove(String key);
    void apply();
  }
}`),
    writeStub(workDir, 'src/android/content/pm/PackageInfo.java', `package android.content.pm;
public class PackageInfo {
  public String packageName = "com.phis.musicplay";
  public String versionName = "1.0.19";
  public int versionCode = 19;
}`),
    writeStub(workDir, 'src/android/content/pm/PackageManager.java', `package android.content.pm;
public class PackageManager {
  public static final int PERMISSION_GRANTED = 0;
  public PackageInfo getPackageInfo(String pkg, int flags) { return new PackageInfo(); }
}`),
    writeStub(workDir, 'src/android/content/res/Configuration.java', `package android.content.res;
public class Configuration {
  public int smallestScreenWidthDp = 360;
  public int orientation = 1;
}`),
    writeStub(workDir, 'src/android/content/res/Resources.java', `package android.content.res;
import android.util.DisplayMetrics;
public class Resources {
  public DisplayMetrics getDisplayMetrics() { return new DisplayMetrics(); }
  public Configuration getConfiguration() { return new Configuration(); }
}`),
    writeStub(workDir, 'src/android/graphics/Bitmap.java', `package android.graphics;
import java.io.OutputStream;
public class Bitmap {
  public enum Config { RGB_565 }
  public enum CompressFormat { JPEG }
  public int getWidth() { return 1; }
  public int getHeight() { return 1; }
  public boolean compress(CompressFormat f, int q, OutputStream os) { return false; }
  public static Bitmap createScaledBitmap(Bitmap src, int w, int h, boolean filter) { return src; }
  public void recycle() {}
}`),
    writeStub(workDir, 'src/android/graphics/BitmapFactory.java', `package android.graphics;
public class BitmapFactory {
  public static class Options {
    public boolean inJustDecodeBounds;
    public int outWidth;
    public int outHeight;
    public int inSampleSize;
    public Bitmap.Config inPreferredConfig;
  }
  public static Bitmap decodeByteArray(byte[] data, int off, int len, Options opts) { return null; }
}`),
    writeStub(workDir, 'src/android/media/AudioFormat.java', `package android.media;
public class AudioFormat { public static final int ENCODING_PCM_FLOAT = 4; }`),
    writeStub(workDir, 'src/android/media/MediaCodec.java', `package android.media;
import java.nio.ByteBuffer;
public class MediaCodec {
  public static final int INFO_TRY_AGAIN_LATER = -1;
  public static final int INFO_OUTPUT_FORMAT_CHANGED = -2;
  public static final int BUFFER_FLAG_END_OF_STREAM = 4;
  public static class BufferInfo { public int offset; public int size; public long presentationTimeUs; public int flags; }
  public static MediaCodec createDecoderByType(String mime) { throw new UnsupportedOperationException(); }
  public void configure(MediaFormat f, Object s, Object c, int flags) {}
  public void start() {}
  public void flush() {}
  public void stop() {}
  public void release() {}
  public int dequeueInputBuffer(long t) { return -1; }
  public ByteBuffer getInputBuffer(int idx) { return null; }
  public ByteBuffer[] getInputBuffers() { return null; }
  public void queueInputBuffer(int i, int o, int s, long pts, int f) {}
  public int dequeueOutputBuffer(BufferInfo info, long t) { return -1; }
  public ByteBuffer getOutputBuffer(int idx) { return null; }
  public ByteBuffer[] getOutputBuffers() { return null; }
  public void releaseOutputBuffer(int idx, boolean render) {}
  public MediaFormat getOutputFormat() { return new MediaFormat(); }
}`),
    writeStub(workDir, 'src/android/media/MediaExtractor.java', `package android.media;
import java.nio.ByteBuffer;
public class MediaExtractor {
  public static final int SEEK_TO_CLOSEST_SYNC = 2;
  public void setDataSource(String p) {}
  public int getTrackCount() { return 0; }
  public MediaFormat getTrackFormat(int i) { return new MediaFormat(); }
  public void selectTrack(int i) {}
  public void seekTo(long t, int m) {}
  public int readSampleData(ByteBuffer b, int off) { return -1; }
  public long getSampleTime() { return 0; }
  public boolean advance() { return false; }
  public void release() {}
}`),
    writeStub(workDir, 'src/android/media/MediaFormat.java', `package android.media;
public class MediaFormat {
  public static final String KEY_MIME = "mime";
  public static final String KEY_SAMPLE_RATE = "sample-rate";
  public static final String KEY_CHANNEL_COUNT = "channel-count";
  public static final String KEY_DURATION = "durationUs";
  public static final String KEY_PCM_ENCODING = "pcm-encoding";
  public boolean containsKey(String k) { return false; }
  public String getString(String k) { return null; }
  public int getInteger(String k) { return 0; }
  public long getLong(String k) { return 0; }
}`),
    writeStub(workDir, 'src/android/media/MediaMetadataRetriever.java', `package android.media;
public class MediaMetadataRetriever {
  public static final int METADATA_KEY_BITRATE = 20;
  public void setDataSource(String p) {}
  public byte[] getEmbeddedPicture() { return null; }
  public String extractMetadata(int k) { return null; }
  public void release() {}
}`),
    writeStub(workDir, 'src/android/media/MediaScannerConnection.java', `package android.media;
import android.content.Context;
public class MediaScannerConnection {
  public static void scanFile(Context c, String[] p, String[] m, Object cb) {}
}`),
    writeStub(workDir, 'src/android/net/Uri.java', `package android.net;
public class Uri { public static Uri parse(String s) { return new Uri(); } }`),
    writeStub(workDir, 'src/android/os/BatteryManager.java', `package android.os;
public class BatteryManager {
  public static final int BATTERY_PROPERTY_CAPACITY = 4;
  public int getIntProperty(int id) { return 100; }
}`),
    writeStub(workDir, 'src/android/os/Build.java', `package android.os;
public class Build {
  public static final String MANUFACTURER = "Test";
  public static final String MODEL = "JVM";
  public static final String DEVICE = "jvm";
  public static final String PRODUCT = "jvm";
  public static final String FINGERPRINT = "test";
  public static final String[] SUPPORTED_ABIS = new String[]{"arm64-v8a"};
  public static class VERSION {
    public static final String RELEASE = "14";
    public static final int SDK_INT = 34;
  }
  public static class VERSION_CODES {
    public static final int N = 24;
    public static final int LOLLIPOP = 21;
  }
}`),
    writeStub(workDir, 'src/android/os/Environment.java', `package android.os;
import java.io.File;
public class Environment {
  public static final String DIRECTORY_MUSIC = "Music";
  public static File TEST_ROOT = new File(System.getProperty("java.io.tmpdir"));
  public static File getExternalStoragePublicDirectory(String t) { return new File(TEST_ROOT, t); }
  public static File getDataDirectory() { return TEST_ROOT; }
  public static boolean isExternalStorageManager() { return true; }
}`),
    writeStub(workDir, 'src/android/os/PowerManager.java', `package android.os;
public class PowerManager { public boolean isPowerSaveMode() { return false; } }`),
    writeStub(workDir, 'src/android/os/Process.java', `package android.os;
public class Process { public static int myPid() { return 1; } }`),
    writeStub(workDir, 'src/android/os/StatFs.java', `package android.os;
public class StatFs {
  public StatFs(String p) {}
  public long getAvailableBytes() { return 1024L * 1024 * 1024; }
  public long getTotalBytes() { return 2048L * 1024 * 1024; }
}`),
    writeStub(workDir, 'src/android/provider/MediaStore.java', `package android.provider;
import android.net.Uri;
public class MediaStore {
  public static class MediaColumns { public static final String DATA = "_data"; }
  public static class Audio { public static class Media { public static final Uri EXTERNAL_CONTENT_URI = new Uri(); } }
}`),
    writeStub(workDir, 'src/android/provider/Settings.java', `package android.provider;
public class Settings {
  public static final String ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION = "a";
  public static final String ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION = "b";
}`),
    writeStub(workDir, 'src/android/util/Base64.java', `package android.util;
public class Base64 {
  public static final int NO_WRAP = 2;
  public static String encodeToString(byte[] b, int f) { return java.util.Base64.getEncoder().encodeToString(b); }
}`),
    writeStub(workDir, 'src/android/util/DisplayMetrics.java', `package android.util;
public class DisplayMetrics { public int widthPixels=1080, heightPixels=2400, densityDpi=420; public float density=2.6f, scaledDensity=2.6f, xdpi=420, ydpi=420; }`),
    writeStub(workDir, 'src/android/util/Log.java', `package android.util;
public class Log {
  public static int i(String t, String m) { return 0; }
  public static int w(String t, String m) { return 0; }
  public static int w(String t, String m, Throwable tr) { return 0; }
}`),
    writeStub(workDir, 'src/android/webkit/WebSettings.java', `package android.webkit;
import android.content.Context;
public class WebSettings { public static String getDefaultUserAgent(Context c) { return "TestUA"; } }`),
    writeStub(workDir, 'src/android/webkit/WebView.java', `package android.webkit;
import android.content.pm.PackageInfo;
public class WebView { public static PackageInfo getCurrentWebViewPackage() { return new PackageInfo(); } }`),
    writeStub(workDir, 'src/org/json/JSONArray.java', `package org.json;
import java.util.*;
public class JSONArray {
  private final List<Object> items = new ArrayList<>();
  public JSONArray(String s) {}
  public int length() { return items.size(); }
  public String optString(int i, String d) { return i < items.size() ? String.valueOf(items.get(i)) : d; }
}`),
    writeStub(workDir, 'src/org/json/JSONObject.java', String.raw`package org.json;
import java.util.*;
public class JSONObject {
  private final Map<String, Object> map = new LinkedHashMap<>();
  public JSONObject() {}
  public JSONObject(String s) {}
  public JSONObject put(String k, Object v) { map.put(k, v); return this; }
  public JSONObject put(String k, int v) { map.put(k, v); return this; }
  public JSONObject put(String k, double v) { map.put(k, v); return this; }
  public JSONObject put(String k, boolean v) { map.put(k, v); return this; }
  public boolean has(String k) { return map.containsKey(k); }
  public Iterator<String> keys() { return map.keySet().iterator(); }
  public JSONObject optJSONObject(String k) { Object v = map.get(k); return v instanceof JSONObject ? (JSONObject) v : null; }
  public String optString(String k, String d) { Object v = map.get(k); return v == null ? d : String.valueOf(v); }
  public double optDouble(String k, double d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).doubleValue() : d; }
  public static String quote(String d) { return d == null ? "\"\"" : "\"" + d.replace("\\", "\\\\").replace("\"", "\\\"") + "\""; }
  public String toString() {
    StringBuilder sb = new StringBuilder("{");
    boolean first = true;
    for (Map.Entry<String, Object> e : map.entrySet()) {
      if (!first) sb.append(',');
      first = false;
      sb.append(quote(e.getKey())).append(':');
      Object v = e.getValue();
      if (v instanceof String) sb.append(quote((String) v));
      else sb.append(String.valueOf(v));
    }
    return sb.append('}').toString();
  }
}`),
    writeStub(workDir, 'src/com/phis/musicplay/AudioStore.java', `package com.phis.musicplay;
import android.content.Context;
import java.io.File;
import java.util.*;
public class AudioStore {
  public static File TEST_ROOT = new File(System.getProperty("java.io.tmpdir"));
  public static File rootDir() { return TEST_ROOT; }
  public static File publicMusicDir() { return TEST_ROOT; }
  public static File privateDir(Context c) { return new File(c.getExternalFilesDir(null), "music"); }
  public static File pickWritableDir(Context c) { return TEST_ROOT; }
  public static String listJson(Context c) { return "[]"; }
  public static int rescan(Context c) { return 0; }
  public static boolean mediaStoreOk() { return true; }
  public static void clearTagCache(Context c) {}
  public static int lastCount() { return 0; }
  public static String diagJson(Context c) { return "{}"; }
  public static boolean isAudio(String n) { return n.endsWith(".mp3"); }
  public static List<File> deduplicateRoots(File... fs) { return Arrays.asList(fs); }
  public static boolean isSameOrChild(File a, File b) { return false; }
  public static boolean setCustomRootDir(Context c, String s) { return true; }
}`),
    writeStub(workDir, 'src/com/phis/musicplay/PlaybackService.java', `package com.phis.musicplay;
public class PlaybackService {
  public static String buildTagText = "test";
  public static String diagState() { return "idle"; }
}`),
    writeStub(workDir, 'src/com/phis/musicplay/LyricsOverlay.java', `package com.phis.musicplay;
import android.content.Context;
public class LyricsOverlay {
  public static LyricsOverlay get(Context c) { return new LyricsOverlay(); }
  public String diagState() { return "off"; }
}`),
  ]
}

test('Android JVM 单测：BridgeStorage 歌词 O(1) 索引、Mp3LoudnessEstimator 批量日志刷盘、Diag 异步队列与屏障落盘', (t) => {
  const javacCheck = spawnSync('javac', ['-version'], { encoding: 'utf8' })
  if (javacCheck.error || javacCheck.status !== 0) {
    t.skip('当前环境未安装 JDK (javac)，跳过 JVM 单测')
    return
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-hotpath-jvm-'))
  try {
    const stubs = generateAndroidStubs(workDir)
    const testDriver = writeStub(workDir, 'src/com/phis/musicplay/HotPathCacheTest.java', String.raw`package com.phis.musicplay;

import android.app.Activity;
import android.content.SharedPreferences;
import android.os.Environment;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

public class HotPathCacheTest {

  static class CountingPrefs implements SharedPreferences {
    final ConcurrentHashMap<String, String> m = new ConcurrentHashMap<>();
    final AtomicInteger getAllCalls = new AtomicInteger(0);
    final AtomicInteger getStringCalls = new AtomicInteger(0);

    public Map<String, ?> getAll() {
      getAllCalls.incrementAndGet();
      return new HashMap<>(m);
    }

    public String getString(String k, String d) {
      getStringCalls.incrementAndGet();
      String v = m.get(k);
      return v != null ? v : d;
    }

    public Editor edit() {
      return new Editor() {
        final Map<String, String> adds = new HashMap<>();
        final Set<String> rems = new HashSet<>();
        public Editor putString(String k, String v) { adds.put(k, v); rems.remove(k); return this; }
        public Editor remove(String k) { rems.add(k); adds.remove(k); return this; }
        public void apply() {
          for (String k : rems) m.remove(k);
          m.putAll(adds);
        }
      };
    }
  }

  static void assertTrue(boolean cond, String msg) {
    if (!cond) throw new AssertionError(msg);
  }

  static String readAll(File f) throws Exception {
    BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), "UTF-8"));
    try {
      StringBuilder sb = new StringBuilder();
      String line;
      while ((line = br.readLine()) != null) sb.append(line).append('\n');
      return sb.toString();
    } finally {
      br.close();
    }
  }

  static int countLines(File f) throws Exception {
    if (!f.exists()) return 0;
    BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), "UTF-8"));
    try {
      int n = 0;
      while (br.readLine() != null) n++;
      return n;
    } finally {
      br.close();
    }
  }

  public static void main(String[] args) throws Exception {
    File baseDir = new File(args[0]);
    File extDir = new File(baseDir, "ext"); extDir.mkdirs();
    File filesDir = new File(baseDir, "files"); filesDir.mkdirs();
    File cacheDir = new File(baseDir, "cache"); cacheDir.mkdirs();
    File musicDir = new File(baseDir, "music"); musicDir.mkdirs();
    Environment.TEST_ROOT = musicDir;
    AudioStore.TEST_ROOT = musicDir;

    Activity act = new Activity();
    act.setTestDirs(extDir, filesDir, cacheDir);
    CountingPrefs sp = new CountingPrefs();
    BridgeStorage storage = new BridgeStorage(act, sp, null);

    // ---- 1. BridgeStorage: O(1) lazy base-name lyric index ----
    for (int i = 0; i < 250; i++) {
      boolean ok = storage.saveLyric("/music/dirA/song_" + i + ".mp3", "[00:01.00] lyric " + i);
      assertTrue(ok, "saveLyric failed at " + i);
    }
    sp.getAllCalls.set(0);
    sp.getStringCalls.set(0);

    // First lookup lazily builds index once via sp.getAll()
    String first = storage.loadLyricByBase("/other/song_249.flac");
    assertTrue(first != null && first.contains("lyric 249"), "first loadLyricByBase mismatch");
    assertTrue(sp.getAllCalls.get() == 1, "index should build once via getAll(), got " + sp.getAllCalls.get());
    assertTrue(sp.getStringCalls.get() == 0, "loadLyricByBase must not scan SharedPreferences per file");

    // Repeated lookups hit memory index in O(1) without calling getAll() or getString()
    long tLyric0 = System.nanoTime();
    for (int i = 0; i < 50; i++) {
      int idx = 200 + (i % 50);
      String txt = storage.loadLyricByBase("/other/song_" + idx + ".flac");
      assertTrue(txt != null && txt.contains("lyric " + idx), "repeated lookup failed for " + idx);
    }
    double lyricMs = (System.nanoTime() - tLyric0) / 1e6;
    assertTrue(sp.getAllCalls.get() == 1, "repeated lookups must not rebuild index");
    assertTrue(sp.getStringCalls.get() == 0, "repeated lookups must not query sp.getString()");

    // saveLyric updates live index
    assertTrue(storage.saveLyric("/music/dirB/fresh_track.mp3", "[00:02.00] fresh"), "save fresh failed");
    String fresh = storage.loadLyricByBase("/another/fresh_track.wav");
    assertTrue(fresh != null && fresh.contains("fresh"), "live saveLyric index update failed");

    // deletePrivateLyric removes file and index entry
    assertTrue(storage.deletePrivateLyric("/another/fresh_track.wav"), "deletePrivateLyric failed");
    assertTrue(storage.loadLyricByBase("/another/fresh_track.wav") == null, "deleted lyric must return null");

    // ---- 2. Mp3LoudnessEstimator: batched journal append, validatedPathCache, & safeJsQuote ----
    final List<String> evalLog = Collections.synchronizedList(new ArrayList<String>());
    BridgeNet.JsEval evalRecorder = new BridgeNet.JsEval() {
      public void eval(String js) { evalLog.add(js); }
    };
    Mp3LoudnessEstimator est = new Mp3LoudnessEstimator(act, storage, evalRecorder);
    Mp3LoudnessEstimator.Result sampleRes = new Mp3LoudnessEstimator.Result(-14.2f, -1.0f, 0.2f);
    File journalFile = new File(filesDir, "loudness-cache-v1.ndjson");

    // JS line-separator escaping check (\u2028 / \u2029)
    String quotedSpecial = BridgeNet.safeJsQuote("a\u2028b\u2029c\"\\");
    assertTrue(quotedSpecial.indexOf('\u2028') < 0 && quotedSpecial.indexOf('\u2029') < 0,
        "safeJsQuote must strip raw U+2028/U+2029");
    assertTrue(quotedSpecial.contains("\\u2028") && quotedSpecial.contains("\\u2029"),
        "safeJsQuote must escape U+2028/U+2029");

    File sepFile = new File(musicDir, "line\u2028sep\u2029song.mp3");
    try {
      FileOutputStream sfos = new FileOutputStream(sepFile);
      sfos.write(new byte[512]);
      sfos.close();
      est.putCache(sepFile, sampleRes);
      evalLog.clear();
      est.analyzeAsync(sepFile.getAbsolutePath());
      assertTrue(evalLog.size() == 1, "cached analyzeAsync must emit 1 JS callback, got " + evalLog.size());
      String cb = evalLog.get(0);
      assertTrue(cb.indexOf('\u2028') < 0 && cb.indexOf('\u2029') < 0,
          "loudness callback must not contain raw U+2028/U+2029");
      assertTrue(cb.contains("\\u2028") && cb.contains("\\u2029"),
          "loudness callback must escape U+2028/U+2029");
    } catch (Exception fsUnsupported) {
      // Some filesystems reject control/separator chars in filenames; safeJsQuote was verified above.
    }

    // First 10 entries remain buffered in memory (no disk open/close yet)
    for (int i = 0; i < 10; i++) {
      est.appendJournalEntry("/music/pre_" + i + ".mp3|1024|1000", sampleRes);
    }
    assertTrue(!journalFile.exists() || journalFile.length() == 0, "10 entries should stay buffered before batch threshold");

    // Next 15 entries reach threshold (25) and flush as a single batch
    for (int i = 10; i < 25; i++) {
      est.appendJournalEntry("/music/pre_" + i + ".mp3|1024|1000", sampleRes);
    }
    assertTrue(countLines(journalFile) == 25, "expected 25 lines after first batch flush, got " + countLines(journalFile));

    // Clear and benchmark 100-track journal append
    est.clearCache();
    long tJournal0 = System.nanoTime();
    for (int i = 0; i < 100; i++) {
      est.appendJournalEntry("/music/track_" + i + ".mp3|1024|1000", sampleRes);
    }
    double journalMs = (System.nanoTime() - tJournal0) / 1e6;
    assertTrue(countLines(journalFile) == 100, "expected 100 lines after 4 batch flushes, got " + countLines(journalFile));

    // Remainder (< 25) is flushed explicitly via flushJournal()
    est.appendJournalEntry("/music/tail_1.mp3|1024|1000", sampleRes);
    assertTrue(countLines(journalFile) == 100, "101st entry should stay buffered until flush");
    est.flushJournal();
    assertTrue(countLines(journalFile) == 101, "flushJournal() must write buffered tail entry");

    // Security check: outside-root path is still rejected by lookupCached
    File outsideFile = new File(baseDir, "outside.mp3");
    FileOutputStream outFos = new FileOutputStream(outsideFile);
    outFos.write(new byte[1024]);
    outFos.close();
    assertTrue(est.loudnessInfoJson(outsideFile.getAbsolutePath()).contains("\"measured\":false"), "outside-root path must be rejected");

    // Invalidation check: replacing audio file at same path (size/mtime changed) must invalidate validatedPathCache
    File replacedFile = new File(musicDir, "replaced.mp3");
    FileOutputStream repFos1 = new FileOutputStream(replacedFile);
    repFos1.write(new byte[1024]);
    repFos1.close();
    replacedFile.setLastModified(100000L);
    est.putCache(replacedFile, new Mp3LoudnessEstimator.Result(-12.5f, -0.5f, -1.5f));
    assertTrue(est.loudnessInfoJson(replacedFile.getAbsolutePath()).contains("\"measured\":true"), "initial cached entry must hit");
    FileOutputStream repFos2 = new FileOutputStream(replacedFile);
    repFos2.write(new byte[2048]);
    repFos2.close();
    replacedFile.setLastModified(200000L);
    assertTrue(est.loudnessInfoJson(replacedFile.getAbsolutePath()).contains("\"measured\":false"), "replaced file with new size/mtime must invalidate validatedPathCache");
    // Re-cache updated entry and verify hit
    est.putCache(replacedFile, new Mp3LoudnessEstimator.Result(-16.0f, -2.0f, 2.0f));
    String updatedInfo = est.loudnessInfoJson(replacedFile.getAbsolutePath());
    assertTrue(updatedInfo.contains("\"measured\":true") && updatedInfo.contains("-16"), "updated entry must cache new loudness");

    // ---- 3. Diag: non-blocking write, ordering, rotation, and flush before export/clear ----
    Diag.attach(act);
    Diag.clear(act);

    long tDiag0 = System.nanoTime();
    for (int i = 0; i < 200; i++) {
      Diag.write("bench", "seq=" + i);
    }
    double diagMs = (System.nanoTime() - tDiag0) / 1e6;

    // Export must flush all 200 queued lines before reading session.log
    String zipPath = Diag.export(act);
    assertTrue(zipPath != null && !zipPath.isEmpty() && new File(zipPath).isFile(), "Diag.export must produce zip");
    String sessionInZip = null;
    ZipInputStream zis = new ZipInputStream(new FileInputStream(zipPath));
    try {
      ZipEntry ze;
      while ((ze = zis.getNextEntry()) != null) {
        if ("session.log".equals(ze.getName())) {
          BufferedReader br = new BufferedReader(new InputStreamReader(zis, "UTF-8"));
          StringBuilder sb = new StringBuilder();
          String ln;
          while ((ln = br.readLine()) != null) sb.append(ln).append('\n');
          sessionInZip = sb.toString();
          break;
        }
      }
    } finally {
      zis.close();
    }
    assertTrue(sessionInZip != null, "export zip must contain session.log");
    int prevPos = -1;
    for (int i = 0; i < 200; i++) {
      String needle = "bench: seq=" + i + "\n";
      int pos = sessionInZip.indexOf(needle);
      assertTrue(pos > prevPos, "Diag lines missing or out of order at seq=" + i);
      prevPos = pos;
    }

    // Rotation at maxLogBytes
    long origMax = Diag.maxLogBytes;
    try {
      Diag.clear(act);
      Diag.maxLogBytes = 512L;
      for (int i = 0; i < 40; i++) {
        Diag.write("rot", "padding-rotation-line-" + i + "-0123456789abcdef");
      }
      Diag.flush();
      File dDir = Diag.dir(act);
      assertTrue(new File(dDir, "session.log").exists(), "session.log must exist after rotation");
      assertTrue(new File(dDir, "session1.log").exists(), "session1.log must exist after rotation");
    } finally {
      Diag.maxLogBytes = origMax;
    }

    // Diag.clear() flushes pending writes before deleting session.log
    for (int i = 0; i < 20; i++) Diag.write("preclear", "msg-" + i);
    Diag.clear(act);
    Diag.flush();
    String afterClear = readAll(new File(Diag.dir(act), "session.log"));
    assertTrue(!afterClear.contains("preclear: msg-"), "Diag.clear() must flush and delete pre-clear logs");

    storage.shutdown();
    est.shutdown();
    System.out.printf(Locale.US, "HotPathCacheTest OK | AFTER: lyric50x250=%.3fms journal100=%.3fms diag200=%.3fms%n", lyricMs, journalMs, diagMs);
  }
}
`)

    const sources = [
      ...stubs,
      path.join(JAVA_DIR, 'PlaybackPathGuard.java'),
      path.join(JAVA_DIR, 'BridgeNet.java'),
      path.join(JAVA_DIR, 'BridgeStorage.java'),
      path.join(JAVA_DIR, 'Mp3LoudnessEstimator.java'),
      path.join(JAVA_DIR, 'Diag.java'),
      testDriver,
    ]
    const classesDir = path.join(workDir, 'classes')
    fs.mkdirSync(classesDir, { recursive: true })

    const compile = spawnSync(
      'javac',
      ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-d', classesDir, ...sources],
      { encoding: 'utf8' },
    )
    assert.equal(compile.status, 0, `javac 编译失败:\n${compile.stderr}\n${compile.stdout}`)

    const dataDir = path.join(workDir, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    const run = spawnSync(
      'java',
      ['-cp', classesDir, 'com.phis.musicplay.HotPathCacheTest', dataDir],
      { encoding: 'utf8' },
    )
    assert.equal(run.status, 0, `HotPathCacheTest 失败:\n${run.stderr}\n${run.stdout}`)
    assert.match(run.stdout, /HotPathCacheTest OK/)
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
})
