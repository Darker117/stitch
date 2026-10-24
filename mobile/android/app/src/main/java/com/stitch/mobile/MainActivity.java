package com.stitch.mobile;

import android.os.Bundle;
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
}
