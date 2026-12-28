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
 * Downloads an update found while Kokot needs no confirmation to install it, on Wi-Fi only. Android
 * freezes an app about 30 seconds after it leaves the screen, which stopped a download run by the
 * app alone; a running job keeps Kokot awake until the APK is complete, then [OtaInstallJobService]
 * installs it.
 */
class OtaDownloadJobService : JobService() {

    override fun onStartJob(params: JobParameters): Boolean {
        OtaUpdateManager.getInstance(applicationContext).downloadInBackground { retry ->
            jobFinished(params, retry)
        }
        return true
    }

    /** Android ends the job (time limit, Wi-Fi lost): the download starts over at the next run. */
    override fun onStopJob(params: JobParameters): Boolean {
        OtaUpdateManager.getInstance(applicationContext).stopBackgroundDownload()
        return true
    }

    companion object {
        private const val JOB_ID = 4202

        /** No-op while the job is already waiting or running: scheduling it again would stop it. */
        fun schedule(context: Context, expectedBytes: Long = 0L) {
            val scheduler = context.getSystemService(JobScheduler::class.java) ?: return
            if (scheduler.getPendingJob(JOB_ID) != null) return
            val job = JobInfo.Builder(JOB_ID, ComponentName(context, OtaDownloadJobService::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED)
                .setRequiresStorageNotLow(true)
                .apply { if (expectedBytes > 0L) setEstimatedNetworkBytes(expectedBytes, 0L) }
                .build()
            runCatching { scheduler.schedule(job) }
        }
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
