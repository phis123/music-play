package com.phis.musicplay;

/**
 * 播放状态桥接节流与合并器：
 * 追踪最近一次下发给 WebView 的 playing / durSec，
 * 仅在开始播放（含暂停恢复/切歌/错误重置后）或时长变化时合并下发 window.onPlaying(durSec)，
 * 稳定播放期间每秒仅下发一次 window.onTick(posSec)。
 */
final class BridgeStateCoalescer {
    private boolean lastPlaying = false;
    private int lastDurSec = -1;

    synchronized String nextScript(boolean playing, int posSec, int durSec) {
        boolean sendPlaying = playing && (!lastPlaying || durSec != lastDurSec);
        boolean sendPaused = !playing && lastPlaying;
        lastPlaying = playing;
        lastDurSec = playing ? durSec : -1;
        if (sendPlaying) {
            return "window.onTick&&window.onTick(" + posSec + ");window.onPlaying&&window.onPlaying(" + durSec + ")";
        }
        if (sendPaused) {
            return "window.onTick&&window.onTick(" + posSec + ");window.onPaused&&window.onPaused()";
        }
        return "window.onTick&&window.onTick(" + posSec + ")";
    }

    synchronized void reset() {
        lastPlaying = false;
        lastDurSec = -1;
    }
}
