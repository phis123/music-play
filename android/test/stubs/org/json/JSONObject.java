package org.json;

public class JSONObject {
    public JSONObject put(String name, Object value) { return this; }
    public JSONObject put(String name, int value) { return this; }
    public JSONObject put(String name, boolean value) { return this; }
    public static String quote(String data) {
        if (data == null || data.isEmpty()) return "\"\"";
        return "\"" + data.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }
    @Override
    public String toString() { return "{}"; }
}
