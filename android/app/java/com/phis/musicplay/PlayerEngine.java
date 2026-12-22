package com.phis.musicplay;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.audiofx.DynamicsProcessing;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;

import java.io.IOException;

/**
 * 播放内核：**唯一持有 MediaPlayer 的地方**，所有调用串行投递到同一个 HandlerThread。
 *
 * 背景：之前 MediaPlayer 会被 JS 桥线程、主线程 ticker、reopen 线程同时调用
 * （reset/start/getCurrentPosition），会随机抛 IllegalStateException 或让进度错乱。
 * 这里把「谁都能碰 mp」改成「只有 player 线程能碰 mp」，外部只读缓存状态。
 *
 * 对外语义：
 *  - playUrl/pause/resume/seek/setVolume/setGain/release：投递异步执行，返回 boolean 表示已入队
 *  - isPlaying()/positionMs()/durationSec()/isPreparing()：读线程安全的缓存值（可能落后 ≤1 帧）
 *  - setCallback：状态变化回调，**都在 player 线程上触发**，调用方需自行切主线程
 */
public class PlayerEngine {

    public interface Callback {
        void onPrepared(int durationSec);
        void onStarted();
        void onPaused();
        void onCompletion();
        void onError(int what, int extra);
        /** 播放期间每 ~200ms 一次的位置心跳（player 线程）；暂停/空闲时停止 */
        void onPosition(int posMs, boolean playing);
    }

    private final Context appContext;
    private final HandlerThread thread;
    private final Handler h;
    private MediaPlayer mp;
    private Callback cb;

    private volatile boolean playing = false;
    private volatile boolean preparing = false;
    private volatile int posMs = 0;
    private volatile int durationSec = 0;
    private volatile String lastUrl = "";

    private android.media.audiofx.LoudnessEnhancer enhancer;
    private Object dynamics;
    private boolean dynamicsUnavailable = false;
    private volatile float gainDb = 0f;
    private volatile float duckFactor = 1f;
    private float appliedLinear = 1f;
    private float rampTargetLinear = 1f;
    private int rampStepsLeft = 0;

    public PlayerEngine() {
        this(null);
    }

    public PlayerEngine(Context ctx) {
        this.appContext = ctx != null ? ctx.getApplicationContext() : null;
        thread = new HandlerThread("mp-player");
        thread.start();
        h = new Handler(thread.getLooper());
        post(this::initOnThread);
    }

    private void initOnThread() {
        try {
            mp = new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build());
            // playUrl 全程走同步 prepare()，不再注册异步 OnPreparedListener，避免与 pause() 竞争导致误拉起播放
            mp.setOnCompletionListener(p -> {
                playing = false;
                stopPositionTick();
                posMs = 0;
                applyVolumeInternal();
                android.util.Log.i("MusicPlay", "engine completion");
                if (cb != null) cb.onCompletion();
            });
            mp.setOnErrorListener((p, w, e) -> {
                playing = false;
                preparing = false;
                stopPositionTick();
                android.util.Log.w("MusicPlay", "engine error what=" + w + " extra=" + e);
                if (cb != null) cb.onError(w, e);
                return true;
            });
        } catch (Throwable t) {
            android.util.Log.w("MusicPlay", "engine init 失败", t);
        }
    }

    private final Runnable positionTick = new Runnable() {
        @Override public void run() {
            if (!playing || mp == null) return;
            try {
                int p = mp.getCurrentPosition();
                if (p >= 0) posMs = p;
                if (cb != null) cb.onPosition(posMs, true);
            } catch (Throwable ignored) { }
            if (playing) h.postDelayed(this, 200);
        }
    };

    private final Runnable gainRampTick = new Runnable() {
        @Override public void run() {
            if (mp == null || rampStepsLeft <= 0) return;
            try {
                if (rampStepsLeft == 1) {
                    appliedLinear = rampTargetLinear;
                    rampStepsLeft = 0;
                } else {
                    appliedLinear += (rampTargetLinear - appliedLinear) / rampStepsLeft;
                    rampStepsLeft--;
                    h.postDelayed(this, 15);
                }
                mp.setVolume(appliedLinear, appliedLinear);
            } catch (Throwable ignored) {
                rampStepsLeft = 0;
            }
        }
    };

    private void cancelGainRamp() {
        h.removeCallbacks(gainRampTick);
        rampStepsLeft = 0;
    }

    private void startPositionTick() {
        h.removeCallbacks(positionTick);
        h.postDelayed(positionTick, 200);
    }

    private void stopPositionTick() {
        h.removeCallbacks(positionTick);
    }

    public void setCallback(Callback c) { cb = c; }

    public boolean isPlaying() { return playing; }
    public boolean isPreparing() { return preparing; }
    public int positionMs() { return posMs; }
    public int durationSec() { return durationSec; }
    public String lastUrl() { return lastUrl; }

    /** 打开并播放新的数据源；prepare 在 player 线程阻塞，不阻塞 UI/JS */
    public boolean playUrl(final String url) {
        return playUrl(url, 0);
    }

    /** 纵深防御：在 player 后台线程中最终校验播放源（允许的 HTTP/HTTPS URL 或曲库白名单常规文件） */
    private String validateDataSource(String raw) throws IOException {
        if (raw == null) throw new IOException("播放源为空");
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.indexOf('\0') >= 0) {
            throw new IOException("非法播放源");
        }
        if (PlaybackPathGuard.hasUriScheme(trimmed)) {
            return BridgeNet.validateUrl(trimmed).url.toString();
        }
        String safePath = BridgeStorage.resolveAllowedPlaybackFile(appContext, trimmed);
        if (safePath == null) {
            throw new IOException("本地播放路径不在允许的曲库目录内: " + trimmed);
        }
        return safePath;
    }

    /** 打开并播放新的数据源，支持在 prepare 完成后原子定位到 initialSeekMs */
    public boolean playUrl(final String url, final int initialSeekMs) {
        if (url == null || url.trim().isEmpty()) return false;
        preparing = true;
        return post(() -> {
            try {
                cancelGainRamp();
                stopPositionTick();
                playing = false;
                String safeDataSource = validateDataSource(url);
                lastUrl = safeDataSource;
                if (mp == null) initOnThread();
                mp.reset();
                mp.setDataSource(safeDataSource);
                mp.prepare();      // 阻塞在 player 线程
                durationSec = safeDur();
                if (initialSeekMs > 0) {
                    try {
                        mp.seekTo(initialSeekMs);
                        posMs = initialSeekMs;
                    } catch (Throwable ignored) {
                        posMs = 0;
                    }
                } else {
                    posMs = 0;
                }
                desidePrepared();
            } catch (Throwable t) {
                preparing = false;
                playing = false;
                stopPositionTick();
                android.util.Log.w("MusicPlay", "engine playUrl 失败", t);
                if (cb != null) cb.onError(-1, 0);
            }
        });
    }

    /** prepare 已在 playUrl 内完成，这里统一切换到播放态 */
    private void desidePrepared() {
        preparing = false;
        if (cb != null) cb.onPrepared(durationSec);
        playInternal();
    }

    private void playInternal() {
        try {
            if (mp != null) {
                applyVolumeInternal();
                mp.start();
                playing = true;
                startPositionTick();
                android.util.Log.i("MusicPlay", "engine started");
                if (cb != null) cb.onStarted();
            }
        } catch (Throwable t) {
            playing = false;
            stopPositionTick();
            android.util.Log.w("MusicPlay", "engine start 失败", t);
            if (cb != null) cb.onError(-1, 0);
        }
    }

    public boolean pause() {
        return post(() -> {
            try {
                stopPositionTick();
                if (mp != null && mp.isPlaying()) mp.pause();
                posMs = mp != null ? Math.max(0, mp.getCurrentPosition()) : posMs;
                playing = false;
                android.util.Log.i("MusicPlay", "engine paused pos=" + posMs);
                if (cb != null) cb.onPaused();
            } catch (Throwable t) {
                android.util.Log.w("MusicPlay", "engine pause 失败", t);
            }
        });
    }

    /** 恢复：若是数据源失效导致的暂停，调用方应先 playUrl(lastUrl, pos) */
    public boolean resume() {
        return post(() -> {
            try {
                if (mp != null && !mp.isPlaying()) {
                    applyVolumeInternal();
                    mp.start();
                    playing = true;
                    startPositionTick();
                    android.util.Log.i("MusicPlay", "engine resumed");
                    if (cb != null) cb.onStarted();
                }
            } catch (Throwable t) {
                playing = false;
                stopPositionTick();
                android.util.Log.w("MusicPlay", "engine resume 失败", t);
                if (cb != null) cb.onError(-1, 0);
            }
        });
    }

    public boolean seek(final int ms) {
        return post(() -> {
            try { if (mp != null) { mp.seekTo(Math.max(0, ms)); posMs = Math.max(0, ms); } } catch (Throwable ignored) { }
        });
    }

    public boolean setVolume(final float linear) {
        return post(() -> {
            try { if (mp != null) mp.setVolume(linear, linear); } catch (Throwable ignored) { }
        });
    }

    /** 音量平衡：<=0 用系统纯音量衰减（0 DSP 染色）；>0 优先 DynamicsProcessing + 透明限幅器，低版本回退 LoudnessEnhancer */
    public boolean setGain(final float db) {
        gainDb = db;
        return post(() -> applyGainInternal(true));
    }

    private void disableEffectsInternal() {
        if (enhancer != null) {
            try { enhancer.setTargetGain(0); enhancer.setEnabled(false); } catch (Throwable ignored) { }
        }
        if (dynamics != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            DynamicsHelper.disable(dynamics);
        }
    }

    private void applyGainInternal(boolean allowRamp) {
        try {
            if (mp == null) return;
            cancelGainRamp();
            float db = gainDb;
            float duck = duckFactor;
            if (db <= 0f) {
                disableEffectsInternal();
                float linear = (float) Math.pow(10.0, db / 20.0);
                if (linear < 0.02f) linear = 0.02f;
                if (linear > 1f) linear = 1f;
                float target = linear * duck;
                if (allowRamp && playing && Math.abs(target - appliedLinear) > 0.03f) {
                    rampTargetLinear = target;
                    rampStepsLeft = 4;
                    h.postDelayed(gainRampTick, 15);
                } else {
                    appliedLinear = target;
                    mp.setVolume(target, target);
                }
                return;
            }

            appliedLinear = duck;
            mp.setVolume(duck, duck);
            int sid = mp.getAudioSessionId();
            if (sid <= 0) return;

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && !dynamicsUnavailable) {
                try {
                    dynamics = DynamicsHelper.apply(dynamics, sid, db);
                    if (enhancer != null) {
                        try { enhancer.setTargetGain(0); enhancer.setEnabled(false); } catch (Throwable ignored) { }
                    }
                    return;
                } catch (Throwable t) {
                    android.util.Log.w("MusicPlay", "DynamicsProcessing 初始化失败，回退 LoudnessEnhancer", t);
                    DynamicsHelper.release(dynamics);
                    dynamics = null;
                    dynamicsUnavailable = true;
                }
            }

            // API 24-27 或固件不支持 DynamicsProcessing 时的安全回退（限制过载避免破音）
            float safeDb = Math.min(db, 8.0f);
            if (enhancer == null) {
                enhancer = new android.media.audiofx.LoudnessEnhancer(sid);
            }
            enhancer.setTargetGain(Math.round(safeDb * 100f));
            enhancer.setEnabled(true);
        } catch (Throwable ignored) { }
    }

    private void applyVolumeInternal() {
        try { applyGainInternal(false); } catch (Throwable ignored) { }
    }

    /** 被其它 App 抢占时的闪避（0.2 倍）与恢复 */
    public boolean setDucked(final boolean ducked) {
        duckFactor = ducked ? 0.2f : 1f;
        return post(() -> applyGainInternal(false));
    }

    public void release() {
        post(() -> {
            cancelGainRamp();
            stopPositionTick();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                DynamicsHelper.release(dynamics);
            }
            dynamics = null;
            try { if (enhancer != null) { enhancer.release(); enhancer = null; } } catch (Throwable ignored) { }
            try { if (mp != null) { mp.release(); mp = null; } } catch (Throwable ignored) { }
            playing = false;
            preparing = false;
        });
        // 给队列一点时间执行完 release，再退出线程
        h.postDelayed(this::quitThread, 300);
    }

    /** 隔离 API 28+ DynamicsProcessing 类引用，避免 API 24-27 设备类校验失败 */
    private static final class DynamicsHelper {
        static Object apply(Object existing, int audioSessionId, float gainDb) {
            DynamicsProcessing dp = (DynamicsProcessing) existing;
            if (dp == null) {
                DynamicsProcessing.Config cfg = new DynamicsProcessing.Config.Builder(
                        DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
                        2,
                        false, 0,
                        false, 0,
                        false, 0,
                        true
                ).build();
                dp = new DynamicsProcessing(0, audioSessionId, cfg);
                // 透明防削波限幅器：1ms 起振 / 60ms 释放 / 10:1 / -1.0 dBFS 阈值 / 0 dB 后置增益
                DynamicsProcessing.Limiter limiter = new DynamicsProcessing.Limiter(
                        true, true, 0, 1.0f, 60.0f, 10.0f, -1.0f, 0.0f);
                dp.setLimiterAllChannelsTo(limiter);
            }
            dp.setInputGainAllChannelsTo(gainDb);
            dp.setEnabled(true);
            return dp;
        }

        static void disable(Object existing) {
            if (existing instanceof DynamicsProcessing) {
                try {
                    DynamicsProcessing dp = (DynamicsProcessing) existing;
                    dp.setInputGainAllChannelsTo(0f);
                    dp.setEnabled(false);
                } catch (Throwable ignored) { }
            }
        }

        static void release(Object existing) {
            if (existing instanceof DynamicsProcessing) {
                try { ((DynamicsProcessing) existing).release(); } catch (Throwable ignored) { }
            }
        }
    }

    private void quitThread() {
        try { thread.quitSafely(); } catch (Throwable ignored) { }
    }

    private int safeDur() {
        try { return mp != null ? Math.max(0, mp.getDuration() / 1000) : 0; } catch (Throwable t) { return 0; }
    }

    private boolean post(Runnable r) {
        if (Thread.currentThread() == thread) { r.run(); return true; }
        return h.post(r);
    }

    public boolean onPlayerThread() {
        return Thread.currentThread() == thread;
    }

    public Looper looper() { return thread.getLooper(); }
}
