package com.phis.musicplay;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.MediaMetadataRetriever;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 前台播放服务：现在只是「壳」——播放动作全部交给 {@link PlayerEngine}（单线程串行），
 * 本类负责：MediaSession、通知栏、音频焦点、WakeLock、把状态推给网页。
 *
 * 解耦要点：本类不再直接持有/操作 MediaPlayer。
 */
public class PlaybackService extends Service {

    private static final String TAG = "MusicPlay";

    public static final String CH_ID = "mp_playback";
    public static final int NOTI_ID = 1001;
    public static final String ACTION_TOGGLE_LIKE = "ACTION_TOGGLE_LIKE";
    public static final String ACTION_TOGGLE_LYRICS = "ACTION_TOGGLE_LYRICS";
    private static final int COVER_MAX_DIM = 512;
    private static final int MAX_COVER_DOWNLOAD_BYTES = 15 * 1024 * 1024;

    public static volatile PlaybackService instance;
    /** 服务未就绪时的待播放请求（带代际，避免旧请求覆盖新请求） */
    private static String[] pending = null;
    private static String pendingAction = null;
    private static String lastSnapshotUrl = "";
    private static String lastSnapshotTitle = "";
    private static String lastSnapshotArtist = "";
    private static String lastSnapshotPath = "";
    private static String lastSnapshotCover = "";
    private static int lastSnapshotPosMs = 0;
    private static int pendingGen = 0;
    public static MediaSession session;
    private static AudioManager am;

    private PlayerEngine engine;
    private float currentGainDb = 0f;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final AtomicInteger playGen = new AtomicInteger(0);
    private final Runnable renewWakeLockTask = this::renewWakeLock;
    private final AudioManager.OnAudioFocusChangeListener audioFocusListener = this::onFocusChange;
    private final ExecutorService coverExec = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "mp-cover");
            t.setDaemon(true);
            return t;
        }
    });

    private String curTitle = "", curArtist = "", curPath = "", coverUrl = "";
    private Bitmap coverBmp = null;
    private String lastSessionMetaKey = "";
    private String lastNotifKey = "";
    private PendingIntent cachedOpenPi = null;
    private final java.util.Map<String, PendingIntent> cachedActionPis = new java.util.HashMap<String, PendingIntent>();
    /** 封面位图缓存：8MB（单位 KB，与 sizeOf 一致），配合 <=512px 降采样避免 OOM 与 0% 命中 */
    private final android.util.LruCache<String, Bitmap> coverCache =
            new android.util.LruCache<String, Bitmap>(8 * 1024) {
                @Override protected int sizeOf(String key, Bitmap v) {
                    return v == null ? 1 : Math.max(1, v.getByteCount() / 1024);
                }
            };
    private volatile boolean playing = false;
    private volatile boolean curLiked = false;
    private volatile boolean preparing = false;
    private volatile boolean pendingFocusPause = false;
    private volatile boolean fgStarted = false;
    private String lastUrl = "";
    private int lastPosMs = 0;
    private int durSec = 0;
    private boolean ducked = false;
    private volatile boolean bgTaskActive = false;
    private String bgTaskTitle = "", bgTaskSub = "";
    private PowerManager.WakeLock bgWakeLock = null;

    public static volatile String buildTagText = "2026-12-28.20:05-v1.0.22";

    /** 播放状态回调（Bridge 实现，用来推给网页） */
    public interface Listener {
        void onState(boolean playing, int posSec, int durSec);
        void onComplete();
    }
    private static Listener listener;
    public static void setListener(Listener l) { listener = l; }
    public static Listener listener() { return listener; }

    public static boolean isBgTaskActive() {
        PlaybackService s = instance;
        return s != null && s.bgTaskActive;
    }

    private boolean startForegroundCompat(Notification n) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTI_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTI_ID, n);
            }
            return true;
        } catch (Throwable t) {
            Diag.write(TAG, "startForeground 失败: " + t);
            return false;
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        createChannel();
        initSession();
        initEngine();
        fgStarted = startForegroundCompat(buildNotification());
        if (!fgStarted) {
            Diag.write("service", "PlaybackService.onCreate startForeground 失败，主动 stopSelf");
            stopSelf();
            return;
        }
        if (pending != null) {
            String[] p = pending;
            String act = pendingAction;
            pending = null;
            pendingAction = null;
            int seekMs = p.length > 5 ? safeParseInt(p[5], 0) : 0;
            if ("recover".equals(act)) {
                playUrlAt(p[0], p[1], p[2], p[3], p[4], seekMs);
            } else if ("resume".equals(act) || "toggle".equals(act)) {
                playUrlAt(p[0], p[1], p[2], p[3], p[4], seekMs);
            } else {
                playUrl(p[0], p[1], p[2], p[3], p[4]);
            }
        } else if (pendingAction != null) {
            String act = pendingAction;
            pendingAction = null;
            if (("resume".equals(act) || "toggle".equals(act) || "recover".equals(act))
                    && !lastSnapshotUrl.isEmpty()) {
                playUrlAt(lastSnapshotUrl, lastSnapshotTitle, lastSnapshotArtist,
                        lastSnapshotPath, lastSnapshotCover, lastSnapshotPosMs);
            }
        }
        Diag.write("service", "PlaybackService.onCreate");
    }

    private static int safeParseInt(String s, int fallback) {
        try { return Integer.parseInt(s); } catch (Throwable ignored) { return fallback; }
    }

    @Override
    public void onDestroy() {
        Diag.write("service", "PlaybackService.onDestroy");
        playGen.incrementAndGet();
        try { stopTicker(); } catch (Throwable ignored) { }
        try { coverExec.shutdownNow(); } catch (Throwable ignored) { }
        try { if (engine != null) engine.release(); } catch (Throwable ignored) { }
        engine = null;
        // 音频焦点与 WakeLock 必须配对释放，否则别的 App 永久被 duck / 耗电
        try { abandonFocus(); } catch (Throwable ignored) { }
        releaseWakeLock();
        try { if (session != null) { session.setActive(false); session.release(); session = null; } } catch (Throwable ignored) { }
        // listener 生命周期归属 Bridge / MainActivity，不在 Service onDestroy 时清空，避免服务重启后断联
        if (lastUrl != null && !lastUrl.isEmpty()) {
            lastSnapshotUrl = lastUrl;
            lastSnapshotTitle = curTitle;
            lastSnapshotArtist = curArtist;
            lastSnapshotPath = curPath;
            lastSnapshotCover = coverUrl;
            lastSnapshotPosMs = lastPosMs;
        }
        instance = null;
        super.onDestroy();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CH_ID, "播放控制", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            ch.setSound(null, null);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    // ---------------- 播放内核 ----------------

    private void initEngine() {
        engine = new PlayerEngine(getApplicationContext());
        engine.setCallback(new PlayerEngine.Callback() {
            @Override public void onPrepared(int durationSec) {
                durSec = durationSec;
                ui.post(() -> { updateSession(); notifyState(); refreshNotification(); });
            }
            @Override public void onStarted() {
                playing = true;
                preparing = false;
                if (pendingFocusPause) {
                    pendingFocusPause = false;
                    Diag.write(TAG, "应用准备期间延后的音频焦点暂停");
                    ui.post(PlaybackService.this::pause);
                    return;
                }
                ui.post(() -> {
                    startTicker();
                    updateSession(); notifyState(); refreshNotification();
                });
            }
            @Override public void onPaused() {
                playing = false;
                lastPosMs = engine != null ? engine.positionMs() : 0;
                ui.post(() -> { stopTicker(); updateSession(); notifyState(); refreshNotification(); });
            }
            @Override public void onCompletion() {
                playing = false;
                lastPosMs = 0;
                ui.post(() -> {
                    stopTicker(); updateSession(); notifyState();
                    if (listener != null) listener.onComplete();
                });
            }
            @Override public void onError(int what, int extra) {
                playing = false;
                preparing = false;
                pendingFocusPause = false;
                ui.post(() -> {
                    stopTicker(); updateSession(); notifyState();
                    notifyPlayerError(what, extra);
                });
            }
            @Override public void onPosition(int posMs, boolean isPlaying) {
                lastPosMs = posMs;
                playing = isPlaying;
            }
        });
    }

    private boolean hasEngine() {
        return engine != null;
    }

    private void initSession() {
        session = new MediaSession(this, "music-play");
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { resume(); }
            @Override public void onPause() { pause(); }
            @Override public void onStop() { stopSelf(); }
            @Override public void onSkipToNext() { js("window.onMediaNext&&window.onMediaNext()"); }
            @Override public void onSkipToPrevious() { js("window.onMediaPrev&&window.onMediaPrev()"); }
            @Override public void onSeekTo(long pos) { seek((int) pos); }
            @Override public void onPlayFromMediaId(String id, Bundle extras) { }
            @Override public void onCustomAction(String action, Bundle extras) {
                if (ACTION_TOGGLE_LIKE.equals(action)) {
                    handleToggleLike();
                } else if (ACTION_TOGGLE_LYRICS.equals(action)) {
                    handleToggleLyrics();
                }
            }
        });
        session.setActive(true);
        updateSession();
    }

    private void updateSession() {
        if (session == null) return;
        int bmpId = coverBmp != null ? System.identityHashCode(coverBmp) : 0;
        String metaKey = curTitle + "|" + curArtist + "|" + durSec + "|" + bmpId;
        if (!metaKey.equals(lastSessionMetaKey)) {
            lastSessionMetaKey = metaKey;
            MediaMetadata.Builder md = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, curTitle)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, curArtist)
                    .putLong(MediaMetadata.METADATA_KEY_DURATION, durSec * 1000L);
            try {
                if (coverBmp != null) {
                    md.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, coverBmp);
                    md.putBitmap(MediaMetadata.METADATA_KEY_ART, coverBmp);
                    md.putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, coverBmp);
                }
            } catch (Throwable ignored) { }
            try { session.setMetadata(md.build()); } catch (Throwable ignored) { }
        }
        updatePlaybackStateOnly();
    }

    /** 只刷新播放状态与位置（tick 每秒调用，开销很小；bitmap metadata 只在换曲时重建） */
    private void updatePlaybackStateOnly() {
        if (session == null) return;
        boolean lyricsOn = false;
        boolean lyricsLocked = false;
        try {
            LyricsOverlay ov = LyricsOverlay.get(this);
            lyricsOn = ov.isShowing();
            lyricsLocked = lyricsOn && ov.isLocked();
        } catch (Throwable ignored) { }
        int lyricsIcon = !lyricsOn
                ? R.drawable.ic_notif_lyrics_off
                : (lyricsLocked ? R.drawable.ic_notif_lyrics_locked : R.drawable.ic_notif_lyrics_on);
        String lyricsLabel = !lyricsOn
                ? "桌面歌词"
                : (lyricsLocked ? "解锁/关闭" : "锁定歌词");
        PlaybackState.Builder st = new PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE |
                        PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT |
                        PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SEEK_TO)
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                        Math.max(0, lastPosMs), playing ? 1f : 0f)
                .addCustomAction(new PlaybackState.CustomAction.Builder(
                        ACTION_TOGGLE_LIKE,
                        curLiked ? "取消喜欢" : "喜欢",
                        curLiked ? R.drawable.ic_notif_heart_on : R.drawable.ic_notif_heart_off
                ).build())
                .addCustomAction(new PlaybackState.CustomAction.Builder(
                        ACTION_TOGGLE_LYRICS,
                        lyricsLabel,
                        lyricsIcon
                ).build());
        try { session.setPlaybackState(st.build()); } catch (Throwable ignored) { }
    }

    /** 按 inSampleSize 降采样解码封面位图（<=512px），避免通知/MediaSession OOM 与 TransactionTooLargeException */
    private static Bitmap decodeSampledBitmap(byte[] data, int maxDim) {
        if (data == null || data.length == 0) return null;
        try {
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(data, 0, data.length, opts);
            int w = opts.outWidth;
            int h = opts.outHeight;
            if (w <= 0 || h <= 0) return null;
            int sample = 1;
            while ((w / (sample * 2)) >= maxDim && (h / (sample * 2)) >= maxDim) {
                sample *= 2;
            }
            opts.inJustDecodeBounds = false;
            opts.inSampleSize = sample;
            Bitmap decoded = BitmapFactory.decodeByteArray(data, 0, data.length, opts);
            if (decoded == null) return null;
            int dw = decoded.getWidth();
            int dh = decoded.getHeight();
            if (dw > maxDim || dh > maxDim) {
                float ratio = Math.min((float) maxDim / dw, (float) maxDim / dh);
                int nw = Math.max(1, Math.round(dw * ratio));
                int nh = Math.max(1, Math.round(dh * ratio));
                Bitmap scaled = Bitmap.createScaledBitmap(decoded, nw, nh, true);
                if (scaled != decoded) decoded.recycle();
                return scaled;
            }
            return decoded;
        } catch (Throwable t) {
            return null;
        }
    }

    private static byte[] downloadCoverBytes(String url) {
        HttpURLConnection c = null;
        InputStream is = null;
        try {
            c = BridgeNet.openAllowedGet(url, 8000, 12000);
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) return null;
            String ct = c.getContentType();
            if (ct != null && !ct.isEmpty() && !ct.toLowerCase(Locale.ROOT).startsWith("image/")) {
                return null;
            }
            long len = c.getContentLengthLong();
            if (len > MAX_COVER_DOWNLOAD_BYTES) return null;
            is = c.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream(32768);
            byte[] buf = new byte[16384];
            int n;
            int total = 0;
            while ((n = is.read(buf)) > 0) {
                total += n;
                if (total > MAX_COVER_DOWNLOAD_BYTES) return null;
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (is != null) try { is.close(); } catch (Throwable ignored) { }
            if (c != null) try { c.disconnect(); } catch (Throwable ignored) { }
        }
    }

    /** 在线/内嵌封面单线程异步加载（带 playGen 代际校验，快速切歌自动丢弃过期任务） */
    private void loadCoverAsync(final int gen) {
        final String url = coverUrl;
        final String path = curPath;
        if (url != null && !url.isEmpty()) {
            Bitmap cached = coverCache.get(url);
            if (cached != null && !cached.isRecycled()) {
                coverBmp = cached;
                ui.post(() -> {
                    if (gen != playGen.get()) return;
                    updateSession();
                    refreshNotification();
                });
                return;
            }
        } else if (path != null && !path.isEmpty()) {
            Bitmap cached = coverCache.get("path:" + path);
            if (cached != null && !cached.isRecycled()) {
                coverBmp = cached;
                ui.post(() -> {
                    if (gen != playGen.get()) return;
                    updateSession();
                    refreshNotification();
                });
                return;
            }
        }
        try {
            coverExec.execute(() -> {
                if (gen != playGen.get()) return;
                Bitmap bmp = null;
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    byte[] raw = downloadCoverBytes(url);
                    if (gen != playGen.get()) return;
                    if (raw != null && raw.length > 0) {
                        bmp = decodeSampledBitmap(raw, COVER_MAX_DIM);
                    }
                }
                if (gen != playGen.get()) return;
                if (bmp == null) bmp = coverOf(path);
                if (gen != playGen.get()) return;
                final Bitmap fb = bmp;
                if (fb != null) {
                    if (url != null && !url.isEmpty()) coverCache.put(url, fb);
                }
                ui.post(() -> {
                    if (gen != playGen.get()) return;
                    coverBmp = fb;
                    updateSession();
                    refreshNotification();
                });
            });
        } catch (Throwable ignored) { }
    }

    private Bitmap coverOf(String path) {
        if (path == null || path.isEmpty()) return null;
        String safePath = BridgeStorage.resolveAllowedPlaybackFile(this, path);
        if (safePath == null) {
            Diag.write(TAG, "coverOf 拒绝越界路径: " + path);
            return null;
        }
        Bitmap cached = coverCache.get("path:" + safePath);
        if (cached != null && !cached.isRecycled()) return cached;
        MediaMetadataRetriever r = new MediaMetadataRetriever();
        try {
            r.setDataSource(safePath);
            byte[] pic = r.getEmbeddedPicture();
            if (pic == null || pic.length == 0) return null;
            Bitmap b = decodeSampledBitmap(pic, COVER_MAX_DIM);
            if (b != null) coverCache.put("path:" + safePath, b);
            return b;
        } catch (Throwable t) {
            return null;
        } finally {
            try { r.release(); } catch (Throwable ignored) { }
        }
    }

    private PendingIntent openContentIntent() {
        if (cachedOpenPi == null) {
            Intent open = new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            cachedOpenPi = PendingIntent.getActivity(this, 0, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        }
        return cachedOpenPi;
    }

    private Notification buildNotification() {
        PendingIntent pi = openContentIntent();

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CH_ID)
                : new Notification.Builder(this);

        String nTitle = curTitle.isEmpty()
                ? (bgTaskActive && !bgTaskTitle.isEmpty() ? bgTaskTitle : "music-play")
                : curTitle;
        String nText = curTitle.isEmpty()
                ? (bgTaskActive ? bgTaskSub : curArtist)
                : (bgTaskActive && !bgTaskTitle.isEmpty()
                    ? (curArtist.isEmpty() ? bgTaskTitle : (curArtist + " · " + bgTaskTitle))
                    : curArtist);

        b.setContentTitle(nTitle)
                .setContentText(nText)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentIntent(pi)
                .setOngoing(playing || bgTaskActive)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC);
        // 通知构建只使用已缓存的封面，绝不在主线程解码
        if (coverBmp != null) b.setLargeIcon(coverBmp);

        boolean lyricsOn = false;
        boolean lyricsLocked = false;
        try {
            LyricsOverlay ov = LyricsOverlay.get(this);
            lyricsOn = ov.isShowing();
            lyricsLocked = lyricsOn && ov.isLocked();
        } catch (Throwable ignored) { }
        int lyricsIcon = !lyricsOn
                ? R.drawable.ic_notif_lyrics_off
                : (lyricsLocked ? R.drawable.ic_notif_lyrics_locked : R.drawable.ic_notif_lyrics_on);
        String lyricsLabel = !lyricsOn
                ? "桌面歌词"
                : (lyricsLocked ? "解锁/关闭" : "锁定歌词");
        b.addAction(new Notification.Action.Builder(
                curLiked ? R.drawable.ic_notif_heart_on : R.drawable.ic_notif_heart_off,
                curLiked ? "取消喜欢" : "喜欢",
                serviceIntent(ACTION_TOGGLE_LIKE)).build());
        b.addAction(new Notification.Action.Builder(
                android.R.drawable.ic_media_previous, "上一首",
                serviceIntent("PREV")).build());
        b.addAction(new Notification.Action.Builder(
                playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                playing ? "暂停" : "播放", serviceIntent("TOGGLE")).build());
        b.addAction(new Notification.Action.Builder(
                android.R.drawable.ic_media_next, "下一首",
                serviceIntent("NEXT")).build());
        b.addAction(new Notification.Action.Builder(
                lyricsIcon,
                lyricsLabel,
                serviceIntent(ACTION_TOGGLE_LYRICS)).build());

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            b.setStyle(new Notification.MediaStyle()
                    .setMediaSession(session.getSessionToken())
                    .setShowActionsInCompactView(1, 2, 3));
        }
        return b.build();
    }

    // ---------------- 后台任务保活 ----------------

    public void setBgTaskState(boolean active, String title, String sub) {
        this.bgTaskActive = active;
        this.bgTaskTitle = title == null ? "" : title;
        this.bgTaskSub = sub == null ? "" : sub;
        try {
            if (active) {
                acquireWakeLock();
                fgStarted = startForegroundCompat(buildNotification()) || fgStarted;
            } else {
                releaseWakeLock();
                refreshNotification();
            }
        } catch (Throwable t) {
            Diag.write(TAG, "setBgTaskState 失败: " + t);
        }
    }

    private void acquireWakeLock() {
        try {
            if (bgWakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    bgWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "musicplay:bgtask");
                    bgWakeLock.setReferenceCounted(false);
                }
            }
            if (bgWakeLock != null && !bgWakeLock.isHeld()) {
                // 单次上限 30 分钟，配合 25 分钟的续期，避免长任务静默失去 CPU
                bgWakeLock.acquire(30 * 60 * 1000L);
                ui.removeCallbacks(renewWakeLockTask);
                ui.postDelayed(renewWakeLockTask, 25 * 60 * 1000L);
            }
        } catch (Throwable ignored) { }
    }

    private void renewWakeLock() {
        if (!bgTaskActive) { releaseWakeLock(); return; }
        try {
            if (bgWakeLock != null && bgWakeLock.isHeld()) bgWakeLock.release();
            if (bgWakeLock != null) bgWakeLock.acquire(30 * 60 * 1000L);
        } catch (Throwable ignored) { }
        ui.removeCallbacks(renewWakeLockTask);
        ui.postDelayed(renewWakeLockTask, 25 * 60 * 1000L);
    }

    private void releaseWakeLock() {
        try {
            ui.removeCallbacks(renewWakeLockTask);
            if (bgWakeLock != null && bgWakeLock.isHeld()) bgWakeLock.release();
            bgWakeLock = null;
        } catch (Throwable ignored) { }
    }

    private PendingIntent serviceIntent(String action) {
        PendingIntent cached = cachedActionPis.get(action);
        if (cached != null) return cached;
        Intent i = new Intent(this, PlaybackService.class).setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? PendingIntent.getForegroundService(this, action.hashCode(), i, flags)
                : PendingIntent.getService(this, action.hashCode(), i, flags);
        cachedActionPis.put(action, pi);
        return pi;
    }

    public void refresh() {
        ui.post(() -> {
            updatePlaybackStateOnly();
            refreshNotification();
        });
    }

    public void updateLiked(boolean liked) {
        curLiked = liked;
        ui.post(() -> {
            updatePlaybackStateOnly();
            refreshNotification();
        });
    }

    private void handleToggleLike() {
        curLiked = !curLiked;
        ui.post(() -> {
            updatePlaybackStateOnly();
            refreshNotification();
        });
        js("window.onMediaToggleLike&&window.onMediaToggleLike()");
    }

    private void handleToggleLyrics() {
        ui.post(() -> {
            try {
                LyricsOverlay ov = LyricsOverlay.get(this);
                boolean enabled;
                boolean locked;
                if (!ov.isShowing()) {
                    if (!LyricsOverlay.canDraw(this)) {
                        Toast.makeText(this, "请先授予悬浮窗权限以开启桌面歌词", Toast.LENGTH_SHORT).show();
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                            Intent perm = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                    Uri.parse("package:" + getPackageName()));
                            perm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(perm);
                        }
                        return;
                    }
                    ov.show();
                    enabled = true;
                    locked = false;
                    Toast.makeText(this, "桌面歌词已开启，可拖动位置", Toast.LENGTH_SHORT).show();
                } else if (!ov.isLocked()) {
                    ov.setLocked(true, false);
                    enabled = true;
                    locked = true;
                    Toast.makeText(this, "桌面歌词已锁定穿透，再点一次关闭", Toast.LENGTH_SHORT).show();
                } else {
                    ov.hide();
                    enabled = false;
                    locked = false;
                    Toast.makeText(this, "桌面歌词已关闭", Toast.LENGTH_SHORT).show();
                }
                ui.post(() -> {
                    updatePlaybackStateOnly();
                    refreshNotification();
                });
                js("window.onMediaToggleLyrics&&window.onMediaToggleLyrics("
                        + (enabled ? "true" : "false") + "," + (locked ? "true" : "false") + ")");
            } catch (Throwable t) {
                Diag.write(TAG, "handleToggleLyrics 异常: " + t);
            }
        });
    }

    private void refreshNotification() {
        try {
            boolean lyricsOn = false;
            boolean lyricsLocked = false;
            try {
                LyricsOverlay ov = LyricsOverlay.get(this);
                lyricsOn = ov.isShowing();
                lyricsLocked = lyricsOn && ov.isLocked();
            } catch (Throwable ignored) { }
            int bmpId = coverBmp != null ? System.identityHashCode(coverBmp) : 0;
            String key = curTitle + "|" + curArtist + "|" + bmpId + "|" + playing + "|"
                    + curLiked + "|" + lyricsOn + "|" + lyricsLocked + "|" + bgTaskActive + "|" + bgTaskTitle + "|" + bgTaskSub;
            if (key.equals(lastNotifKey)) return;
            lastNotifKey = key;
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTI_ID, buildNotification());
        } catch (Throwable ignored) { }
    }

    // ---------------- 播放控制（全部委托给 engine） ----------------

    public void playUrl(String url, String title, String artist, String path) {
        playUrl(url, title, artist, path, null);
    }

    public void playUrl(String url, String title, String artist, String path, String cover) {
        playUrlAt(url, title, artist, path, cover, 0);
    }

    private void playUrlAt(String url, String title, String artist, String path, String cover, int initialSeekMs) {
        final int gen = playGen.incrementAndGet();
        Diag.write(TAG, "playUrl gen=" + gen + " thread=" + Thread.currentThread().getName() + " url=" + url);
        if (url == null || url.trim().isEmpty()) {
            notifyPlayerError(-1, 0);
            return;
        }
        String trimmedUrl = url.trim();
        String validatedUrl;
        if (PlaybackPathGuard.hasUriScheme(trimmedUrl)) {
            if (!BridgeNet.isAllowedHttpUrlSyntax(trimmedUrl)) {
                Diag.write(TAG, "playUrl 拒绝非法 URL: " + trimmedUrl);
                notifyPlayerError(-1, 0);
                return;
            }
            validatedUrl = trimmedUrl;
        } else {
            validatedUrl = BridgeStorage.resolveAllowedPlaybackFile(this, trimmedUrl);
            if (validatedUrl == null) {
                Diag.write(TAG, "playUrl 拒绝非法本地路径: " + trimmedUrl);
                notifyPlayerError(-1, 0);
                return;
            }
        }
        String validatedPath = "";
        if (path != null && !path.isEmpty()) {
            String safePath = BridgeStorage.resolveAllowedPlaybackFile(this, path);
            if (safePath == null) {
                Diag.write(TAG, "playUrl 拒绝非法封面/曲目路径: " + path);
                notifyPlayerError(-1, 0);
                return;
            }
            validatedPath = safePath;
        }
        curTitle = title == null ? "" : title;
        curArtist = artist == null ? "" : artist;
        curPath = validatedPath;
        coverUrl = cover == null ? "" : cover;
        lastUrl = validatedUrl;
        lastPosMs = Math.max(0, initialSeekMs);
        lastSnapshotUrl = validatedUrl;
        lastSnapshotTitle = curTitle;
        lastSnapshotArtist = curArtist;
        lastSnapshotPath = curPath;
        lastSnapshotCover = coverUrl;
        lastSnapshotPosMs = lastPosMs;
        coverBmp = null;
        if (coverUrl != null && !coverUrl.isEmpty()) {
            Bitmap cached = coverCache.get(coverUrl);
            if (cached != null && !cached.isRecycled()) coverBmp = cached;
        } else if (!validatedPath.isEmpty()) {
            Bitmap cached = coverCache.get("path:" + validatedPath);
            if (cached != null && !cached.isRecycled()) coverBmp = cached;
        }
        durSec = 0;
        preparing = true;
        pendingFocusPause = false;
        requestFocus();
        if (!hasEngine()) initEngine();
        applyGainInternal();
        boolean queued = engine.playUrl(validatedUrl, Math.max(0, initialSeekMs));
        if (!queued) {
            preparing = false;
            notifyPlayerError(-1, 0);
            return;
        }
        ui.post(() -> { updateSession(); notifyState(); refreshNotification(); });
        if (coverBmp == null) loadCoverAsync(gen);
    }

    public void pause() {
        playGen.incrementAndGet();
        pendingFocusPause = false;
        preparing = false;
        Diag.write(TAG, "pause thread=" + Thread.currentThread().getName() + " pos=" + positionMs());
        if (!hasEngine()) { playing = false; return; }
        engine.pause();
        playing = false;
        lastPosMs = engine.positionMs();
        lastSnapshotPosMs = lastPosMs;
        ui.post(() -> { stopTicker(); updateSession(); notifyState(); refreshNotification(); });
    }

    public void resume() {
        final int gen = playGen.incrementAndGet();
        pendingFocusPause = false;
        Diag.write(TAG, "resume gen=" + gen + " thread=" + Thread.currentThread().getName() + " lastUrl=" + lastUrl);
        if (!hasEngine()) { notifyPlayerError(-2, 0); return; }
        requestFocus();
        // 数据源可能已失效：先尝试 start()，失败由 engine onError 上报，再按 lastUrl 重开
        engine.resume();
        ui.postDelayed(() -> {
            if (gen != playGen.get()) return;
            if (!playing && !preparing && hasEngine() && !engine.isPlaying()) {
                Diag.write(TAG, "resume 未生效，按上次数据源重开");
                reopenLast("resume失败");
            }
        }, 1200);
    }

    /** 界面发现"显示在播但实际没声"时可主动调用 */
    public void recover() {
        Diag.write(TAG, "recover() 主动重开数据源");
        reopenLast("界面请求恢复");
    }

    private void reopenLast(final String why) {
        if (lastUrl == null || lastUrl.trim().isEmpty()) {
            notifyPlayerError(-1, 0);
            return;
        }
        final String trimmed = lastUrl.trim();
        final String safeSource;
        if (PlaybackPathGuard.hasUriScheme(trimmed)) {
            if (!BridgeNet.isAllowedHttpUrlSyntax(trimmed)) {
                Diag.write(TAG, why + "：拒绝非法远程 URL " + trimmed);
                notifyPlayerError(-1, 0);
                return;
            }
            safeSource = trimmed;
        } else {
            safeSource = BridgeStorage.resolveAllowedPlaybackFile(this, trimmed);
            if (safeSource == null) {
                Diag.write(TAG, why + "：拒绝非法本地路径 " + trimmed);
                notifyPlayerError(-1, 0);
                return;
            }
        }
        playGen.incrementAndGet();
        final int pos = lastPosMs > 0 ? lastPosMs : positionMs();
        Diag.write(TAG, why + "：重开 " + safeSource + " @" + pos + "ms");
        preparing = true;
        pendingFocusPause = false;
        requestFocus();
        if (!hasEngine()) initEngine();
        applyGainInternal();
        engine.playUrl(safeSource, pos);
    }

    public void toggle() { if (playing) pause(); else resume(); }

    public void seek(int ms) {
        if (!hasEngine()) return;
        engine.seek(ms);
        lastPosMs = Math.max(0, ms);
        ui.post(this::updateSession);
    }

    public int positionSec() { return positionMs() / 1000; }
    private int positionMs() { return hasEngine() ? engine.positionMs() : lastPosMs; }

    public boolean isPlaying() { return hasEngine() ? engine.isPlaying() : playing; }
    public boolean isPreparing() { return preparing; }

    public void setGainDb(float gainDb) {
        this.currentGainDb = Math.max(-15f, Math.min(15f, gainDb));
        if (hasEngine()) engine.setGain(currentGainDb);
        else applyGainInternal();
    }

    /** 兼容旧调用：没有 engine 时仅记录，engine 就绪后再套用 */
    private void applyGainInternal() {
        if (hasEngine()) engine.setGain(currentGainDb);
    }

    // ---------------- 音频焦点 ----------------

    private AudioFocusRequest focusReq;

    private void requestFocus() {
        if (am == null) return;
        try {
            abandonFocus();   // 先放弃旧请求，避免多个请求叠加
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusReq = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                        .setOnAudioFocusChangeListener(audioFocusListener)
                        .build();
                int r = am.requestAudioFocus(focusReq);
                if (r != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    Diag.write(TAG, "requestAudioFocus 未授予: " + r);
                }
            } else {
                int r = am.requestAudioFocus(audioFocusListener, AudioManager.STREAM_MUSIC,
                        AudioManager.AUDIOFOCUS_GAIN);
                if (r != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    Diag.write(TAG, "requestAudioFocus(legacy) 未授予: " + r);
                }
            }
        } catch (Throwable t) {
            Diag.write(TAG, "requestAudioFocus 异常: " + t);
        }
    }

    private void abandonFocus() {
        if (am == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusReq != null) {
                am.abandonAudioFocusRequest(focusReq);
                focusReq = null;
            } else {
                am.abandonAudioFocus(audioFocusListener);
            }
        } catch (Throwable ignored) { }
    }

    private void onFocusChange(int change) {
        Diag.write(TAG, "onFocusChange change=" + change + " playing=" + playing + " preparing=" + preparing);
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            if (preparing) {
                // 准备期间失去焦点：记录延迟暂停标志，待准备完成进入 onStarted 后立即暂停，避免与其它 App 混播
                pendingFocusPause = true;
                Diag.write(TAG, "准备期间失去焦点，已标记延后暂停 change=" + change);
                return;
            }
            if (playing) pause();
        } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            ducked = true;
            if (hasEngine()) engine.setDucked(true);
        } else if (change == AudioManager.AUDIOFOCUS_GAIN) {
            pendingFocusPause = false;
            if (ducked) {
                ducked = false;
                if (hasEngine()) engine.setDucked(false);
            }
        }
    }

    // ---------------- 推给网页 ----------------

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            notifyState();
            ui.postDelayed(this, 1000);
        }
    };

    private void startTicker() { ui.removeCallbacks(tick); ui.post(tick); }
    private void stopTicker() { ui.removeCallbacks(tick); }

    private void notifyState() {
        if (listener != null) {
            try { listener.onState(isPlaying(), positionSec(), durSec); } catch (Throwable ignored) { }
        }
    }

    /** 播放失败上报（never silent） */
    private void notifyPlayerError(int what, int extra) {
        js("window.onPlayerError&&window.onPlayerError(" + what + "," + extra + ")");
    }

    private void js(final String code) {
        final MainActivity a = MainActivity.current;
        if (a == null || a.isDestroyed()) return;
        a.runOnUiThread(() -> {
            try { if (!a.isDestroyed() && a.webView != null) a.webView.evaluateJavascript(code, null); } catch (Throwable ignored) { }
        });
    }

    /** 供 Diag 快照使用的一行式状态 */
    public static String diagState() {
        PlaybackService s = instance;
        if (s == null) return "播放状态: 服务未运行";
        String title = s.curTitle;
        if (title != null && title.length() > 60) title = title.substring(0, 60) + "…";
        return "播放状态: playing=" + s.isPlaying() + " preparing=" + s.preparing
                + " ducked=" + s.ducked + " durSec=" + s.durSec
                + " posMs=" + s.positionMs()
                + " url=" + (s.lastUrl == null || s.lastUrl.isEmpty() ? "-" : s.lastUrl.replaceAll("[?].*$", ""))
                + " title=" + title;
    }

    // ---------------- 生命周期 ----------------

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!fgStarted) {
            fgStarted = startForegroundCompat(buildNotification());
            if (!fgStarted) {
                Diag.write("service", "onStartCommand 无法进入前台，主动 stopSelf");
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        String act = intent != null ? intent.getAction() : null;
        if ("UNLOCK_LYRICS".equals(act)) {
            LyricsOverlay.get(this).setLocked(false);
            refresh();
        } else if (ACTION_TOGGLE_LIKE.equals(act)) {
            handleToggleLike();
        } else if (ACTION_TOGGLE_LYRICS.equals(act)) {
            handleToggleLyrics();
        } else if ("TOGGLE".equals(act)) {
            toggle();
        } else if ("NEXT".equals(act)) {
            js("window.onMediaNext&&window.onMediaNext()");
        } else if ("PREV".equals(act)) {
            js("window.onMediaPrev&&window.onMediaPrev()");
        }
        return (playing || preparing || bgTaskActive) ? START_STICKY : START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // ---------------- 静态入口（服务未就绪时不崩） ----------------

    public static void play(Context ctx, String url, String title, String artist, String path, String cover) {
        lastSnapshotUrl = url == null ? "" : url;
        lastSnapshotTitle = title == null ? "" : title;
        lastSnapshotArtist = artist == null ? "" : artist;
        lastSnapshotPath = path == null ? "" : path;
        lastSnapshotCover = cover == null ? "" : cover;
        lastSnapshotPosMs = 0;
        PlaybackService s = instance;
        if (s != null) {
            s.playUrl(url, title, artist, path, cover);
            return;
        }
        int gen = ++pendingGen;
        pending = new String[]{url, title, artist, path, cover, "0"};
        pendingAction = "play";
        if (!start(ctx)) {
            // 拉起失败：清掉 pending 并把错误告诉界面，绝不静默
            if (gen == pendingGen) { pending = null; pendingAction = null; }
            Diag.write("service", "start() 失败，播放请求被拒绝");
            try {
                MainActivity a = MainActivity.current;
                if (a != null && !a.isDestroyed()) a.runOnUiThread(() -> {
                    if (!a.isDestroyed() && a.webView != null) {
                        a.webView.evaluateJavascript("window.onPlayerError&&window.onPlayerError(-2,0)", null);
                    }
                });
            } catch (Throwable ignored) { }
        }
    }

    public static boolean enqueueActionWhenStopped(Context ctx, String action) {
        if (instance != null) return false;
        if (lastSnapshotUrl == null || lastSnapshotUrl.isEmpty()) return false;
        int gen = ++pendingGen;
        pending = new String[]{
                lastSnapshotUrl, lastSnapshotTitle, lastSnapshotArtist,
                lastSnapshotPath, lastSnapshotCover, String.valueOf(Math.max(0, lastSnapshotPosMs))
        };
        pendingAction = action;
        if (!start(ctx)) {
            if (gen == pendingGen) { pending = null; pendingAction = null; }
            return false;
        }
        return true;
    }

    /** 启动前台服务：Android 12+ 后台调用会抛异常，这里必须捕获并返回 false */
    public static boolean start(Context ctx) {
        try {
            Intent i = new Intent(ctx, PlaybackService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
            return true;
        } catch (Throwable t) {
            Diag.write("service", "startForegroundService 异常: " + t);
            return false;
        }
    }

    public static String buildTag() { return buildTagText; }
}
