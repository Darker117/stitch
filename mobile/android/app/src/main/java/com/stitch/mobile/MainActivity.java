package com.stitch.mobile;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.stitch.mobile.device.StitchDevicePlugin;
import com.stitch.mobile.lend.StitchLendPlugin;
import com.stitch.mobile.media.StitchMediaPlugin;
import com.stitch.mobile.mind.StitchMindPlugin;
import com.stitch.mobile.net.StitchNetPlugin;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Custom plugins must be registered before the bridge is created in super.onCreate.
        registerPlugin(StitchDevicePlugin.class);
        registerPlugin(StitchNetPlugin.class);
        registerPlugin(StitchMediaPlugin.class);
        registerPlugin(StitchMindPlugin.class);
        registerPlugin(StitchLendPlugin.class);
        super.onCreate(savedInstanceState);
    }

    // ─── R1 mode: the Rabbit R1's side button and wheel ─────────────────────────────────────────────────────────────
    // Under Android on the R1 (LineageOS with Rabbit's kernel) the side button arrives as BUTTON_1 once its key layout
    // is remapped (its scancode 116 is the power key otherwise) and the wheel as up / down or volume keys. In R1 mode
    // they go to the page as the events rabbitOS gives a creation: sideClick, longPressStart / longPressEnd, scrollUp /
    // scrollDown (`src/renderer/src/r1/device.ts`).

    private static final int HOLD_MS = 320;
    private final Handler keys = new Handler(Looper.getMainLooper());
    private boolean held = false;
    private boolean down = false;
    private final Runnable hold = () -> {
        held = true;
        fire("longPressStart");
    };

    private void fire(String event) {
        if (getBridge() == null) return;
        WebView web = getBridge().getWebView();
        web.post(() -> web.evaluateJavascript("window.dispatchEvent(new Event('" + event + "'))", null));
    }

    private static boolean isSideButton(int code) {
        return code == KeyEvent.KEYCODE_BUTTON_1 || code == KeyEvent.KEYCODE_VOICE_ASSIST || code == KeyEvent.KEYCODE_CAMERA;
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        if (!R1Keys.on) return super.dispatchKeyEvent(e);
        int code = e.getKeyCode();
        if (isSideButton(code)) {
            if (e.getAction() == KeyEvent.ACTION_DOWN && e.getRepeatCount() == 0 && !down) {
                down = true;
                held = false;
                keys.postDelayed(hold, HOLD_MS);
            } else if (e.getAction() == KeyEvent.ACTION_UP && down) {
                down = false;
                keys.removeCallbacks(hold);
                fire(held ? "longPressEnd" : "sideClick");
                held = false;
            }
            return true;
        }
        boolean up = code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_PAGE_UP || code == KeyEvent.KEYCODE_VOLUME_UP || code == KeyEvent.KEYCODE_SYSTEM_NAVIGATION_UP;
        boolean dn = code == KeyEvent.KEYCODE_DPAD_DOWN || code == KeyEvent.KEYCODE_PAGE_DOWN || code == KeyEvent.KEYCODE_VOLUME_DOWN || code == KeyEvent.KEYCODE_SYSTEM_NAVIGATION_DOWN;
        if (up || dn) {
            if (e.getAction() == KeyEvent.ACTION_DOWN) fire(up ? "scrollUp" : "scrollDown");
            return true;
        }
        return super.dispatchKeyEvent(e);
    }

    /** A rotary wheel reports scroll motion instead of keys. */
    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent e) {
        if (R1Keys.on && e.getAction() == MotionEvent.ACTION_SCROLL && (e.isFromSource(InputDevice.SOURCE_ROTARY_ENCODER) || e.isFromSource(InputDevice.SOURCE_CLASS_POINTER))) {
            float v = e.getAxisValue(MotionEvent.AXIS_VSCROLL);
            if (v == 0) v = -e.getAxisValue(MotionEvent.AXIS_SCROLL);
            if (v != 0) {
                fire(v > 0 ? "scrollUp" : "scrollDown");
                return true;
            }
        }
        return super.dispatchGenericMotionEvent(e);
    }
}
