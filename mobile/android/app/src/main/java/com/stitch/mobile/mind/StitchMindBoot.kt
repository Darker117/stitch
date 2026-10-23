package com.stitch.mobile.mind

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** After a reboot or an app update, the thoughts connection comes back by itself while it's switched on. */
class StitchMindBoot : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, "android.intent.action.QUICKBOOT_POWERON" ->
                if (StitchMindService.enabled(context)) StitchMindService.start(context)
        }
    }
}
