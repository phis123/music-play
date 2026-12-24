package com.phis.musicplay;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * JVM 单元测试：验证 BridgeNet URL/IP 白名单校验与 PlaybackPathGuard 路径/符号链接边界防护。
 */
public class PlaybackSecurityTest {

    private static int passed = 0;

    private static void assertTrue(boolean cond, String msg) {
        if (!cond) {
            throw new AssertionError("Assertion failed: " + msg);
        }
        passed++;
    }

    private static void assertFalse(boolean cond, String msg) {
        assertTrue(!cond, msg);
    }

    private static void assertEquals(Object expected, Object actual, String msg) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError("Assertion failed: " + msg + " (expected=" + expected + ", actual=" + actual + ")");
        }
        passed++;
    }

    private static void assertNull(Object actual, String msg) {
        if (actual != null) {
            throw new AssertionError("Assertion failed: " + msg + " (expected null, actual=" + actual + ")");
        }
        passed++;
    }

    private static void assertValidateRejected(String url, BridgeNet.HostResolver resolver, String why) {
        try {
            BridgeNet.validateUrl(url, resolver);
            throw new AssertionError("Expected validateUrl to reject (" + why + "): " + url);
        } catch (IOException expected) {
            passed++;
        }
    }

    private static void testValidateUrlRejectsDisallowedInputs() throws Exception {
        // 1) Loopback, private IPs, non-allowlisted hosts, non-HTTP(S) schemes
        String[] badUrls = new String[]{
                null,
                "",
                "   ",
                "http://127.0.0.1/test.mp3",
                "http://127.0.0.1:8080/test.mp3",
                "http://localhost/test.mp3",
                "http://[::1]/test.mp3",
                "http://10.0.0.1/test.mp3",
                "http://172.16.0.1/test.mp3",
                "http://192.168.1.1/test.mp3",
                "http://169.254.169.254/latest/meta-data/",
                "http://100.64.0.1/test.mp3",
                "http://m801.music.126.net/test.mp3",
                "https://evil.com/test.mp3",
                "https://not163.com/test.mp3",
                "https://163.com.evil.com/test.mp3",
                "http://music.163.com@127.0.0.1/test.mp3",
                "file:///data/local/tmp/outside.mp3",
                "file:///etc/passwd",
                "content://media/external/audio/media/1",
                "ftp://music.163.com/test.mp3",
                "javascript:alert(1)",
        };
        for (String u : badUrls) {
            assertValidateRejected(u, null, "bad url");
            assertFalse(BridgeNet.isAllowedHttpUrlSyntax(u), "syntax precheck should reject: " + u);
        }

        // 2) Allowlisted host resolving to blocked IPs (DNS rebinding / internal resolution)
        final byte[][] blockedIps = new byte[][]{
                new byte[]{127, 0, 0, 1},
                new byte[]{10, 0, 0, 5},
                new byte[]{(byte) 172, 16, 0, 1},
                new byte[]{(byte) 192, (byte) 168, 1, 10},
                new byte[]{(byte) 169, (byte) 254, (byte) 169, (byte) 254},
                new byte[]{100, 64, 0, 2},
                new byte[]{0, 0, 0, 1},
                new byte[]{(byte) 240, 0, 0, 1},
                // IPv6 ::1
                new byte[]{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1},
                // IPv6 fc00::1 (ULA)
                new byte[]{(byte) 0xfc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1},
                // IPv4-mapped ::ffff:127.0.0.1
                new byte[]{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, (byte) 0xff, (byte) 0xff, 127, 0, 0, 1},
        };
        for (final byte[] rawIp : blockedIps) {
            final InetAddress addr = InetAddress.getByAddress(rawIp);
            assertTrue(BridgeNet.isBlockedAddress(addr), "isBlockedAddress should block " + addr.getHostAddress());
            BridgeNet.HostResolver r = new BridgeNet.HostResolver() {
                @Override
                public InetAddress[] resolve(String host) {
                    return new InetAddress[]{addr};
                }
            };
            assertValidateRejected("https://m7.music.126.net/song.mp3", r, "blocked ip " + addr.getHostAddress());
        }

        // 3) Mixed public + private IP must also be rejected
        final InetAddress pubIp = InetAddress.getByAddress(new byte[]{59, 111, (byte) 160, (byte) 195});
        final InetAddress privIp = InetAddress.getByAddress(new byte[]{10, 0, 0, 1});
        assertFalse(BridgeNet.isBlockedAddress(pubIp), "public IP should be allowed");
        assertValidateRejected("https://m7.music.126.net/song.mp3", new BridgeNet.HostResolver() {
            @Override
            public InetAddress[] resolve(String host) {
                return new InetAddress[]{pubIp, privIp};
            }
        }, "mixed public+private IP");

        // 4) Allowlisted hosts resolving to public IP must pass
        BridgeNet.HostResolver publicResolver = new BridgeNet.HostResolver() {
            @Override
            public InetAddress[] resolve(String host) {
                return new InetAddress[]{pubIp};
            }
        };
        String[] goodUrls = new String[]{
                "https://m7.music.126.net/20261221/test.mp3",
                "https://m801.music.126.net/test.mp3",
                "https://music.163.com/song/media/outer/url?id=12345.mp3",
                "https://cdn.127.net/audio.mp3",
                "https://a.163yun.com/audio.mp3",
                "https://a.netease.com/audio.mp3",
        };
        for (String u : goodUrls) {
            assertTrue(BridgeNet.isAllowedHttpUrlSyntax(u), "syntax precheck should allow: " + u);
            BridgeNet.ValidatedTarget parsed = BridgeNet.validateUrl(u, publicResolver);
            assertEquals(u, parsed.url.toString(), "validateUrl should accept allowed public URL");
        }
    }

    private static void assertNoPreviewTempFiles(File cacheDir, String msg) {
        File previewDir = new File(cacheDir, BridgeNet.PREVIEW_CACHE_SUBDIR);
        if (!previewDir.exists()) {
            passed++;
            return;
        }
        File[] files = previewDir.listFiles();
        int count = files == null ? 0 : files.length;
        assertEquals(0, count, msg + " (leftover temp files=" + count + ")");
    }

    private static BridgeNet.ConnectionFactory localServerConnectionFactory(final int port) {
        return new BridgeNet.ConnectionFactory() {
            @Override
            public HttpURLConnection open(
                    BridgeNet.ValidatedTarget target, String method, int connectMs, int readMs) throws IOException {
                String file = target.url.getFile();
                URL localUrl = new URL("http", "127.0.0.1", port, file == null ? "" : file);
                HttpURLConnection c = (HttpURLConnection) localUrl.openConnection();
                c.setRequestMethod(method);
                c.setConnectTimeout(connectMs);
                c.setReadTimeout(readMs);
                c.setInstanceFollowRedirects(false);
                return c;
            }
        };
    }

    private static void testFetchPreviewBlocksLoopbackBeforeConnect() throws Exception {
        final AtomicInteger hits = new AtomicInteger(0);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        Path cacheRoot = Files.createTempDirectory("mp-preview-loopback-test-");
        try {
            server.createContext("/secret.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    hits.incrementAndGet();
                    exchange.sendResponseHeaders(200, -1);
                    exchange.close();
                }
            });
            server.start();
            int port = server.getAddress().getPort();
            String url = "http://127.0.0.1:" + port + "/secret.mp3";
            try {
                BridgeNet.fetchPreviewToTempFile(url, cacheRoot.toFile(), 2000, 2000, null);
                throw new AssertionError("Expected fetchPreviewToTempFile to reject loopback URL");
            } catch (IOException expected) {
                passed++;
            }
            assertEquals(0, hits.get(), "Loopback server must never receive any request");
            assertNoPreviewTempFiles(cacheRoot.toFile(), "loopback rejection should leave no temp files");
        } finally {
            server.stop(0);
            deleteRecursive(cacheRoot.toFile());
        }
    }

    private static void testFetchPreviewRejectsRedirectsAndHeadGetMismatch() throws Exception {
        final AtomicInteger secretHits = new AtomicInteger(0);
        final AtomicInteger headHits = new AtomicInteger(0);
        final AtomicInteger getHits = new AtomicInteger(0);
        final InetAddress pubIp = InetAddress.getByAddress(new byte[]{59, 111, (byte) 160, (byte) 195});
        final InetAddress loopbackIp = InetAddress.getByAddress(new byte[]{127, 0, 0, 1});

        BridgeNet.HostResolver resolver = new BridgeNet.HostResolver() {
            @Override
            public InetAddress[] resolve(String host) {
                if ("rebind.music.126.net".equalsIgnoreCase(host)) {
                    return new InetAddress[]{loopbackIp};
                }
                return new InetAddress[]{pubIp};
            }
        };

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        Path cacheRoot = Files.createTempDirectory("mp-preview-redirect-test-");
        try {
            final int port = server.getAddress().getPort();
            server.createContext("/redirect-evil.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Location", "https://evil.com/pwn.mp3");
                    exchange.sendResponseHeaders(302, -1);
                    exchange.close();
                }
            });
            server.createContext("/redirect-loopback.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Location", "http://127.0.0.1:" + port + "/secret.mp3");
                    exchange.sendResponseHeaders(302, -1);
                    exchange.close();
                }
            });
            server.createContext("/redirect-rebind.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Location", "https://rebind.music.126.net/secret.mp3");
                    exchange.sendResponseHeaders(302, -1);
                    exchange.close();
                }
            });
            server.createContext("/head200-get302.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    if ("HEAD".equalsIgnoreCase(exchange.getRequestMethod())) {
                        headHits.incrementAndGet();
                        exchange.getResponseHeaders().add("Content-Type", "audio/mpeg");
                        exchange.sendResponseHeaders(200, -1);
                    } else {
                        getHits.incrementAndGet();
                        exchange.getResponseHeaders().add("Location", "http://127.0.0.1:" + port + "/secret.mp3");
                        exchange.sendResponseHeaders(302, -1);
                    }
                    exchange.close();
                }
            });
            server.createContext("/secret.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    secretHits.incrementAndGet();
                    byte[] body = "TOP-SECRET".getBytes("UTF-8");
                    exchange.getResponseHeaders().add("Content-Type", "audio/mpeg");
                    exchange.sendResponseHeaders(200, body.length);
                    OutputStream os = exchange.getResponseBody();
                    os.write(body);
                    os.close();
                }
            });
            server.start();

            BridgeNet.ConnectionFactory cf = localServerConnectionFactory(port);
            String[] blockedCases = new String[]{
                    "https://m7.music.126.net/redirect-evil.mp3",
                    "https://m7.music.126.net/redirect-loopback.mp3",
                    "https://m7.music.126.net/redirect-rebind.mp3",
                    "https://m7.music.126.net/head200-get302.mp3",
            };
            for (String url : blockedCases) {
                try {
                    BridgeNet.fetchPreviewToTempFile(url, cacheRoot.toFile(), 2000, 2000, 65536, resolver, cf, null);
                    throw new AssertionError("Expected preview fetch to reject: " + url);
                } catch (IOException expected) {
                    passed++;
                }
            }
            assertEquals(0, headHits.get(), "Preview fetcher must use GET directly and never rely on HEAD pre-validation");
            assertEquals(1, getHits.get(), "HEAD-200/GET-302 endpoint must be hit with GET and rejected on redirect");
            assertEquals(0, secretHits.get(), "Redirect target on loopback/disallowed host must never be contacted");
            assertNoPreviewTempFiles(cacheRoot.toFile(), "rejected redirects must not leave temp files");
        } finally {
            server.stop(0);
            deleteRecursive(cacheRoot.toFile());
        }
    }

    private static void testFetchPreviewEnforcesByteCapContentTypeAndCancel() throws Exception {
        final InetAddress pubIp = InetAddress.getByAddress(new byte[]{59, 111, (byte) 160, (byte) 195});
        BridgeNet.HostResolver resolver = new BridgeNet.HostResolver() {
            @Override
            public InetAddress[] resolve(String host) {
                return new InetAddress[]{pubIp};
            }
        };

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        Path cacheRoot = Files.createTempDirectory("mp-preview-limits-test-");
        try {
            final int port = server.getAddress().getPort();
            final byte[] twoKb = new byte[2048];
            Arrays.fill(twoKb, (byte) 0x55);

            server.createContext("/too-big-header.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Content-Type", "audio/mpeg");
                    exchange.sendResponseHeaders(200, twoKb.length);
                    OutputStream os = exchange.getResponseBody();
                    os.write(twoKb);
                    os.close();
                }
            });
            server.createContext("/too-big-chunked.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Content-Type", "audio/mpeg");
                    exchange.sendResponseHeaders(200, 0);
                    OutputStream os = exchange.getResponseBody();
                    os.write(twoKb);
                    os.close();
                }
            });
            server.createContext("/html-error.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    byte[] body = "<html><body>forbidden</body></html>".getBytes("UTF-8");
                    exchange.getResponseHeaders().add("Content-Type", "text/html; charset=utf-8");
                    exchange.sendResponseHeaders(200, body.length);
                    OutputStream os = exchange.getResponseBody();
                    os.write(body);
                    os.close();
                }
            });
            server.createContext("/cancel-me.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Content-Type", "audio/mpeg");
                    exchange.sendResponseHeaders(200, twoKb.length);
                    OutputStream os = exchange.getResponseBody();
                    os.write(twoKb);
                    os.close();
                }
            });
            server.start();

            BridgeNet.ConnectionFactory cf = localServerConnectionFactory(port);

            // 1) Content-Length exceeding cap rejected
            try {
                BridgeNet.fetchPreviewToTempFile(
                        "https://m7.music.126.net/too-big-header.mp3",
                        cacheRoot.toFile(), 2000, 2000, 1024, resolver, cf, null);
                throw new AssertionError("Expected Content-Length > cap to be rejected");
            } catch (IOException expected) {
                passed++;
            }
            assertNoPreviewTempFiles(cacheRoot.toFile(), "header cap rejection should leave no temp files");

            // 2) Chunked stream exceeding cap rejected & partial temp file deleted
            try {
                BridgeNet.fetchPreviewToTempFile(
                        "https://m7.music.126.net/too-big-chunked.mp3",
                        cacheRoot.toFile(), 2000, 2000, 1024, resolver, cf, null);
                throw new AssertionError("Expected chunked stream > cap to be rejected");
            } catch (IOException expected) {
                passed++;
            }
            assertNoPreviewTempFiles(cacheRoot.toFile(), "stream cap rejection should delete partial temp file");

            // 3) Non-audio content type rejected
            try {
                BridgeNet.fetchPreviewToTempFile(
                        "https://m7.music.126.net/html-error.mp3",
                        cacheRoot.toFile(), 2000, 2000, 65536, resolver, cf, null);
                throw new AssertionError("Expected text/html preview response to be rejected");
            } catch (IOException expected) {
                passed++;
            }
            assertNoPreviewTempFiles(cacheRoot.toFile(), "non-audio rejection should leave no temp files");

            // 4) Cancelled preview download aborts cleanly and leaves no partial temp files
            final AtomicBoolean cancelled = new AtomicBoolean(false);
            BridgeNet.PreviewCancelCheck cancelCheck = new BridgeNet.PreviewCancelCheck() {
                @Override
                public boolean isCancelled() {
                    return cancelled.get();
                }

                @Override
                public void onConnectionOpened(HttpURLConnection conn) {
                    if (conn != null) {
                        cancelled.set(true);
                    }
                }
            };
            try {
                BridgeNet.fetchPreviewToTempFile(
                        "https://m7.music.126.net/cancel-me.mp3",
                        cacheRoot.toFile(), 2000, 2000, 65536, resolver, cf, cancelCheck);
                throw new AssertionError("Expected cancelled preview fetch to throw PreviewCancelledException");
            } catch (BridgeNet.PreviewCancelledException expected) {
                passed++;
            }
            assertNoPreviewTempFiles(cacheRoot.toFile(), "cancelled preview must not leave partial temp files");
        } finally {
            server.stop(0);
            deleteRecursive(cacheRoot.toFile());
        }
    }

    private static void testFetchPreviewValidRedirectAndFileDescriptorOnlyBinding() throws Exception {
        final InetAddress pubIp = InetAddress.getByAddress(new byte[]{59, 111, (byte) 160, (byte) 195});
        BridgeNet.HostResolver resolver = new BridgeNet.HostResolver() {
            @Override
            public InetAddress[] resolve(String host) {
                return new InetAddress[]{pubIp};
            }
        };

        final byte[] expectedAudio = "ID3-TEST-PREVIEW-AUDIO-PAYLOAD".getBytes("UTF-8");
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        Path cacheRoot = Files.createTempDirectory("mp-preview-ok-test-");
        try {
            final int port = server.getAddress().getPort();
            server.createContext("/ok-redirect.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Location", "https://m8.music.126.net/final.mp3");
                    exchange.sendResponseHeaders(302, -1);
                    exchange.close();
                }
            });
            server.createContext("/final.mp3", new HttpHandler() {
                @Override
                public void handle(HttpExchange exchange) throws IOException {
                    exchange.getResponseHeaders().add("Content-Type", "audio/mpeg");
                    exchange.sendResponseHeaders(200, expectedAudio.length);
                    OutputStream os = exchange.getResponseBody();
                    os.write(expectedAudio);
                    os.close();
                }
            });
            server.start();

            BridgeNet.ConnectionFactory cf = localServerConnectionFactory(port);
            File previewFile = BridgeNet.fetchPreviewToTempFile(
                    "https://m7.music.126.net/ok-redirect.mp3",
                    cacheRoot.toFile(), 2000, 2000, 65536, resolver, cf, null);
            assertTrue(previewFile != null && previewFile.isFile(), "valid allowlisted redirect should produce temp file");

            final AtomicInteger localStringCalls = new AtomicInteger(0);
            final AtomicInteger fdCalls = new AtomicInteger(0);
            final ByteArrayOutputStream readBack = new ByteArrayOutputStream();
            BridgeNet.PlaybackSink sink = new BridgeNet.PlaybackSink() {
                @Override
                public void setLocalFile(String canonicalPath) {
                    localStringCalls.incrementAndGet();
                }

                @Override
                public void setPreviewFileDescriptor(FileDescriptor fd) throws IOException {
                    fdCalls.incrementAndGet();
                    assertTrue(fd != null && fd.valid(), "FileDescriptor passed to sink must be valid");
                    FileInputStream fis = new FileInputStream(fd);
                    byte[] buf = new byte[256];
                    int n;
                    while ((n = fis.read(buf)) > 0) {
                        readBack.write(buf, 0, n);
                    }
                }
            };

            BridgeNet.bindPreviewFile(previewFile, sink);
            assertEquals(0, localStringCalls.get(), "Remote preview must never pass a raw URL string to setDataSource(String)");
            assertEquals(1, fdCalls.get(), "Remote preview must bind via FileDescriptor");
            assertEquals(new String(expectedAudio, "UTF-8"), new String(readBack.toByteArray(), "UTF-8"),
                    "FileDescriptor content must match fetched audio payload");

            BridgeNet.clearPreviewCacheDir(cacheRoot.toFile());
            assertNoPreviewTempFiles(cacheRoot.toFile(), "clearPreviewCacheDir must remove cached preview temp files");
        } finally {
            server.stop(0);
            deleteRecursive(cacheRoot.toFile());
        }
    }

    private static void testPlaybackPathGuard() throws Exception {
        // URI scheme detection
        assertTrue(PlaybackPathGuard.hasUriScheme("http://m7.music.126.net/a.mp3"), "http scheme");
        assertTrue(PlaybackPathGuard.hasUriScheme("https://m7.music.126.net/a.mp3"), "https scheme");
        assertTrue(PlaybackPathGuard.hasUriScheme("file:///data/local/tmp/outside.mp3"), "file scheme");
        assertTrue(PlaybackPathGuard.hasUriScheme("content://media/external/audio/media/1"), "content scheme");
        assertTrue(PlaybackPathGuard.hasUriScheme("javascript:alert(1)"), "javascript scheme");
        assertFalse(PlaybackPathGuard.hasUriScheme("/sdcard/Music/song.mp3"), "unix path is not URI");
        assertFalse(PlaybackPathGuard.hasUriScheme("/sdcard/Music/01:02.mp3"), "unix path with colon is not URI");
        assertFalse(PlaybackPathGuard.hasUriScheme("C:\\Users\\runner\\Music\\song.mp3"), "windows backslash path is not URI");
        assertFalse(PlaybackPathGuard.hasUriScheme("D:/Music/song.mp3"), "windows slash path is not URI");
        assertTrue(PlaybackPathGuard.hasUriScheme("file:///C:/Users/runner/Music/song.mp3"), "file URI with windows drive is URI");
        assertFalse(PlaybackPathGuard.hasUriScheme(null), "null is not URI");
        assertFalse(PlaybackPathGuard.hasUriScheme(""), "empty is not URI");

        Path base = Files.createTempDirectory("mp-path-guard-test-");
        try {
            File rootDir = new File(base.toFile(), "Music/music-play");
            File subDir = new File(rootDir, "album");
            File outsideDir = new File(base.toFile(), "outside");
            assertTrue(subDir.mkdirs(), "create subDir");
            assertTrue(outsideDir.mkdirs(), "create outsideDir");

            File insideFile = new File(rootDir, "song.mp3");
            File nestedFile = new File(subDir, "nested.mp3");
            File outsideFile = new File(outsideDir, "outside.mp3");
            writeDummy(insideFile);
            writeDummy(nestedFile);
            writeDummy(outsideFile);

            List<String> roots = Collections.singletonList(PlaybackPathGuard.resolveCanonicalPath(rootDir));

            // Valid regular files inside allowed root
            assertEquals(PlaybackPathGuard.resolveCanonicalPath(insideFile),
                    PlaybackPathGuard.resolveAllowedPlaybackFile(insideFile.getAbsolutePath(), roots),
                    "inside regular file allowed");
            assertEquals(PlaybackPathGuard.resolveCanonicalPath(nestedFile),
                    PlaybackPathGuard.resolveAllowedPlaybackFile(nestedFile.getAbsolutePath(), roots),
                    "nested regular file allowed");

            // Traversal & outside paths rejected
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile("/data/local/tmp/outside.mp3", roots),
                    "arbitrary outside path rejected");
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile(outsideFile.getAbsolutePath(), roots),
                    "outside file rejected");
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile(
                    rootDir.getAbsolutePath() + File.separator + ".." + File.separator + ".." + File.separator + "outside" + File.separator + "outside.mp3",
                    roots), "parent traversal rejected");

            // Directories, missing files, NUL bytes, URI strings rejected
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile(rootDir.getAbsolutePath(), roots),
                    "root directory itself rejected");
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile(subDir.getAbsolutePath(), roots),
                    "subdirectory rejected");
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile(new File(rootDir, "missing.mp3").getAbsolutePath(), roots),
                    "missing file rejected");
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile(insideFile.getAbsolutePath() + "\0", roots),
                    "NUL byte rejected");
            assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile("file://" + insideFile.getAbsolutePath(), roots),
                    "file:// URI rejected");

            // Symlinks: escaping symlink rejected, in-root symlink allowed
            Path escapingLink = new File(rootDir, "escape.mp3").toPath();
            Path inRootLink = new File(rootDir, "in-root-link.mp3").toPath();
            boolean symlinksSupported = true;
            try {
                Files.createSymbolicLink(escapingLink, outsideFile.toPath());
                Files.createSymbolicLink(inRootLink, insideFile.toPath());
            } catch (UnsupportedOperationException | IOException | SecurityException e) {
                symlinksSupported = false;
            }
            if (symlinksSupported) {
                assertNull(PlaybackPathGuard.resolveAllowedPlaybackFile(escapingLink.toString(), roots),
                        "symlink escaping allowed root must be rejected");
                assertEquals(PlaybackPathGuard.resolveCanonicalPath(insideFile),
                        PlaybackPathGuard.resolveAllowedPlaybackFile(inRootLink.toString(), roots),
                        "symlink staying inside allowed root allowed");

                // Simulate Windows JDK (JDK-8003887) where File.getCanonicalPath() does not resolve symlinks
                File windowsLikeEscapingLink = new File(escapingLink.toString()) {
                    @Override
                    public String getCanonicalPath() {
                        return getAbsolutePath();
                    }

                    @Override
                    public File getCanonicalFile() {
                        return this;
                    }
                };
                assertFalse(PlaybackPathGuard.isInsideCanonicalRoots(windowsLikeEscapingLink, roots),
                        "escaping symlink must be rejected even when File.getCanonicalPath() does not resolve symlinks");
            }
        } finally {
            deleteRecursive(base.toFile());
        }
    }

    private static void writeDummy(File f) throws IOException {
        FileOutputStream fos = new FileOutputStream(f);
        try {
            fos.write(new byte[]{1, 2, 3, 4});
        } finally {
            fos.close();
        }
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (!Files.isSymbolicLink(f.toPath()) && f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteRecursive(c);
            }
        }
        f.delete();
    }

    private static boolean hasAllowedAudioExt(String name) {
        if (name == null) return false;
        String lower = name.toLowerCase(java.util.Locale.ROOT);
        String[] exts = {".mp3", ".flac", ".m4a", ".wav", ".ogg", ".aac", ".opus", ".wma", ".ape"};
        for (String ext : exts) {
            if (lower.endsWith(ext)) return true;
        }
        return false;
    }

    private static boolean hasControlChar(String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c <= 0x1F || c == 0x7F) return true;
        }
        return false;
    }

    private static String repeatChar(char c, int count) {
        StringBuilder sb = new StringBuilder(count);
        for (int i = 0; i < count; i++) sb.append(c);
        return sb.toString();
    }

    private static void testBridgeNetDownloadFilenameAndContainment() throws Exception {
        Path base = Files.createTempDirectory("mp-bridgenet-sanitize-test-");
        try {
            File musicDir = new File(base.toFile(), "Music/music-play");
            File outsideDir = new File(base.toFile(), "outside");
            assertTrue(musicDir.mkdirs(), "create musicDir");
            assertTrue(outsideDir.mkdirs(), "create outsideDir");
            String canonMusicDir = PlaybackPathGuard.resolveCanonicalPath(musicDir);
            List<String> roots = Collections.singletonList(canonMusicDir);

            // 1) Unsafe/malicious/edge filenames must normalize into safe direct audio children inside musicDir
            String[] unsafeInputs = new String[]{
                    null,
                    "",
                    "   ",
                    ".",
                    "..",
                    "...",
                    " . . ",
                    ".nomedia",
                    ".mp3",
                    "..mp3",
                    "...mp3",
                    "track\0name.mp3",
                    "track\r\n\tname.mp3",
                    "test.meta.json",
                    "../escape.mp3",
                    "..\\escape.mp3",
                    "a/b\\c:d*e?f\"g<h>i|j.mp3",
                    repeatChar('a', 140) + ".mp3",
                    repeatChar('b', 140) + ".flac",
                    "a." + repeatChar('c', 120),
                    "a" + repeatChar('.', 95) + "b.flac",
            };

            for (boolean clamp : new boolean[]{true, false}) {
                for (String raw : unsafeInputs) {
                    String safe = BridgeNet.sanitizeFileName(raw, clamp);
                    assertTrue(safe != null && !safe.isEmpty(), "safe name non-empty for: " + raw);
                    assertFalse(safe.startsWith("."), "safe name must not be a hidden dotfile: " + safe + " (from " + raw + ")");
                    assertFalse(hasControlChar(safe), "safe name must not contain control chars: " + safe);
                    assertTrue(hasAllowedAudioExt(safe), "safe name must end with allowed audio ext: " + safe + " (from " + raw + ")");
                    if (clamp) {
                        assertTrue(safe.length() <= 100, "clamped name must be <= 100 chars: len=" + safe.length() + " (" + safe + ")");
                    }
                    File out = BridgeNet.resolveSafeChildFile(musicDir, safe);
                    File tmp = BridgeNet.resolveSafeChildFile(musicDir, safe + ".downloading");
                    assertTrue(PlaybackPathGuard.isInsideCanonicalRoots(out, roots), "out inside musicDir: " + safe);
                    assertFalse(PlaybackPathGuard.resolveCanonicalPath(out).equals(canonMusicDir), "out must not equal musicDir: " + safe);
                    assertTrue(PlaybackPathGuard.isInsideCanonicalRoots(tmp, roots), "tmp inside musicDir: " + safe);
                    assertFalse(PlaybackPathGuard.resolveCanonicalPath(tmp).equals(canonMusicDir), "tmp must not equal musicDir: " + safe);
                }
            }

            // 2) Exact expected normalization for key cases & normal song names
            assertEquals("download.mp3", BridgeNet.sanitizeFileName("..", true), ".. falls back to download.mp3");
            assertEquals("download.mp3", BridgeNet.sanitizeFileName(".", true), ". falls back to download.mp3");
            assertEquals("download.mp3", BridgeNet.sanitizeFileName("", true), "empty falls back to download.mp3");
            assertEquals("download.mp3", BridgeNet.sanitizeFileName("...", true), "... falls back to download.mp3");
            assertEquals("download.mp3", BridgeNet.sanitizeFileName("   ", true), "whitespace falls back to download.mp3");
            assertEquals("download.mp3", BridgeNet.sanitizeFileName(".mp3", true), ".mp3 falls back to download.mp3");
            assertEquals("download.mp3", BridgeNet.sanitizeFileName("..mp3", true), "..mp3 falls back to download.mp3");
            assertEquals("trackname.mp3", BridgeNet.sanitizeFileName("track\0name.mp3", true), "NUL stripped");
            assertEquals("nomedia.mp3", BridgeNet.sanitizeFileName(".nomedia", true), ".nomedia normalized to audio");
            assertEquals("test.meta.json.mp3", BridgeNet.sanitizeFileName("test.meta.json", true), "non-audio ext gets .mp3");
            assertEquals("Mr. Brightside.mp3", BridgeNet.sanitizeFileName("Mr. Brightside.mp3", true), "multi-dot song preserved");
            assertEquals("Mr. Brightside.mp3", BridgeNet.sanitizeFileName("..Mr. Brightside...mp3", true), "leading/trailing stem dots trimmed");
            assertEquals("Song.FLAC", BridgeNet.sanitizeFileName("Song.FLAC", false), "uppercase allowed audio ext preserved");

            // 3) resolveSafeChildFile must reject traversal, self-dir, NUL, and escaping symlinks
            String[] badChildren = new String[]{"", ".", "..", "../outside.mp3", "sub/../../outside.mp3", "a\0b.mp3"};
            for (String bad : badChildren) {
                try {
                    BridgeNet.resolveSafeChildFile(musicDir, bad);
                    throw new AssertionError("Expected resolveSafeChildFile to reject: " + bad);
                } catch (IOException expected) {
                    passed++;
                }
            }

            File outsideFile = new File(outsideDir, "secret.mp3");
            writeDummy(outsideFile);
            Path escapingLink = new File(musicDir, "escape.mp3").toPath();
            boolean symlinksSupported = true;
            try {
                Files.createSymbolicLink(escapingLink, outsideFile.toPath());
            } catch (UnsupportedOperationException | IOException | SecurityException e) {
                symlinksSupported = false;
            }
            if (symlinksSupported) {
                try {
                    BridgeNet.resolveSafeChildFile(musicDir, "escape.mp3");
                    throw new AssertionError("Expected resolveSafeChildFile to reject escaping symlink");
                } catch (IOException expected) {
                    passed++;
                }
            }

            // 4) writeSidecarLrc writes safely inside musicDir and rejects traversal
            BridgeNet.writeSidecarLrc(musicDir, "Mr. Brightside.mp3", "[00:00.00]Coming out of my cage");
            File writtenLrc = new File(musicDir, "Mr. Brightside.lrc");
            assertTrue(writtenLrc.isFile(), "sidecar lrc created inside musicDir");
            assertTrue(PlaybackPathGuard.isInsideCanonicalRoots(writtenLrc, roots), "sidecar lrc inside musicDir");

            try {
                BridgeNet.writeSidecarLrc(musicDir, "../escape.mp3", "[00:00.00]evil");
                throw new AssertionError("Expected writeSidecarLrc to reject traversal filename");
            } catch (IOException expected) {
                passed++;
            }
            assertFalse(new File(musicDir.getParentFile(), "escape.lrc").exists(), "traversal lrc must not be created");
        } finally {
            deleteRecursive(base.toFile());
        }
    }

    public static void main(String[] args) throws Exception {
        testValidateUrlRejectsDisallowedInputs();
        testFetchPreviewBlocksLoopbackBeforeConnect();
        testFetchPreviewRejectsRedirectsAndHeadGetMismatch();
        testFetchPreviewEnforcesByteCapContentTypeAndCancel();
        testFetchPreviewValidRedirectAndFileDescriptorOnlyBinding();
        testPlaybackPathGuard();
        testBridgeNetDownloadFilenameAndContainment();
        System.out.println("PlaybackSecurityTest OK (" + passed + " assertions passed)");
    }
}
