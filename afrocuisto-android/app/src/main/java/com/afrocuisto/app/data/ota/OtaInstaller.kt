package com.afrocuisto.app.data.ota

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper

/** Receives Android's answer to an install session committed by [OtaUpdateManager]. */
class OtaInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_INSTALL_STATUS) return
        OtaUpdateManager.getInstance(context.applicationContext).onInstallStatus(intent)
    }

    companion object {
        const val ACTION_INSTALL_STATUS = "com.afrocuisto.app.action.OTA_INSTALL_STATUS"
    }
}

/**
 * Installs a downloaded update once the user has left Kokot for a minute. The delay lets a short
 * trip elsewhere (sign-in page, share sheet, Android's settings) pass without an install, and a job
 * runs even though Android freezes apps soon after they leave the screen.
 */
class OtaInstallJobService : JobService() {

    override fun onStartJob(params: JobParameters): Boolean {
        val manager = OtaUpdateManager.getInstance(applicationContext)
        return when (manager.installInBackground { jobFinished(params, false) }) {
            OtaUpdateManager.BackgroundInstall.NOTHING_TO_DO -> false
            OtaUpdateManager.BackgroundInstall.STARTED -> true
            OtaUpdateManager.BackgroundInstall.RETRY_LATER -> {
                // A cooking timer is on: try again later, with Android's back-off.
                Handler(Looper.getMainLooper()).post { jobFinished(params, true) }
                true
            }
        }
    }

    override fun onStopJob(params: JobParameters): Boolean = true

    companion object {
        private const val JOB_ID = 4201
        private const val DELAY_AFTER_LEAVING_MS = 60_000L

        fun schedule(context: Context) {
            val scheduler = context.getSystemService(JobScheduler::class.java) ?: return
            val job = JobInfo.Builder(JOB_ID, ComponentName(context, OtaInstallJobService::class.java))
                .setMinimumLatency(DELAY_AFTER_LEAVING_MS)
                .setRequiresStorageNotLow(true)
                .build()
            runCatching { scheduler.schedule(job) }
        }

        fun cancel(context: Context) {
            context.getSystemService(JobScheduler::class.java)?.cancel(JOB_ID)
        }
    }
}
