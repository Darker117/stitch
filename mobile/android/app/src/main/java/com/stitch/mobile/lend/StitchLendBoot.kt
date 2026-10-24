package com.stitch.mobile.lend

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** After a reboot or an app update, lending comes back by itself while it's switched on. */
class StitchLendBoot : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, "android.intent.action.QUICKBOOT_POWERON" ->
                if (StitchLendService.enabled(context) && StitchLendService.supported()) StitchLendService.start(context)
        }
    }
}
