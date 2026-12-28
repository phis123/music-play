package com.phis.musicplay;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.view.DisplayCutout;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.JavascriptInterface;
import android.widget.FrameLayout;

import java.util.Locale;

public class MainActivity extends Activity {

    private WebView web;
    public WebView webView;
    public static MainActivity current;
    private Bridge bridge;
    private boolean isDebuggable = false;
    private volatile boolean destroyed = false;
    private volatile float safeTopCss = 0f;
    private volatile float safeBottomCss = 0f;
    private volatile boolean pageReady = false;
    private volatile boolean lastDarkBg = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Edge-to-edge 透明状态栏与导航栏，图标极性跟随主题与 #np 深色舞台
        boolean sysDark = (getResources().getConfiguration().uiMode
                & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        lastDarkBg = sysDark;
        setupEdgeToEdge(sysDark);

        isDebuggable = (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (isDebuggable && Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        // 诊断：全局崩溃捕获 + 会话日志
        try { Diag.installWithActivity(this); Diag.writeLifecycle(this, "MainActivity.onCreate"); } catch (Throwable ignored) { }

        web = new WebView(this) {
            @Override
            protected void onWindowVisibilityChanged(int visibility) {
                // 传递真实窗口可见性给 Chromium，避免后台空闲时持续唤醒耗电
                super.onWindowVisibilityChanged(visibility);
            }
        };
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setTextZoom(100);
        web.setWebViewClient(new WebViewClient() {
            private boolean allowUrl(String url) {
                if (url == null) return false;
                if (url.startsWith("file:///android_asset/")) return true;
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    try {
                        android.content.Intent i = new android.content.Intent(
                                android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url));
                        startActivity(i);
                    } catch (Exception ignored) { }
                }
                return false;
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !allowUrl(url);
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                String url = request != null && request.getUrl() != null ? request.getUrl().toString() : null;
                return !allowUrl(url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageReady = true;
                injectSafeAreaInsets();
                applySystemBars(lastDarkBg);
                if (view != null) {
                    view.requestApplyInsets();
                }
            }

            /** 开发期覆盖：外部目录 files/dev/ 下存在同名文件时优先使用它。
             *  这样改 JS/CSS 只要 adb push + 重启 App，不必重新安装（vivo 装包必须人工点确认）。
             *  正式使用时该目录不存在，行为与纯 assets 完全一致。 */
            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(WebView view, android.webkit.WebResourceRequest req) {
                String u = req != null && req.getUrl() != null ? req.getUrl().toString() : null;
                android.webkit.WebResourceResponse r = shouldInterceptRequest(view, u);
                if (r != null) return r;
                return super.shouldInterceptRequest(view, req);
            }

            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(WebView view, String url) {
                if (!isDebuggable) return null;
                try {
                    final String prefix = "file:///android_asset/";
                    if (url == null || !url.startsWith(prefix)) return null;
                    String rel = url.substring(prefix.length());
                    int q = rel.indexOf('?');
                    if (q >= 0) rel = rel.substring(0, q);
                    java.io.File devDir = new java.io.File(getExternalFilesDir(null), "dev");
                    java.io.File f = new java.io.File(devDir, rel);
                    String devCanon = devDir.getCanonicalPath();
                    String fileCanon = f.getCanonicalPath();
                    if (!fileCanon.startsWith(devCanon + java.io.File.separator) || !f.isFile()) return null;
                    String mime = "text/plain";
                    if (rel.endsWith(".js")) mime = "application/javascript";
                    else if (rel.endsWith(".css")) mime = "text/css";
                    else if (rel.endsWith(".html")) mime = "text/html";
                    else if (rel.endsWith(".json")) mime = "application/json";
                    else if (rel.endsWith(".svg")) mime = "image/svg+xml";
                    android.util.Log.i("MusicPlay", "dev 覆盖: " + rel);
                    return new android.webkit.WebResourceResponse(mime, "UTF-8",
                            new java.io.FileInputStream(f));
                } catch (Throwable t) {
                    return null;
                }
            }
        });
        web.setBackgroundColor(sysDark ? 0xFF0C1018 : 0xFFF5F5F8);

        bridge = new Bridge(this, web);
        web.addJavascriptInterface(bridge, "Android");
        web.addJavascriptInterface(new UiBridge(this), "AndroidUi");

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(sysDark ? 0xFF0C1018 : 0xFFF5F5F8);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);
        attachSafeAreaInsetsListener(root);

        requestAudioPermission();
        webView = web;
        current = this;
        PlaybackService.start(this);
        web.loadUrl("file:///android_asset/index.html");
    }

    private void setupEdgeToEdge(boolean initialDarkBg) {
        try {
            Window w = getWindow();
            if (w == null) return;
            w.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                    | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
            w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            w.setStatusBarColor(Color.TRANSPARENT);
            w.setNavigationBarColor(Color.TRANSPARENT);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = w.getAttributes();
                lp.layoutInDisplayCutoutMode =
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                w.setAttributes(lp);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                w.setStatusBarContrastEnforced(false);
                w.setNavigationBarContrastEnforced(false);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                w.setDecorFitsSystemWindows(false);
            } else {
                View decor = w.getDecorView();
                int flags = decor.getSystemUiVisibility();
                flags |= View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
                decor.setSystemUiVisibility(flags);
            }
            applySystemBars(initialDarkBg);
        } catch (Throwable ignored) { }
    }

    private void attachSafeAreaInsetsListener(final View targetView) {
        if (targetView == null) return;
        targetView.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int topPx;
                int bottomPx;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    Insets sys = insets.getInsets(
                            WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    topPx = sys.top;
                    bottomPx = sys.bottom;
                } else {
                    topPx = insets.getSystemWindowInsetTop();
                    bottomPx = insets.getSystemWindowInsetBottom();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        DisplayCutout cutout = insets.getDisplayCutout();
                        if (cutout != null) {
                            topPx = Math.max(topPx, cutout.getSafeInsetTop());
                            bottomPx = Math.max(bottomPx, cutout.getSafeInsetBottom());
                        }
                    }
                }
                float density = getResources().getDisplayMetrics().density;
                if (density <= 0f) density = 1f;
                safeTopCss = topPx / density;
                safeBottomCss = bottomPx / density;
                injectSafeAreaInsets();
                return insets;
            }
        });
        targetView.requestApplyInsets();
    }

    public void injectSafeAreaInsets() {
        if (!pageReady || destroyed || web == null) return;
        final String js = String.format(
                Locale.US,
                "(function(){var s=document.documentElement.style;"
                        + "s.setProperty('--safe-top','%.2fpx');"
                        + "s.setProperty('--safe-t','%.2fpx');"
                        + "s.setProperty('--safe-bottom','%.2fpx');"
                        + "s.setProperty('--safe-b','%.2fpx');})();",
                safeTopCss, safeTopCss, safeBottomCss, safeBottomCss);
        runOnUiThread(() -> {
            if (!destroyed && !isDestroyed() && web != null) {
                web.evaluateJavascript(js, null);
            }
        });
    }

    private void requestAudioPermission() {
        String perm = Build.VERSION.SDK_INT >= 33
                ? Manifest.permission.READ_MEDIA_AUDIO
                : Manifest.permission.READ_EXTERNAL_STORAGE;
        java.util.ArrayList<String> need = new java.util.ArrayList<>();
        if (checkSelfPermission(perm) != PackageManager.PERMISSION_GRANTED) need.add(perm);
        // Android 13+ 前台播放服务的通知需要运行时权限，否则通知栏/锁屏控制不显示
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), 1);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        super.onRequestPermissionsResult(code, perms, res);
        boolean granted = false;
        if (res != null) {
            for (int r : res) {
                if (r == PackageManager.PERMISSION_GRANTED) {
                    granted = true;
                    break;
                }
            }
        }
        // 仅在真正获批且页面尚未销毁时重载，避免拒绝权限或退出后空刷/崩溃
        if (!granted || destroyed || isDestroyed() || isFinishing() || web == null) return;
        web.postDelayed(() -> {
            if (!destroyed && !isDestroyed() && !isFinishing() && web != null) {
                web.reload();
            }
        }, 300);
    }

    private boolean keepWebTimersAlive() {
        PlaybackService s = PlaybackService.instance;
        boolean active = s != null && (s.isPlaying() || s.isPreparing());
        return PlaybackService.isBgTaskActive() || active;
    }

    @Override
    protected void onResume() {
        super.onResume();
        try { Diag.writeLifecycle(this, "onResume"); } catch (Throwable ignored) { }
        if (web != null) {
            web.onResume();
            web.resumeTimers();
            web.evaluateJavascript("window.onAppResume&&window.onAppResume()", null);
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        try { Diag.writeLifecycle(this, "onPause"); } catch (Throwable ignored) { }
        if (web != null) {
            if (keepWebTimersAlive()) {
                web.resumeTimers();
            } else {
                web.onPause();
                web.pauseTimers();
            }
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (web != null) {
            if (keepWebTimersAlive()) {
                web.resumeTimers();
            } else {
                web.onPause();
                web.pauseTimers();
            }
        }
    }

    @Override
    public void onBackPressed() {
        // 前端优先处理返回
        web.evaluateJavascript(
                "(function(){try{return window.onAndroidBack&&window.onAndroidBack()?'1':'0'}catch(e){return '0'}})()",
                v -> {
                    if (v == null || !v.contains("1")) {
                        if (web.canGoBack()) web.goBack();
                        else if (keepWebTimersAlive()) moveTaskToBack(true);
                        else finish();
                    }
                });
    }

    /**
     * 切换透明状态栏与导航栏图标极性：
     * dark == true  (深色主题或 #np 播放页展开) -> 白色图标
     * dark == false (浅色主题且 #np 关闭)      -> 深色图标
     */
    public void applySystemBars(final boolean dark) {
        lastDarkBg = dark;
        runOnUiThread(() -> {
            try {
                Window w = getWindow();
                if (w == null) return;
                w.setStatusBarColor(Color.TRANSPARENT);
                w.setNavigationBarColor(Color.TRANSPARENT);

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowInsetsController ctrl = w.getInsetsController();
                    if (ctrl != null) {
                        int lightMask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                        ctrl.setSystemBarsAppearance(dark ? 0 : lightMask, lightMask);
                    }
                } else {
                    View decor = w.getDecorView();
                    int flags = decor.getSystemUiVisibility();
                    flags |= View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
                    if (dark) {
                        flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                        }
                    } else {
                        flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                        }
                    }
                    decor.setSystemUiVisibility(flags);
                }

                if (web != null) {
                    web.setBackgroundColor(dark ? 0xFF0C1018 : 0xFFF5F5F8);
                }
            } catch (Throwable ignored) { }
        });
    }

    private static final class UiBridge {
        private final MainActivity act;
        UiBridge(MainActivity act) { this.act = act; }
        @JavascriptInterface
        public void setDarkBars(final boolean dark) {
            act.applySystemBars(dark);
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        try { Diag.writeLifecycle(this, "onDestroy"); } catch (Throwable ignored) { }
        PlaybackService.setListener(null);
        if (bridge != null) {
            bridge.destroy();
            bridge = null;
        }
        if (current == this) current = null;
        if (web != null) {
            web.destroy();
            web = null;
        }
        webView = null;
        super.onDestroy();
    }
}
