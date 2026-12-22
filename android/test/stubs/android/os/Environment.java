package android.os;

import java.io.File;

public class Environment {
    public static final String DIRECTORY_MUSIC = "Music";
    public static File getExternalStoragePublicDirectory(String type) {
        return new File(System.getProperty("java.io.tmpdir"), type);
    }
}
