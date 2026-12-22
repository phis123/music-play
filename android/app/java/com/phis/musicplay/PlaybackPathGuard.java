package com.phis.musicplay;

import java.io.File;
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
     * 规范路径边界校验：解析符号链接与 .. 后，确认位于任一允许根目录内。
     */
    static boolean isInsideCanonicalRoots(File f, List<String> canonicalRoots) {
        if (f == null || canonicalRoots == null || canonicalRoots.isEmpty()) return false;
        try {
            String raw = f.getPath();
            if (raw == null || raw.isEmpty() || raw.indexOf('\0') >= 0) return false;
            String canon = f.getCanonicalPath();
            for (String rp : canonicalRoots) {
                if (rp == null || rp.isEmpty()) continue;
                if (canon.equals(rp)) return true;
                String prefix = rp.endsWith(File.separator) ? rp : (rp + File.separator);
                if (canon.startsWith(prefix)) return true;
            }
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
            if (!isInsideCanonicalRoots(f, canonicalRoots)) return null;
            File canon = f.getCanonicalFile();
            if (!canon.isFile()) return null;
            return canon.getPath();
        } catch (Exception ignored) {
            return null;
        }
    }
}
