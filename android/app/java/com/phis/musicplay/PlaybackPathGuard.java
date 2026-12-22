package com.phis.musicplay;

import java.io.File;
import java.io.IOException;
import java.util.List;

/**
 * 纯 Java 路径边界与 URI scheme 校验工具，供 BridgeStorage / PlaybackService / PlayerEngine 复用，
 * 同时可在纯 JVM 环境下进行单元测试。
 */
final class PlaybackPathGuard {

    private PlaybackPathGuard() {
    }

    /**
     * 判断路径字符串是否以 RFC 3986 URI scheme 开头（如 http: / https: / file: / content:）。
     * Android 本地绝对路径以 '/' 开头，Windows 盘符路径（如 C:\... / C:/...）也不会被误判为 URI scheme。
     */
    static boolean hasUriScheme(String raw) {
        if (raw == null) return false;
        String s = raw.trim();
        if (s.isEmpty()) return false;
        int colon = s.indexOf(':');
        if (colon <= 0) return false;
        if (colon == 1 && s.length() > 2 && (s.charAt(2) == '\\' || s.charAt(2) == '/')) {
            return false;
        }
        char first = s.charAt(0);
        if (!((first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z'))) {
            return false;
        }
        for (int i = 1; i < colon; i++) {
            char c = s.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z')
                    || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9')
                    || c == '+' || c == '-' || c == '.';
            if (!ok) return false;
        }
        return true;
    }

    /**
     * 解析规范真实路径：优先使用 java.nio.file.Path.toRealPath()（在 POSIX 与 Windows JVM 上均可解析符号链接，
     * 规避 Windows JDK-8003887 中 File.getCanonicalPath() 不解析符号链接的问题）；
     * 对尚不存在的路径或缺少 java.nio.file 的 Android API 24-25，回退到 File.getCanonicalPath()（POSIX realpath）。
     */
    static String resolveCanonicalPath(File f) throws IOException {
        try {
            if (f.exists()) {
                return f.toPath().toRealPath().toString();
            }
        } catch (LinkageError ignored) {
            // Android API 24-25 无 java.nio.file，回退到 POSIX realpath 实现的 getCanonicalPath()
        } catch (Exception ignored) {
            // 特殊路径或竞态消失时回退到 getCanonicalPath()
        }
        return f.getCanonicalPath();
    }

    private static boolean isCanonicalPathInsideRoots(String canon, List<String> canonicalRoots) {
        if (canon == null || canon.isEmpty() || canonicalRoots == null || canonicalRoots.isEmpty()) {
            return false;
        }
        for (String rp : canonicalRoots) {
            if (rp == null || rp.isEmpty()) continue;
            if (canon.equals(rp)) return true;
            String prefix = rp.endsWith(File.separator) ? rp : (rp + File.separator);
            if (canon.startsWith(prefix)) return true;
        }
        return false;
    }

    /**
     * 规范路径边界校验：解析符号链接与 .. 后，确认位于任一允许根目录内。
     */
    static boolean isInsideCanonicalRoots(File f, List<String> canonicalRoots) {
        if (f == null || canonicalRoots == null || canonicalRoots.isEmpty()) return false;
        try {
            String raw = f.getPath();
            if (raw == null || raw.isEmpty() || raw.indexOf('\0') >= 0) return false;
            return isCanonicalPathInsideRoots(resolveCanonicalPath(f), canonicalRoots);
        } catch (Exception ignored) {
        }
        return false;
    }

    /**
     * 校验本地播放/封面文件路径：必须是非空、不含 NUL 字节、位于允许根目录内且存在的常规文件。
     * 通过后返回规范化后的绝对路径，否则返回 null。
     */
    static String resolveAllowedPlaybackFile(String path, List<String> canonicalRoots) {
        if (path == null || path.trim().isEmpty() || path.indexOf('\0') >= 0) return null;
        if (hasUriScheme(path)) return null;
        try {
            File f = new File(path);
            String canonPath = resolveCanonicalPath(f);
            if (!isCanonicalPathInsideRoots(canonPath, canonicalRoots)) return null;
            File canon = new File(canonPath);
            if (!canon.isFile()) return null;
            return canon.getPath();
        } catch (Exception ignored) {
            return null;
        }
    }
}
