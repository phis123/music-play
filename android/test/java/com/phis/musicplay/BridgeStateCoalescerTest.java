package com.phis.musicplay;

public class BridgeStateCoalescerTest {

    private static void assertEq(String expected, String actual, String msg) {
        if (!expected.equals(actual)) {
            throw new AssertionError(msg + " — expected: <" + expected + "> but was: <" + actual + ">");
        }
    }

    public static void main(String[] args) {
        BridgeStateCoalescer c = new BridgeStateCoalescer();

        // 1. Initial start playing -> coalesced single script with onTick + onPlaying
        assertEq(
                "window.onTick&&window.onTick(0);window.onPlaying&&window.onPlaying(240)",
                c.nextScript(true, 0, 240),
                "initial start should coalesce onTick and onPlaying"
        );

        // 2. 10 seconds of steady playback with unchanged duration -> only onTick, never repeat onPlaying
        for (int sec = 1; sec <= 10; sec++) {
            assertEq(
                    "window.onTick&&window.onTick(" + sec + ")",
                    c.nextScript(true, sec, 240),
                    "steady tick " + sec + " should only dispatch onTick"
            );
        }

        // 3. Pause -> only onTick
        assertEq(
                "window.onTick&&window.onTick(10)",
                c.nextScript(false, 10, 240),
                "pause should dispatch only onTick"
        );

        // 4. Resume -> coalesced onTick + onPlaying
        assertEq(
                "window.onTick&&window.onTick(11);window.onPlaying&&window.onPlaying(240)",
                c.nextScript(true, 11, 240),
                "resume should coalesce onTick and onPlaying"
        );

        // 5. Duration changes while playing -> coalesced onTick + onPlaying
        assertEq(
                "window.onTick&&window.onTick(12);window.onPlaying&&window.onPlaying(185)",
                c.nextScript(true, 12, 185),
                "duration change should coalesce onTick and onPlaying"
        );

        // 6. Steady tick after duration change -> only onTick
        assertEq(
                "window.onTick&&window.onTick(13)",
                c.nextScript(true, 13, 185),
                "steady tick after duration change should only dispatch onTick"
        );

        // 7. Reset (track transition / onComplete / error / destroy) followed by same duration -> coalesced
        c.reset();
        assertEq(
                "window.onTick&&window.onTick(0);window.onPlaying&&window.onPlaying(185)",
                c.nextScript(true, 0, 185),
                "post-reset start with same duration must dispatch onPlaying again"
        );

        System.out.println("BridgeStateCoalescerTest OK");
    }
}
