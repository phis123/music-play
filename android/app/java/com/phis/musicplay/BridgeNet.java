package com.phis.musicplay;

import android.app.Activity;
import android.media.MediaScannerConnection;
import android.os.Environment;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.util.Collections;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicInteger;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SNIServerName;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * Android 端 HTTP 请求与音频下载（与桌面端 netapi.js 对齐 200MB 上限、网易云域名/IP 白名单与原子落盘）。
 * 由 Bridge 门面委托调用。
 */
final class BridgeNet {

    /** 单文件下载上限 200MB（对齐桌面端 netapi.js::MAX_DOWNLOAD_BYTES） */
    static final long MAX_DOWNLOAD_BYTES = 200L * 1024 * 1024;
    /** 在线试听临时缓存上限 64MB，防内存/磁盘耗尽 */
    static final long MAX_PREVIEW_BYTES = 64L * 1024 * 1024;
    /** 文本接口响应上限 16MB，防内存打爆 */
    static final int MAX_HTTP_TEXT_BYTES = 16 * 1024 * 1024;
    private static final int MAX_REDIRECTS = 5;
    static final String PREVIEW_CACHE_SUBDIR = "mp_preview";

    private static final String[] ALLOWED_HOST_SUFFIXES = {
            "163.com",
            "126.net",
            "127.net",
            "163yun.com",
            "netease.com",
    };

    private static final String[] ALLOWED_AUDIO_EXTS = {
            ".mp3", ".flac", ".m4a", ".wav", ".ogg", ".aac", ".opus", ".wma", ".ape"
    };

    interface JsEval {
        void eval(String code);
    }

    interface HostResolver {
        InetAddress[] resolve(String host) throws IOException;
    }

    interface ConnectionFactory {
        HttpURLConnection open(ValidatedTarget target, String method, int connectMs, int readMs) throws IOException;
    }

    interface PreviewCancelCheck {
        boolean isCancelled();
        void onConnectionOpened(HttpURLConnection conn);
    }

    interface PlaybackSink {
        void setLocalFile(String canonicalPath) throws IOException;
        void setPreviewFileDescriptor(FileDescriptor fd) throws IOException;
    }

    static final class PreviewCancelledException extends IOException {
        PreviewCancelledException() {
            super("试听加载已取消");
        }
    }

    private static final HostResolver DEFAULT_HOST_RESOLVER = new HostResolver() {
        @Override
        public InetAddress[] resolve(String host) throws IOException {
            return InetAddress.getAllByName(host);
        }
    };

    private static final ConnectionFactory DEFAULT_CONNECTION_FACTORY = new ConnectionFactory() {
        @Override
        public HttpURLConnection open(ValidatedTarget target, String method, int connectMs, int readMs) throws IOException {
            return configureConn(target, method, connectMs, readMs);
        }
    };

    private final Activity act;
    private final JsEval js;
    private final ExecutorService httpPool;
    private final ExecutorService downloadPool;

    BridgeNet(Activity act, JsEval js) {
        this.act = act;
        this.js = js;
        this.httpPool = Executors.newFixedThreadPool(4, namedDaemonFactory("mp-http-"));
        this.downloadPool = Executors.newFixedThreadPool(2, namedDaemonFactory("mp-dl-"));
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
        try { httpPool.shutdownNow(); } catch (Throwable ignored) { }
        try { downloadPool.shutdownNow(); } catch (Throwable ignored) { }
    }

    // ---------------- SSRF 域名 + IP + 重定向校验 ----------------

    static boolean isAllowedHost(String host) {
        if (host == null || host.isEmpty()) return false;
        String h = host.toLowerCase(Locale.ROOT);
        while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
        if (h.isEmpty()) return false;
        for (String suf : ALLOWED_HOST_SUFFIXES) {
            if (h.equals(suf) || h.endsWith("." + suf)) return true;
        }
        return false;
    }

    static boolean isBlockedAddress(InetAddress addr) {
        if (addr == null) return true;
        if (addr.isAnyLocalAddress()
                || addr.isLoopbackAddress()
                || addr.isLinkLocalAddress()
                || addr.isSiteLocalAddress()
                || addr.isMulticastAddress()) {
            return true;
        }
        byte[] raw = addr.getAddress();
        if (raw == null) return true;
        if (addr instanceof Inet4Address || raw.length == 4) {
            int b0 = raw[0] & 0xFF;
            int b1 = raw[1] & 0xFF;
            // 0.0.0.0/8, 100.64.0.0/10 (CGNAT), 192.0.0.0/24, 198.18.0.0/15, 240.0.0.0/4
            if (b0 == 0) return true;
            if (b0 == 100 && (b1 & 0xC0) == 64) return true;
            if (b0 == 192 && b1 == 0 && (raw[2] & 0xFF) == 0) return true;
            if (b0 == 198 && (b1 == 18 || b1 == 19)) return true;
            if (b0 >= 240) return true;
        } else if (addr instanceof Inet6Address && raw.length == 16) {
            int b0 = raw[0] & 0xFF;
            // Unique Local fc00::/7
            if ((b0 & 0xFE) == 0xFC) return true;
            // IPv4-mapped ::ffff:a.b.c.d
            boolean v4Mapped = true;
            for (int i = 0; i < 10; i++) if (raw[i] != 0) { v4Mapped = false; break; }
            if (v4Mapped && (raw[10] & 0xFF) == 0xFF && (raw[11] & 0xFF) == 0xFF) {
                try {
                    byte[] v4 = new byte[]{raw[12], raw[13], raw[14], raw[15]};
                    return isBlockedAddress(InetAddress.getByAddress(v4));
                } catch (Exception e) {
                    return true;
                }
            }
        }
        return false;
    }

    static final class ValidatedTarget {
        final URL url;
        final String host;
        final int port;
        final boolean https;
        final InetAddress[] addresses;

        ValidatedTarget(URL url, String host, int port, boolean https, InetAddress[] addresses) {
            this.url = url;
            this.host = host;
            this.port = port;
            this.https = https;
            this.addresses = addresses;
        }
    }

    /**
     * 绑定已校验 IP 的 SSLSocketFactory：
     * - 底层 TCP 套接字直连 validated InetAddress，不再二次解析 DNS（消除 DNS rebinding TOCTOU）；
     * - 向上层 TLS 握手传入原始域名并显式设置 SNIHostName，确保服务端 SNI 路由与证书校验正常。
     */
    private static final class PinnedSSLSocketFactory extends SSLSocketFactory {
        private final SSLSocketFactory delegate;
        private final InetAddress pinnedAddress;
        private final String originalHost;
        private final int connectTimeoutMs;

        PinnedSSLSocketFactory(
                SSLSocketFactory delegate, InetAddress pinnedAddress,
                String originalHost, int connectTimeoutMs) {
            this.delegate = delegate;
            this.pinnedAddress = pinnedAddress;
            this.originalHost = originalHost;
            this.connectTimeoutMs = connectTimeoutMs;
        }

        private Socket configureSni(Socket socket) {
            if (socket instanceof SSLSocket && originalHost != null && !originalHost.isEmpty()) {
                SSLSocket ssl = (SSLSocket) socket;
                SSLParameters params = ssl.getSSLParameters();
                if (params != null) {
                    params.setServerNames(Collections.<SNIServerName>singletonList(new SNIHostName(originalHost)));
                    ssl.setSSLParameters(params);
                }
            }
            return socket;
        }

        private Socket connectPinnedAndWrap(int port, InetAddress localHost, int localPort) throws IOException {
            Socket raw = new Socket();
            boolean ok = false;
            try {
                if (localHost != null) {
                    raw.bind(new InetSocketAddress(localHost, localPort));
                }
                raw.connect(new InetSocketAddress(pinnedAddress, port), connectTimeoutMs);
                Socket ssl = delegate.createSocket(raw, originalHost, port, true);
                ok = true;
                return configureSni(ssl);
            } finally {
                if (!ok) {
                    try { raw.close(); } catch (IOException ignored) { }
                }
            }
        }

        @Override
        public String[] getDefaultCipherSuites() {
            return delegate.getDefaultCipherSuites();
        }

        @Override
        public String[] getSupportedCipherSuites() {
            return delegate.getSupportedCipherSuites();
        }

        @Override
        public Socket createSocket() throws IOException {
            return configureSni(delegate.createSocket());
        }

        @Override
        public Socket createSocket(Socket s, String host, int port, boolean autoClose) throws IOException {
            return configureSni(delegate.createSocket(s, originalHost, port, autoClose));
        }

        @Override
        public Socket createSocket(String host, int port) throws IOException {
            return connectPinnedAndWrap(port, null, 0);
        }

        @Override
        public Socket createSocket(String host, int port, InetAddress localHost, int localPort) throws IOException {
            return connectPinnedAndWrap(port, localHost, localPort);
        }

        @Override
        public Socket createSocket(InetAddress address, int port) throws IOException {
            return connectPinnedAndWrap(port, null, 0);
        }

        @Override
        public Socket createSocket(InetAddress address, int port, InetAddress localAddress, int localPort) throws IOException {
            return connectPinnedAndWrap(port, localAddress, localPort);
        }
    }

    static String formatIpLiteral(InetAddress addr) {
        String ip = addr.getHostAddress();
        int pct = ip.indexOf('%');
        if (pct >= 0) ip = ip.substring(0, pct);
        if (addr instanceof Inet6Address && !ip.startsWith("[")) {
            return "[" + ip + "]";
        }
        return ip;
    }

    static String formatHostHeader(String host, int urlPort, boolean https) {
        int defaultPort = https ? 443 : 80;
        if (urlPort > 0 && urlPort != defaultPort) {
            return host + ":" + urlPort;
        }
        return host;
    }

    static URL buildPinnedUrl(ValidatedTarget target, InetAddress pinned) throws IOException {
        String ipLiteral = formatIpLiteral(pinned);
        String file = target.url.getFile();
        return new URL(target.url.getProtocol(), ipLiteral, target.url.getPort(), file == null ? "" : file);
    }

    static ValidatedTarget validateUrl(String urlStr) throws IOException {
        return validateUrl(urlStr, DEFAULT_HOST_RESOLVER);
    }

    static ValidatedTarget validateUrl(String urlStr, HostResolver resolver) throws IOException {
        if (urlStr == null || urlStr.trim().isEmpty()) {
            throw new IOException("空 URL");
        }
        URL u = new URL(urlStr.trim());
        String proto = u.getProtocol() == null ? "" : u.getProtocol().toLowerCase(Locale.ROOT);
        boolean https = "https".equals(proto);
        if (!https) {
            throw new IOException("仅允许 HTTPS 协议: " + proto);
        }
        if (u.getUserInfo() != null && !u.getUserInfo().isEmpty()) {
            throw new IOException("禁止 URL 携带认证信息");
        }
        String host = u.getHost();
        if (!isAllowedHost(host)) {
            throw new IOException("域名不在允许列表: " + host);
        }
        HostResolver r = resolver != null ? resolver : DEFAULT_HOST_RESOLVER;
        InetAddress[] addrs = r.resolve(host);
        if (addrs == null || addrs.length == 0) {
            throw new IOException("域名解析失败: " + host);
        }
        for (InetAddress a : addrs) {
            if (isBlockedAddress(a)) {
                throw new IOException("禁止访问内网/环回地址: " + host);
            }
        }
        int port = u.getPort() > 0 ? u.getPort() : (https ? 443 : 80);
        return new ValidatedTarget(u, host, port, https, addrs);
    }

    /** 快速语法与域名预检（不做 DNS/网络 I/O，可在 JS/主线程安全调用，强制 HTTPS） */
    static boolean isAllowedHttpUrlSyntax(String urlStr) {
        if (urlStr == null || urlStr.trim().isEmpty()) return false;
        try {
            URL u = new URL(urlStr.trim());
            String proto = u.getProtocol() == null ? "" : u.getProtocol().toLowerCase(Locale.ROOT);
            if (!"https".equals(proto)) return false;
            if (u.getUserInfo() != null && !u.getUserInfo().isEmpty()) return false;
            return isAllowedHost(u.getHost());
        } catch (Exception ignored) {
            return false;
        }
    }

    private static HttpURLConnection configureConn(
            final ValidatedTarget target, String method, int connectMs, int readMs) throws IOException {
        final InetAddress pinned = target.addresses[0];
        URL pinnedUrl = buildPinnedUrl(target, pinned);
        HttpURLConnection c = (HttpURLConnection) pinnedUrl.openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(connectMs);
        c.setReadTimeout(readMs);
        c.setRequestProperty("Host", formatHostHeader(target.host, target.url.getPort(), target.https));
        c.setRequestProperty("User-Agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36");
        c.setRequestProperty("Referer", "https://music.163.com");
        c.setRequestProperty("Accept", "*/*");
        c.setInstanceFollowRedirects(false);
        if (c instanceof HttpsURLConnection) {
            HttpsURLConnection httpsConn = (HttpsURLConnection) c;
            httpsConn.setSSLSocketFactory(new PinnedSSLSocketFactory(
                    HttpsURLConnection.getDefaultSSLSocketFactory(),
                    pinned,
                    target.host,
                    connectMs));
            httpsConn.setHostnameVerifier(new HostnameVerifier() {
                @Override
                public boolean verify(String hostname, SSLSession session) {
                    return HttpsURLConnection.getDefaultHostnameVerifier().verify(target.host, session);
                }
            });
        }
        return c;
    }

    private static final class OpenedConnection {
        final HttpURLConnection conn;
        final String logicalUrl;

        OpenedConnection(HttpURLConnection conn, String logicalUrl) {
            this.conn = conn;
            this.logicalUrl = logicalUrl;
        }
    }

    /** 带域名/IP 校验、单次 DNS 绑定与手动重定向跟踪的 HTTP 连接（保留逻辑域名 URL） */
    private static OpenedConnection openAllowedConnWithUrl(
            String urlStr, String method, byte[] body, String contentType,
            int connectMs, int readMs) throws IOException {
        return openAllowedConnWithUrl(
                urlStr, method, body, contentType, connectMs, readMs,
                DEFAULT_HOST_RESOLVER, DEFAULT_CONNECTION_FACTORY, null);
    }

    private static OpenedConnection openAllowedConnWithUrl(
            String urlStr, String method, byte[] body, String contentType,
            int connectMs, int readMs,
            HostResolver resolver, ConnectionFactory connFactory,
            PreviewCancelCheck cancel) throws IOException {
        HostResolver r = resolver != null ? resolver : DEFAULT_HOST_RESOLVER;
        ConnectionFactory cf = connFactory != null ? connFactory : DEFAULT_CONNECTION_FACTORY;
        String curUrl = urlStr;
        String curMethod = method;
        byte[] curBody = body;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (cancel != null && cancel.isCancelled()) {
                throw new PreviewCancelledException();
            }
            ValidatedTarget target = validateUrl(curUrl, r);
            HttpURLConnection c = cf.open(target, curMethod, connectMs, readMs);
            if (cancel != null) {
                cancel.onConnectionOpened(c);
                if (cancel.isCancelled()) {
                    try { c.disconnect(); } catch (Exception ignored) { }
                    throw new PreviewCancelledException();
                }
            }
            if ("POST".equals(curMethod) && curBody != null) {
                c.setDoOutput(true);
                if (contentType != null) c.setRequestProperty("Content-Type", contentType);
                c.setFixedLengthStreamingMode(curBody.length);
                c.getOutputStream().write(curBody);
            }
            int code = c.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307 || code == 308) {
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("重定向缺少 Location");
                }
                if (hop >= MAX_REDIRECTS) {
                    throw new IOException("重定向次数过多");
                }
                URL next = new URL(target.url, loc.trim());
                curUrl = next.toString();
                if ((code == HttpURLConnection.HTTP_MOVED_PERM
                        || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == HttpURLConnection.HTTP_SEE_OTHER)
                        && !"HEAD".equals(curMethod)) {
                    curMethod = "GET";
                    curBody = null;
                }
                continue;
            }
            return new OpenedConnection(c, target.url.toString());
        }
        throw new IOException("重定向次数过多");
    }

    /** 供 BridgeNet 与 PlaybackService 共用：带域名/IP 校验、单次 DNS 绑定与手动重定向跟踪的 HTTP 连接 */
    static HttpURLConnection openAllowedConn(
            String urlStr, String method, byte[] body, String contentType,
            int connectMs, int readMs) throws IOException {
        return openAllowedConnWithUrl(urlStr, method, body, contentType, connectMs, readMs).conn;
    }

    static HttpURLConnection openAllowedGet(String urlStr, int connectMs, int readMs) throws IOException {
        return openAllowedGet(urlStr, connectMs, readMs, DEFAULT_HOST_RESOLVER, DEFAULT_CONNECTION_FACTORY, null);
    }

    static HttpURLConnection openAllowedGet(
            String urlStr, int connectMs, int readMs,
            HostResolver resolver, ConnectionFactory connFactory,
            PreviewCancelCheck cancel) throws IOException {
        return openAllowedConnWithUrl(
                urlStr, "GET", null, null, connectMs, readMs,
                resolver, connFactory, cancel).conn;
    }

    private static void validatePreviewResponse(HttpURLConnection c, long maxBytes) throws IOException {
        int code = c.getResponseCode();
        if (code < 200 || code >= 300) {
            throw new IOException("HTTP " + code + " " + c.getResponseMessage());
        }
        String ct = c.getContentType();
        if (ct != null && !ct.trim().isEmpty()) {
            String lower = ct.toLowerCase(Locale.ROOT);
            if (lower.contains("text/html")
                    || lower.contains("json")
                    || lower.contains("text/plain")
                    || lower.contains("xml")
                    || lower.contains("javascript")) {
                throw new IOException("服务器返回的不是音频（" + ct + "）");
            }
        }
        long total = c.getContentLengthLong();
        if (total > maxBytes) {
            throw new IOException("试听音频体积超过上限，已拒绝加载");
        }
    }

    /**
     * 通过 BridgeNet.openAllowedGet（DNS IP 绑定 + 每跳重定向校验 + 仅 HTTPS）拉取在线试听音频到应用私有缓存临时文件。
     * 绝不将原始远程 URL 字符串交给 MediaPlayer.setDataSource(String)。
     */
    static File fetchPreviewToTempFile(
            String urlStr, File cacheDir, int connectMs, int readMs,
            PreviewCancelCheck cancel) throws IOException {
        return fetchPreviewToTempFile(
                urlStr, cacheDir, connectMs, readMs, MAX_PREVIEW_BYTES,
                DEFAULT_HOST_RESOLVER, DEFAULT_CONNECTION_FACTORY, cancel);
    }

    static File fetchPreviewToTempFile(
            String urlStr, File cacheDir, int connectMs, int readMs,
            long maxBytes, HostResolver resolver, ConnectionFactory connFactory,
            PreviewCancelCheck cancel) throws IOException {
        if (cancel != null && cancel.isCancelled()) {
            throw new PreviewCancelledException();
        }
        if (cacheDir == null) {
            throw new IOException("缺少缓存目录，无法加载在线试听");
        }
        long limit = maxBytes > 0 ? Math.min(maxBytes, MAX_DOWNLOAD_BYTES) : MAX_PREVIEW_BYTES;
        File previewDir = new File(cacheDir, PREVIEW_CACHE_SUBDIR);
        if (!previewDir.exists() && !previewDir.mkdirs() && !previewDir.isDirectory()) {
            throw new IOException("无法创建试听缓存目录");
        }
        HttpURLConnection c = null;
        InputStream is = null;
        FileOutputStream fos = null;
        File tmp = null;
        boolean ok = false;
        try {
            c = openAllowedGet(urlStr, connectMs, readMs, resolver, connFactory, cancel);
            validatePreviewResponse(c, limit);
            long total = c.getContentLengthLong();
            is = c.getInputStream();
            if (is == null) {
                throw new IOException("试听音频响应为空");
            }
            tmp = File.createTempFile("preview_", ".tmp", previewDir);
            fos = new FileOutputStream(tmp);
            byte[] buf = new byte[32768];
            long got = 0;
            int n;
            while ((n = is.read(buf)) > 0) {
                if (cancel != null && cancel.isCancelled()) {
                    throw new PreviewCancelledException();
                }
                got += n;
                if (got > limit) {
                    throw new IOException("试听音频超过体积上限，已中止");
                }
                fos.write(buf, 0, n);
            }
            if (cancel != null && cancel.isCancelled()) {
                throw new PreviewCancelledException();
            }
            fos.flush();
            fos.close();
            fos = null;
            is.close();
            is = null;
            if (got <= 0) {
                throw new IOException("试听音频内容为空");
            }
            if (total > 0 && got < total) {
                throw new IOException("试听音频下载不完整 " + got + "/" + total + " 字节");
            }
            ok = true;
            return tmp;
        } finally {
            if (fos != null) try { fos.close(); } catch (Exception ignored) { }
            if (is != null) try { is.close(); } catch (Exception ignored) { }
            if (c != null) try { c.disconnect(); } catch (Exception ignored) { }
            if (cancel != null) {
                try { cancel.onConnectionOpened(null); } catch (Exception ignored) { }
            }
            if (!ok && tmp != null && tmp.exists()) {
                try { tmp.delete(); } catch (Exception ignored) { }
            }
        }
    }

    /** 将已落盘的私有试听临时文件通过 FileDescriptor 绑定到播放目标，绝不传递远程 URL 字符串 */
    static void bindPreviewFile(File previewFile, PlaybackSink sink) throws IOException {
        if (previewFile == null || !previewFile.isFile()) {
            throw new IOException("试听缓存文件不存在");
        }
        FileInputStream fis = new FileInputStream(previewFile);
        try {
            sink.setPreviewFileDescriptor(fis.getFD());
        } finally {
            try { fis.close(); } catch (IOException ignored) { }
        }
    }

    /** 清理指定试听缓存目录中遗留的临时文件 */
    static void clearPreviewCacheDir(File cacheDir) {
        if (cacheDir == null) return;
        File previewDir = new File(cacheDir, PREVIEW_CACHE_SUBDIR);
        if (!previewDir.isDirectory()) return;
        File[] files = previewDir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f != null && f.isFile() && f.getName().startsWith("preview_")) {
                try { f.delete(); } catch (Exception ignored) { }
            }
        }
    }

    private static String readAll(InputStream is) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        int total = 0;
        while ((n = is.read(buf)) > 0) {
            total += n;
            if (total > MAX_HTTP_TEXT_BYTES) {
                throw new IOException("响应体超过 16MB 上限");
            }
            bos.write(buf, 0, n);
        }
        return new String(bos.toByteArray(), "UTF-8");
    }

    private static String jsonError(int code, String message) {
        try {
            JSONObject o = new JSONObject();
            o.put("code", code);
            if (message != null) o.put("message", message);
            return o.toString();
        } catch (Exception e) {
            return "{\"code\":-1}";
        }
    }

    private static String safeJsQuote(String s) {
        String q = JSONObject.quote(s == null ? "" : s);
        return q.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    // ---------------- 同步 / 异步 HTTP ----------------

    String httpPost(String url, String body) {
        HttpURLConnection c = null;
        try {
            byte[] data = (body == null ? "" : body).getBytes("UTF-8");
            c = openAllowedConn(url, "POST", data, "application/x-www-form-urlencoded", 15000, 30000);
            int code = c.getResponseCode();
            InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
            return is == null ? "" : readAll(is);
        } catch (Exception e) {
            return jsonError(-1, e.getMessage());
        } finally {
            if (c != null) try { c.disconnect(); } catch (Exception ignored) { }
        }
    }

    void httpPostAsync(final String reqId, final String url, final String body) {
        final String safeReqId = reqId == null ? "" : reqId;
        try {
            httpPool.execute(new Runnable() {
                @Override
                public void run() {
                    HttpURLConnection c = null;
                    boolean ok = false;
                    String textOrErr;
                    try {
                        byte[] data = (body == null ? "" : body).getBytes("UTF-8");
                        c = openAllowedConn(url, "POST", data, "application/x-www-form-urlencoded", 15000, 30000);
                        int code = c.getResponseCode();
                        InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
                        String resp = is == null ? "" : readAll(is);
                        if (code >= 200 && code < 400) {
                            ok = true;
                            textOrErr = resp;
                        } else {
                            ok = false;
                            textOrErr = resp.isEmpty() ? ("HTTP " + code) : resp;
                        }
                    } catch (Exception e) {
                        ok = false;
                        textOrErr = e.getMessage() != null ? e.getMessage() : String.valueOf(e);
                    } finally {
                        if (c != null) try { c.disconnect(); } catch (Exception ignored) { }
                    }
                    js.eval("window.__onHttpResp&&window.__onHttpResp("
                            + safeJsQuote(safeReqId) + ","
                            + (ok ? "true" : "false") + ","
                            + safeJsQuote(textOrErr) + ")");
                }
            });
        } catch (Exception e) {
            js.eval("window.__onHttpResp&&window.__onHttpResp("
                    + safeJsQuote(safeReqId) + ",false,"
                    + safeJsQuote(String.valueOf(e.getMessage())) + ")");
        }
    }

    String httpGet(String url) {
        HttpURLConnection c = null;
        try {
            c = openAllowedConn(url, "GET", null, null, 15000, 30000);
            int code = c.getResponseCode();
            InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
            return is == null ? "" : readAll(is);
        } catch (Exception e) {
            return jsonError(-1, e.getMessage());
        } finally {
            if (c != null) try { c.disconnect(); } catch (Exception ignored) { }
        }
    }

    // ---------------- 下载（先写 .downloading 再原子替换） ----------------

    private static void validateAudioResponse(HttpURLConnection c) throws IOException {
        int code = c.getResponseCode();
        if (code < 200 || code >= 300) {
            throw new IOException("HTTP " + code + " " + c.getResponseMessage());
        }
        String ct = String.valueOf(c.getContentType()).toLowerCase(Locale.ROOT);
        if (ct.contains("text/html") || ct.contains("json") || ct.contains("text/plain")) {
            throw new IOException("服务器返回的不是音频（" + ct + "），可能需要会员或已下架");
        }
        long total = c.getContentLengthLong();
        if (total > MAX_DOWNLOAD_BYTES) {
            throw new IOException("音频体积超过 200MB 上限，已拒绝下载");
        }
    }

    private static void replaceFileSafely(File tmp, File target) throws IOException {
        if (tmp.renameTo(target)) return;
        // 兼容部分 FAT/FUSE 文件系统不支持 rename 覆盖已有目标：先备份旧文件，失败时回滚，绝不丢失旧音频
        if (target.exists()) {
            File bak = new File(target.getParentFile(), target.getName() + ".bak." + System.nanoTime());
            if (!target.renameTo(bak)) {
                throw new IOException("无法替换目标文件");
            }
            if (tmp.renameTo(target)) {
                try { bak.delete(); } catch (Exception ignored) { }
                return;
            }
            // 恢复旧文件
            try { bak.renameTo(target); } catch (Exception ignored) { }
            throw new IOException("写入目标文件失败（已保留原文件）");
        }
        throw new IOException("重命名临时文件失败");
    }

    String download(String url, String fileName, String lrcText) {
        File tmp = null;
        HttpURLConnection c = null;
        InputStream is = null;
        FileOutputStream fos = null;
        try {
            File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC);
            if (!dir.exists()) dir.mkdirs();
            String safe = sanitizeFileName(fileName, true);
            File out = resolveSafeChildFile(dir, safe);
            tmp = resolveSafeChildFile(dir, safe + ".downloading");
            c = openAllowedConn(url, "GET", null, null, 15000, 30000);
            validateAudioResponse(c);
            long total = c.getContentLengthLong();
            is = c.getInputStream();
            fos = new FileOutputStream(tmp);
            long got = 0;
            byte[] buf = new byte[65536];
            int n;
            while ((n = is.read(buf)) > 0) {
                got += n;
                if (got > MAX_DOWNLOAD_BYTES) {
                    throw new IOException("下载内容超过 200MB 上限");
                }
                fos.write(buf, 0, n);
            }
            fos.flush();
            fos.close();
            fos = null;
            is.close();
            is = null;
            if (total > 0 && got < total) {
                throw new IOException("下载不完整 " + got + "/" + total + " 字节");
            }
            if (got < 20000) {
                throw new IOException("只拿到 " + got + " 字节（像是试听片段或出错页）");
            }
            replaceFileSafely(tmp, out);
            tmp = null;
            writeSidecarLrc(dir, safe, lrcText);
            MediaScannerConnection.scanFile(act, new String[]{out.getAbsolutePath()}, null, null);
            JSONObject ok = new JSONObject();
            ok.put("ok", true);
            ok.put("path", out.getAbsolutePath());
            return ok.toString();
        } catch (Exception e) {
            if (fos != null) try { fos.close(); } catch (Exception ignored) { }
            if (is != null) try { is.close(); } catch (Exception ignored) { }
            if (tmp != null && tmp.exists()) {
                try { tmp.delete(); } catch (Exception ignored) { }
            }
            try {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                if (e.getMessage() != null) err.put("error", e.getMessage());
                return err.toString();
            } catch (Exception e2) {
                return "{\"ok\":false}";
            }
        } finally {
            if (fos != null) try { fos.close(); } catch (Exception ignored) { }
            if (is != null) try { is.close(); } catch (Exception ignored) { }
            if (c != null) try { c.disconnect(); } catch (Exception ignored) { }
        }
    }

    void downloadAsync(final String url, final String fileName, final String lrcText) {
        try {
            downloadPool.execute(new Runnable() {
                @Override
                public void run() {
                    String safe = sanitizeFileName(fileName, false);
                    File dir = AudioStore.pickWritableDir(act);
                    File out = null;
                    File tmp = null;
                    long got = 0;
                    long total = 0;
                    try {
                        out = resolveSafeChildFile(dir, safe);
                        tmp = resolveSafeChildFile(dir, safe + ".downloading");
                        for (int attempt = 0; attempt < 2; attempt++) {
                            got = 0;
                            total = 0;
                            HttpURLConnection c = null;
                            InputStream is = null;
                            FileOutputStream fos = null;
                            try {
                                c = openAllowedConn(url, "GET", null, null, 15000, 30000);
                                validateAudioResponse(c);
                                total = c.getContentLengthLong();
                                is = c.getInputStream();
                                try {
                                    fos = new FileOutputStream(tmp);
                                } catch (Exception we) {
                                    dir = AudioStore.privateDir(act);
                                    out = resolveSafeChildFile(dir, safe);
                                    tmp = resolveSafeChildFile(dir, safe + ".downloading");
                                    fos = new FileOutputStream(tmp);
                                }
                                byte[] buf = new byte[65536];
                                int n;
                                long last = 0;
                                while ((n = is.read(buf)) > 0) {
                                    got += n;
                                    if (got > MAX_DOWNLOAD_BYTES) {
                                        throw new IOException("下载体积超过 200MB 上限，已中止");
                                    }
                                    fos.write(buf, 0, n);
                                    long now = System.currentTimeMillis();
                                    if (now - last > 220) {
                                        last = now;
                                        int pct = total > 0 ? (int) (got * 100 / total) : -1;
                                        js.eval("window.onDownload&&window.onDownload("
                                                + pct + "," + safeJsQuote(safe) + "," + got + "," + total + ")");
                                    }
                                }
                                fos.flush();
                                fos.close();
                                fos = null;
                                is.close();
                                is = null;
                                c.disconnect();
                                c = null;
                                if (total > 0 && got < total) {
                                    throw new IOException("下载不完整 " + got + "/" + total + " 字节");
                                }
                                if (got < 20000) {
                                    throw new IOException("只拿到 " + got + " 字节（像是试听片段或出错页）");
                                }
                                break;
                            } catch (Exception e1) {
                                if (fos != null) try { fos.close(); } catch (Exception ignored) { }
                                if (is != null) try { is.close(); } catch (Exception ignored) { }
                                if (c != null) try { c.disconnect(); } catch (Exception ignored) { }
                                try { if (tmp != null && tmp.exists()) tmp.delete(); } catch (Exception ignored) { }
                                if (attempt >= 1) throw e1;
                                try { Thread.sleep(800); } catch (InterruptedException ignored) { }
                            }
                        }
                        replaceFileSafely(tmp, out);
                        tmp = null;
                        writeSidecarLrc(dir, safe, lrcText);
                        MediaScannerConnection.scanFile(act, new String[]{out.getAbsolutePath()}, null, null);
                        js.eval("window.onDownloadDone&&window.onDownloadDone(true," + safeJsQuote(out.getAbsolutePath()) + ")");
                    } catch (final Exception e) {
                        // 仅清理临时 .downloading 文件，绝不删除用户原有的音频文件
                        if (tmp != null) {
                            try { if (tmp.exists()) tmp.delete(); } catch (Exception ignored) { }
                        }
                        js.eval("window.onDownloadDone&&window.onDownloadDone(false,"
                                + safeJsQuote(String.valueOf(e.getMessage())) + ")");
                    }
                }
            });
        } catch (Exception e) {
            js.eval("window.onDownloadDone&&window.onDownloadDone(false,"
                    + safeJsQuote(String.valueOf(e.getMessage())) + ")");
        }
    }

    private static boolean isAllowedAudioExt(String ext) {
        if (ext == null || ext.isEmpty()) return false;
        String lower = ext.toLowerCase(Locale.ROOT);
        for (String allowed : ALLOWED_AUDIO_EXTS) {
            if (allowed.equals(lower)) return true;
        }
        return false;
    }

    private static String stripTrailingDotsAndSpace(String s) {
        int end = s.length();
        while (end > 0 && (s.charAt(end - 1) == '.' || Character.isWhitespace(s.charAt(end - 1)))) {
            end--;
        }
        return s.substring(0, end);
    }

    private static String stripEdgeDotsAndSpace(String s) {
        int start = 0;
        int end = s.length();
        while (start < end && (s.charAt(start) == '.' || Character.isWhitespace(s.charAt(start)))) {
            start++;
        }
        while (end > start && (s.charAt(end - 1) == '.' || Character.isWhitespace(s.charAt(end - 1)))) {
            end--;
        }
        return s.substring(start, end);
    }

    static String sanitizeFileName(String fileName, boolean clampLength) {
        String safe = fileName == null ? "" : fileName;
        safe = safe.replaceAll("[\\u0000-\\u001F\\u007F]", "");
        safe = safe.replaceAll("[\\\\/:*?\"<>|]", "_");
        safe = stripTrailingDotsAndSpace(safe.trim());

        String stem = safe;
        String ext = ".mp3";
        int dot = safe.lastIndexOf('.');
        if (dot >= 0) {
            String candidateExt = safe.substring(dot);
            if (isAllowedAudioExt(candidateExt)) {
                stem = safe.substring(0, dot);
                ext = candidateExt;
            }
        }

        stem = stripEdgeDotsAndSpace(stem);
        if (stem.isEmpty()) {
            stem = "download";
        }

        if (clampLength && stem.length() + ext.length() > 100) {
            int maxStemLen = Math.max(1, 100 - ext.length());
            if (stem.length() > maxStemLen) {
                stem = stripEdgeDotsAndSpace(stem.substring(0, maxStemLen));
                if (stem.isEmpty()) {
                    stem = "download";
                }
            }
        }
        return stem + ext;
    }

    static File resolveSafeChildFile(File dir, String childName) throws IOException {
        if (dir == null || childName == null || childName.isEmpty() || childName.indexOf('\0') >= 0) {
            throw new IOException("非法下载路径");
        }
        String canonDir = PlaybackPathGuard.resolveCanonicalPath(dir);
        File candidate = new File(dir, childName);
        String canonCandidate = PlaybackPathGuard.resolveCanonicalPath(candidate);
        if (canonCandidate.equals(canonDir)
                || !PlaybackPathGuard.isInsideCanonicalRoots(candidate, Collections.singletonList(canonDir))) {
            throw new IOException("下载路径越界，已拒绝写入");
        }
        return candidate;
    }

    static void writeSidecarLrc(File dir, String safeAudioName, String lrcText) throws IOException {
        if (lrcText == null || lrcText.length() == 0) return;
        if (safeAudioName == null || safeAudioName.isEmpty()) {
            throw new IOException("非法歌词文件名");
        }
        String baseName = safeAudioName.replaceAll("\\.[^.]+$", "");
        if (baseName.isEmpty() || ".".equals(baseName) || "..".equals(baseName)) {
            throw new IOException("非法歌词文件名");
        }
        File lrc = resolveSafeChildFile(dir, baseName + ".lrc");
        File tmp = resolveSafeChildFile(dir, baseName + ".lrc.tmp");
        FileOutputStream lf = new FileOutputStream(tmp);
        try {
            lf.write(lrcText.getBytes("UTF-8"));
            lf.flush();
        } finally {
            try { lf.close(); } catch (Exception ignored) { }
        }
        try {
            replaceFileSafely(tmp, lrc);
        } catch (IOException e) {
            try { tmp.delete(); } catch (Exception ignored) { }
            throw e;
        }
    }

    static String jsStr(String s) {
        return safeJsQuote(s);
    }
}
