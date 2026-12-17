package com.phis.musicplay;

import android.content.Context;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/** 悬浮歌词：透明底 + 拖动 + 锁定(触摸穿透) + 轻点呼出迷你控制栏 + 换色/字号/底衬（全 UI 线程安全） */
public class LyricsOverlay {

    private static final long TOOLBAR_AUTO_HIDE_MS = 3500L;
    private static volatile LyricsOverlay inst;

    private final Context ctx;
    private final WindowManager wm;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private View root;
    private LinearLayout toolbar;
    private TextView line1, line2;
    private GradientDrawable bgDrawable;
    private WindowManager.LayoutParams lp;
    private volatile boolean showing = false;
    private volatile boolean locked = false;
    private volatile int color = 0xFFFFFFFF;
    private volatile int fontSizeSp = 18;
    private volatile int bgAlpha = 0; // 0 ~ 220
    private int appliedColor = 0;
    private int appliedSizeSp = 0;
    private int appliedBgAlpha = -1;
    private volatile String lastLine1 = "";
    private volatile String lastLine2 = "";
    private final Runnable applyStyleTask = this::applyStyleOnUi;
    private final Runnable hideToolbarTask = this::hideToolbarOnUi;

    private LyricsOverlay(Context c) {
        this.ctx = c.getApplicationContext();
        this.wm = (WindowManager) this.ctx.getSystemService(Context.WINDOW_SERVICE);
    }

    public static LyricsOverlay get(Context c) {
        if (inst == null) {
            synchronized (LyricsOverlay.class) {
                if (inst == null) inst = new LyricsOverlay(c);
            }
        }
        return inst;
    }

    private void runOnUi(final Runnable r) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try { r.run(); } catch (Throwable ignored) { }
        } else {
            ui.post(() -> {
                try { r.run(); } catch (Throwable ignored) { }
            });
        }
    }

    public static boolean canDraw(Context c) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return Settings.canDrawOverlays(c);
    }

    public boolean isShowing() { return showing; }
    public boolean isLocked() { return locked; }

    public void show() {
        if (!canDraw(ctx)) return;
        showing = true;
        runOnUi(() -> {
            if (!showing) return;
            if (root != null) {
                applyStyleOnUi();
                if (!locked) showToolbarTemporarily();
                return;
            }
            LinearLayout box = new LinearLayout(ctx);
            box.setOrientation(LinearLayout.VERTICAL);
            box.setGravity(Gravity.CENTER_HORIZONTAL);
            box.setPadding(dp(12), dp(6), dp(12), dp(6));

            toolbar = buildToolbar();
            box.addView(toolbar);

            line1 = new TextView(ctx);
            line1.setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSizeSp);
            line1.setGravity(Gravity.CENTER);
            line1.setMaxLines(2);
            line1.setShadowLayer(6f, 0f, 1f, 0xCC000000);
            line1.setText(lastLine1);

            line2 = new TextView(ctx);
            line2.setTextSize(TypedValue.COMPLEX_UNIT_SP, Math.max(11, fontSizeSp - 4));
            line2.setGravity(Gravity.CENTER);
            line2.setMaxLines(2);
            line2.setShadowLayer(6f, 0f, 1f, 0xCC000000);
            line2.setText(lastLine2);

            box.addView(line1);
            box.addView(line2);

            bgDrawable = new GradientDrawable();
            bgDrawable.setCornerRadius(dp(12));
            bgDrawable.setColor(0x00000000);
            box.setBackground(bgDrawable);
            appliedColor = 0;
            appliedSizeSp = 0;
            appliedBgAlpha = -1;

            int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                    : WindowManager.LayoutParams.TYPE_PHONE;

            lp = new WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    type,
                    flagsForState(),
                    PixelFormat.TRANSLUCENT);
            lp.gravity = Gravity.TOP | Gravity.START;
            lp.x = dp(12);
            lp.y = dp(120);

            box.setOnTouchListener(new View.OnTouchListener() {
                float downX, downY;
                int startX, startY;
                boolean moved;
                @Override
                public boolean onTouch(View v, MotionEvent e) {
                    if (locked || lp == null || root == null) return false;
                    switch (e.getAction()) {
                        case MotionEvent.ACTION_DOWN:
                            downX = e.getRawX(); downY = e.getRawY();
                            startX = lp.x; startY = lp.y;
                            moved = false;
                            return true;
                        case MotionEvent.ACTION_MOVE:
                            int dx = (int) (e.getRawX() - downX);
                            int dy = (int) (e.getRawY() - downY);
                            if (Math.abs(dx) > 8 || Math.abs(dy) > 8) moved = true;
                            if (moved) {
                                lp.x = startX + dx;
                                lp.y = startY + dy;
                                try { wm.updateViewLayout(root, lp); } catch (Throwable ignored) { }
                            }
                            return true;
                        case MotionEvent.ACTION_UP:
                            if (!moved) {
                                toggleToolbarOnUi();
                            } else if (toolbar != null && toolbar.getVisibility() == View.VISIBLE) {
                                scheduleToolbarAutoHide();
                            }
                            return true;
                    }
                    return false;
                }
            });

            root = box;
            applyStyleOnUi();
            try {
                wm.addView(root, lp);
                showing = true;
                if (!locked) showToolbarTemporarily();
            } catch (Throwable e) {
                root = null;
                toolbar = null;
                line1 = null;
                line2 = null;
                lp = null;
                showing = false;
            }
        });
    }

    private LinearLayout buildToolbar() {
        LinearLayout bar = new LinearLayout(ctx);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(6), dp(3), dp(6), dp(3));

        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        barLp.bottomMargin = dp(4);
        bar.setLayoutParams(barLp);

        GradientDrawable pillBg = new GradientDrawable();
        pillBg.setCornerRadius(dp(16));
        pillBg.setColor(0xCC181B24);
        pillBg.setStroke(dp(1), 0x33FFFFFF);
        bar.setBackground(pillBg);

        TextView lockBtn = new TextView(ctx);
        lockBtn.setText("\uD83D\uDD12 \u9501\u5B9A\u7A7F\u900F");
        lockBtn.setTextColor(0xFFFFFFFF);
        lockBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        lockBtn.setPadding(dp(10), dp(4), dp(10), dp(4));
        lockBtn.setClickable(true);
        lockBtn.setOnClickListener(v -> setLocked(true, true));

        View divider = new View(ctx);
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(dp(1), dp(12));
        divLp.leftMargin = dp(2);
        divLp.rightMargin = dp(2);
        divider.setLayoutParams(divLp);
        divider.setBackgroundColor(0x44FFFFFF);

        TextView closeBtn = new TextView(ctx);
        closeBtn.setText("\u2715 \u5173\u95ED");
        closeBtn.setTextColor(0xFFE5E7EB);
        closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        closeBtn.setPadding(dp(10), dp(4), dp(10), dp(4));
        closeBtn.setClickable(true);
        closeBtn.setOnClickListener(v -> {
            hide();
            try { Toast.makeText(ctx, "桌面歌词已关闭", Toast.LENGTH_SHORT).show(); } catch (Throwable ignored) { }
            notifyServiceAndJs();
        });

        bar.addView(lockBtn);
        bar.addView(divider);
        bar.addView(closeBtn);
        bar.setVisibility(View.GONE);
        return bar;
    }

    private void toggleToolbarOnUi() {
        if (locked || toolbar == null) return;
        if (toolbar.getVisibility() == View.VISIBLE) {
            hideToolbarOnUi();
        } else {
            showToolbarTemporarily();
        }
    }

    private void showToolbarTemporarily() {
        if (locked || toolbar == null) return;
        toolbar.setVisibility(View.VISIBLE);
        scheduleToolbarAutoHide();
    }

    private void scheduleToolbarAutoHide() {
        ui.removeCallbacks(hideToolbarTask);
        ui.postDelayed(hideToolbarTask, TOOLBAR_AUTO_HIDE_MS);
    }

    private void hideToolbarOnUi() {
        ui.removeCallbacks(hideToolbarTask);
        if (toolbar != null) {
            toolbar.setVisibility(View.GONE);
        }
    }

    private int flagsForState() {
        int f = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS;
        if (locked) f |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;  // 触摸穿透
        return f;
    }

    public void setLocked(boolean lock) {
        setLocked(lock, true);
    }

    public void setLocked(final boolean lock, final boolean showToast) {
        locked = lock;
        runOnUi(() -> {
            if (lock) {
                hideToolbarOnUi();
            }
            if (root != null && lp != null) {
                lp.flags = flagsForState();
                try { wm.updateViewLayout(root, lp); } catch (Throwable ignored) { }
            }
            if (showToast && lock) {
                try {
                    Toast.makeText(ctx, "桌面歌词已锁定穿透，可在通知栏点击解锁", Toast.LENGTH_SHORT).show();
                } catch (Throwable ignored) { }
            }
            notifyServiceAndJs();
        });
    }

    private void notifyServiceAndJs() {
        try {
            if (PlaybackService.instance != null) PlaybackService.instance.refresh();
        } catch (Throwable ignored) { }
        try {
            final MainActivity a = MainActivity.current;
            if (a != null && !a.isDestroyed()) {
                final String code = "window.onMediaToggleLyrics&&window.onMediaToggleLyrics("
                        + (showing ? "true" : "false") + "," + (locked ? "true" : "false") + ")";
                a.runOnUiThread(() -> {
                    try {
                        if (!a.isDestroyed() && a.webView != null) {
                            a.webView.evaluateJavascript(code, null);
                        }
                    } catch (Throwable ignored) { }
                });
            }
        } catch (Throwable ignored) { }
    }

    public void setColor(int c) {
        color = c;
        if (!showing) return;
        ui.removeCallbacks(applyStyleTask);
        ui.post(applyStyleTask);
    }

    public void setStyle(int c, int sizeSp, int alpha) {
        color = c;
        fontSizeSp = Math.max(12, Math.min(30, sizeSp));
        bgAlpha = Math.max(0, Math.min(220, alpha));
        if (!showing) return;
        ui.removeCallbacks(applyStyleTask);
        ui.post(applyStyleTask);
    }

    private void applyStyleOnUi() {
        if (!showing || root == null || line1 == null || line2 == null) return;
        try {
            int c = color;
            int sz = fontSizeSp;
            int al = bgAlpha;
            if (c != appliedColor) {
                appliedColor = c;
                line1.setTextColor(c);
                line2.setTextColor((c & 0x00FFFFFF) | 0xCC000000);
            }
            if (sz != appliedSizeSp) {
                appliedSizeSp = sz;
                line1.setTextSize(TypedValue.COMPLEX_UNIT_SP, sz);
                line2.setTextSize(TypedValue.COMPLEX_UNIT_SP, Math.max(11, sz - 4));
            }
            if (al != appliedBgAlpha && bgDrawable != null) {
                appliedBgAlpha = al;
                bgDrawable.setColor(al <= 0 ? 0x00000000 : (((al & 0xFF) << 24) | 0x00121318));
            }
        } catch (Throwable ignored) { }
    }

    public void hide() {
        showing = false;
        locked = false;
        runOnUi(() -> {
            ui.removeCallbacks(hideToolbarTask);
            if (root != null) {
                try { wm.removeView(root); } catch (Throwable ignored) { }
            }
            root = null;
            toolbar = null;
            line1 = null;
            line2 = null;
            lp = null;
            bgDrawable = null;
        });
    }

    public void setText(final String a, final String b) {
        lastLine1 = a == null ? "" : a;
        lastLine2 = b == null ? "" : b;
        if (!showing) return;
        runOnUi(() -> {
            if (root == null || line1 == null || line2 == null) return;
            line1.setText(lastLine1);
            line2.setText(lastLine2);
        });
    }

    /** 一行式悬浮词状态摘要（供诊断快照） */
    public String diagState() {
        return "悬浮词: showing=" + showing + " locked=" + locked
                + " color=#" + Integer.toHexString(color) + " sizeSp=" + fontSizeSp + " bgAlpha=" + bgAlpha;
    }

    private int dp(int v) {
        return (int) (v * ctx.getResources().getDisplayMetrics().density);
    }
}
