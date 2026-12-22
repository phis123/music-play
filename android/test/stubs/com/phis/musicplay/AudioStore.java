package com.phis.musicplay;

import android.content.Context;
import java.io.File;

public class AudioStore {
    public static File pickWritableDir(Context ctx) {
        return new File(System.getProperty("java.io.tmpdir"));
    }
    public static File privateDir(Context ctx) {
        return new File(System.getProperty("java.io.tmpdir"));
    }
}
