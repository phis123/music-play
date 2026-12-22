package com.phis.musicplay;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.List;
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

    private static void testResolveAllowedPlaybackUrlBlocksLoopbackBeforeConnect() throws Exception {
        final AtomicInteger hits = new AtomicInteger(0);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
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
                BridgeNet.resolveAllowedPlaybackUrl(url, 2000, 2000);
                throw new AssertionError("Expected resolveAllowedPlaybackUrl to reject loopback URL");
            } catch (IOException expected) {
                passed++;
            }
            assertEquals(0, hits.get(), "Loopback server must never receive any request");
        } finally {
            server.stop(0);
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

    public static void main(String[] args) throws Exception {
        testValidateUrlRejectsDisallowedInputs();
        testResolveAllowedPlaybackUrlBlocksLoopbackBeforeConnect();
        testPlaybackPathGuard();
        System.out.println("PlaybackSecurityTest OK (" + passed + " assertions passed)");
    }
}
