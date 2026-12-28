package com.afrocuisto.app.data.ota

import java.util.concurrent.ConcurrentHashMap
import java.io.IOException
import okhttp3.Response
import okhttp3.Call
import android.app.Activity
import android.app.Application
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import com.afrocuisto.app.BuildConfig
import com.afrocuisto.app.data.network.NetworkMonitor
import com.afrocuisto.app.service.AppUpdateNotificationManager
import com.afrocuisto.app.service.CookingTimerService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

@Serializable
data class OtaReleaseInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val releaseNotes: String,
    val sizeBytes: Long = 0L,
    val channel: String = "",
    val applicationId: String = "",
    val whatsNew: List<NewsItem> = emptyList()
)

enum class OtaStatus {
    IDLE,
    CHECKING,
    UP_TO_DATE,
    UPDATE_AVAILABLE,
    DOWNLOADING,
    READY_TO_INSTALL,
    /** The APK is handed to Android: on success Android stops Kokot to replace it. */
    INSTALLING,
    ERROR
}

data class OtaUiState(
    val status: OtaStatus = OtaStatus.IDLE,
    val currentVersionName: String = BuildConfig.VERSION_NAME,
    val currentVersionCode: Int = BuildConfig.VERSION_CODE,
    val availableRelease: OtaReleaseInfo? = null,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val speedBytesPerSec: Long = 0L,
    val parallelStreamsActive: Int = 1,
    val downloadedApkPath: String? = null,
    /** When the server last answered, 0 before the first answer. */
    val lastCheckedAt: Long = 0L
) {
    val progress: Float
        get() = if (totalBytes > 0L) (downloadedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f) else 0f
}

/**
 * High-speed In-App Android OTA Manager backed by Firebase:
 * - Queries the configured Firebase OTA endpoint (`BuildConfig.FIREBASE_OTA_URL`, supporting
 *   Firebase Hosting / Storage JSON manifests, Firebase Realtime Database `.json`, and
 *   Cloud Firestore REST documents).
 * - Downloads the signed APK from Firebase Storage / Hosting via OkHttp HTTP/2 using 4 parallel
 *   HTTP Range streams when supported (with 256 KB buffered single-stream fallback) and live Mo/s speed.
 * - Installs through a [PackageInstaller] session. On Android 12+ the session asks for no
 *   confirmation (`UPDATE_PACKAGES_WITHOUT_USER_ACTION`, Kokot updating itself), so an update
 *   downloaded on Wi-Fi is installed when the user leaves Kokot (see [OtaInstallJobService]).
 *   When Android still wants a confirmation (Android 8-11, or a rule of
 *   `SessionParams.setRequireUserAction` not met), its dialog is shown while Kokot is in front,
 *   as before; in the background the update waits for the user's "Installer maintenant".
 *
 * GOOGLE PLAY: Play's policy forbids an app from updating itself outside Play. There is no Play
 * build yet; a build ever distributed through Play must turn this manager off entirely (no check,
 * no download, no install) and drop `REQUEST_INSTALL_PACKAGES` and
 * `UPDATE_PACKAGES_WITHOUT_USER_ACTION` from its manifest, for example with a `play` flavor.
 */
class OtaUpdateManager(private val context: Context) {

    private val appContext = context.applicationContext
    private val json = Json { ignoreUnknownKeys = true }
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val managerScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val client = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    // Dedicated high-throughput client: 8+ parallel HTTP/1.1 TCP sockets to saturate full Wi-Fi/5G bandwidth
    private val downloadClient = OkHttpClient.Builder()
        .dispatcher(
            Dispatcher().apply {
                maxRequests = 32
                maxRequestsPerHost = 12
            }
        )
        .connectionPool(ConnectionPool(16, 2, TimeUnit.MINUTES))
        .protocols(listOf(Protocol.HTTP_1_1))
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    private val _state = MutableStateFlow(OtaUiState())
    val state: StateFlow<OtaUiState> = _state.asStateFlow()

    private var activeJob: Job? = null

    // Appels HTTP du téléchargement en cours : les lectures réseau sont bloquantes et ignorent
    // l'annulation d'une coroutine, il faut donc annuler les appels eux-mêmes pour les stopper.
    private val activeDownloadCalls: MutableSet<Call> = ConcurrentHashMap.newKeySet()
    @Volatile private var downloadCancelledByUser = false
    private var activeDownloadFile: File? = null

    init {
        restorePersistedDownload()
    }

    private fun restorePersistedDownload() {
        val rawRelease = prefs.getString(KEY_DOWNLOADED_RELEASE_JSON, null) ?: return
        val apkPath = prefs.getString(KEY_DOWNLOADED_APK_PATH, null) ?: return
        val release = runCatching { json.decodeFromString<OtaReleaseInfo>(rawRelease) }.getOrNull() ?: run {
            clearPersistedDownload()
            return
        }
        val apkFile = File(apkPath)
        if (!isReleaseStillNewer(release)) {
            // User already installed this update -> clean up persisted APK
            clearPersistedDownload(deleteFiles = true)
            return
        }
        if (!isValidApkForRelease(apkFile, release)) {
            clearPersistedDownload(deleteFiles = true)
            return
        }
        val fileSize = apkFile.length()
        _state.update {
            it.copy(
                status = OtaStatus.READY_TO_INSTALL,
                availableRelease = release,
                downloadedApkPath = apkFile.absolutePath,
                downloadedBytes = fileSize,
                totalBytes = fileSize,
                speedBytesPerSec = 0L
            )
        }
    }

    private fun isReleaseStillNewer(release: OtaReleaseInfo): Boolean {
        return release.versionCode > BuildConfig.VERSION_CODE ||
            compareSemVer(release.versionName, BuildConfig.VERSION_NAME) > 0
    }

    private fun isValidApkForRelease(apkFile: File, release: OtaReleaseInfo): Boolean {
        if (!apkFile.exists() || apkFile.length() <= 0L) return false
        if (release.sizeBytes > 0L && apkFile.length() != release.sizeBytes) return false
        @Suppress("DEPRECATION")
        val archiveInfo = appContext.packageManager.getPackageArchiveInfo(apkFile.absolutePath, 0) ?: return false
        if (archiveInfo.packageName != appContext.packageName) return false
        @Suppress("DEPRECATION")
        val archiveVersionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archiveInfo.longVersionCode.toInt()
        } else {
            archiveInfo.versionCode
        }
        return archiveVersionCode == release.versionCode || archiveInfo.versionName == release.versionName
    }

    private fun persistDownloadedRelease(release: OtaReleaseInfo, apkFile: File) {
        val encoded = runCatching { json.encodeToString(release) }.getOrNull() ?: return
        prefs.edit()
            .putString(KEY_DOWNLOADED_RELEASE_JSON, encoded)
            .putString(KEY_DOWNLOADED_APK_PATH, apkFile.absolutePath)
            .apply()
    }

    private fun clearPersistedDownload(deleteFiles: Boolean = false) {
        if (deleteFiles) {
            runCatching { File(appContext.filesDir, "ota_updates").deleteRecursively() }
            runCatching { File(appContext.cacheDir, "ota_updates").deleteRecursively() }
        }
        prefs.edit()
            .remove(KEY_DOWNLOADED_RELEASE_JSON)
            .remove(KEY_DOWNLOADED_APK_PATH)
            .apply()
    }

    private fun findAlreadyDownloadedApk(release: OtaReleaseInfo): File? {
        val currentPath = _state.value.downloadedApkPath ?: prefs.getString(KEY_DOWNLOADED_APK_PATH, null)
        if (!currentPath.isNullOrBlank()) {
            val file = File(currentPath)
            if (isValidApkForRelease(file, release)) return file
        }
        val expectedFile = File(File(appContext.filesDir, "ota_updates"), "AfroCuisto-${release.versionName}.apk")
        if (isValidApkForRelease(expectedFile, release)) return expectedFile
        return null
    }

    fun checkForUpdates() {
        val before = _state.value
        if (before.status == OtaStatus.DOWNLOADING || before.status == OtaStatus.CHECKING ||
            before.status == OtaStatus.INSTALLING
        ) return
        if (!NetworkMonitor.isOnline.value) {
            if (before.availableRelease == null) _state.update { it.copy(status = OtaStatus.ERROR) }
            return
        }
        activeJob?.cancel()
        activeJob = managerScope.launch {
            val firebaseEndpoint = BuildConfig.FIREBASE_OTA_URL.trim()
            _state.update {
                it.copy(
                    status = OtaStatus.CHECKING
                )
            }

            try {
                val release = withContext(Dispatchers.IO) { fetchFirebaseRelease(firebaseEndpoint) }
                if (release == null) {
                    _state.update {
                        it.copy(
                            status = OtaStatus.UP_TO_DATE,
                            lastCheckedAt = System.currentTimeMillis(),
                            availableRelease = null
                        )
                    }
                    return@launch
                }

                _state.update { it.copy(lastCheckedAt = System.currentTimeMillis()) }
                val isNewer = isReleaseStillNewer(release)
                val isMatchingChannel = isCompatibleRelease(release)

                if (isNewer && isMatchingChannel && release.apkUrl.isNotBlank()) {
                    val existingApk = withContext(Dispatchers.IO) { findAlreadyDownloadedApk(release) }
                    if (existingApk != null) {
                        val fileSize = existingApk.length()
                        persistDownloadedRelease(release, existingApk)
                        _state.update {
                            it.copy(
                                status = OtaStatus.READY_TO_INSTALL,
                                availableRelease = release,
                                downloadedApkPath = existingApk.absolutePath,
                                downloadedBytes = fileSize,
                                totalBytes = fileSize,
                                speedBytesPerSec = 0L
                            )
                        }
                        AppUpdateNotificationManager.showUpdateAvailable(
                            context = appContext,
                            release = release,
                            isReadyToInstall = true
                        )
                    } else {
                        _state.update {
                            it.copy(
                                status = OtaStatus.UPDATE_AVAILABLE,
                                availableRelease = release,
                                downloadedApkPath = null,
                                totalBytes = release.sizeBytes,
                                downloadedBytes = 0L
                            )
                        }
                        if (installsWithoutConfirmation()) {
                            // Nothing to ask the user: a job fetches it on Wi-Fi, even once they have
                            // left Kokot, and it is installed after.
                            OtaDownloadJobService.schedule(appContext, release.sizeBytes)
                        }
                        if (!installsWithoutConfirmation() || !isOnUnmeteredNetwork()) {
                            AppUpdateNotificationManager.showUpdateAvailable(
                                context = appContext,
                                release = release,
                                isReadyToInstall = false
                            )
                        }
                    }
                } else {
                    clearPersistedDownload(deleteFiles = true)
                    AppUpdateNotificationManager.cancel(appContext)
                    _state.update {
                        it.copy(
                            status = OtaStatus.UP_TO_DATE,
                            availableRelease = null,
                            downloadedApkPath = null
                        )
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (e: OtaNotPublishedException) {
                _state.update {
                    it.copy(
                        status = OtaStatus.UP_TO_DATE,
                        availableRelease = null
                    )
                }
            } catch (_: Throwable) {
                // An update already known stays on offer: only the search for a newer one failed.
                _state.update {
                    it.copy(
                        status = when {
                            it.availableRelease == null -> OtaStatus.ERROR
                            it.downloadedApkPath != null -> OtaStatus.READY_TO_INSTALL
                            else -> OtaStatus.UPDATE_AVAILABLE
                        }
                    )
                }
            }
        }
    }

    fun startHighSpeedDownload() {
        val release = _state.value.availableRelease ?: return
        if (_state.value.status == OtaStatus.DOWNLOADING || _state.value.status == OtaStatus.INSTALLING) return
        activeJob?.cancel()
        activeJob = managerScope.launch {
            val existingApk = withContext(Dispatchers.IO) { findAlreadyDownloadedApk(release) }
            if (existingApk != null) {
                val fileSize = existingApk.length()
                persistDownloadedRelease(release, existingApk)
                _state.update {
                    it.copy(
                        status = OtaStatus.READY_TO_INSTALL,
                        downloadedApkPath = existingApk.absolutePath,
                        downloadedBytes = fileSize,
                        totalBytes = fileSize,
                        speedBytesPerSec = 0L
                    )
                }
                return@launch
            }

            downloadCancelledByUser = false
            _state.update {
                it.copy(
                    status = OtaStatus.DOWNLOADING,
                    downloadedBytes = 0L,
                    totalBytes = release.sizeBytes,
                    speedBytesPerSec = 0L
                )
            }

            try {
                val otaDir = File(appContext.filesDir, "ota_updates").apply { mkdirs() }
                otaDir.listFiles()?.forEach { it.delete() }
                val targetFile = File(otaDir, "AfroCuisto-${release.versionName}.apk")
                activeDownloadFile = targetFile

                withContext(Dispatchers.IO) {
                    downloadApkHighSpeed(release.apkUrl, targetFile)
                }
                if (downloadCancelledByUser) throw CancellationException("Téléchargement annulé")
                activeDownloadFile = null

                persistDownloadedRelease(release, targetFile)
                _state.update {
                    it.copy(
                        status = OtaStatus.READY_TO_INSTALL,
                        downloadedApkPath = targetFile.absolutePath,
                        speedBytesPerSec = 0L
                    )
                }
                // Finished while the user was elsewhere: the install need not wait for the next visit.
                if (!isAppInForeground) onAppBackgrounded()
            } catch (ce: CancellationException) {
                markDownloadCancelled()
                throw ce
            } catch (_: Throwable) {
                if (downloadCancelledByUser) {
                    // Les appels annulés remontent une IOException : ce n'est pas une erreur réseau.
                    markDownloadCancelled()
                    return@launch
                }
                _state.update {
                    it.copy(
                        status = OtaStatus.ERROR,
                        speedBytesPerSec = 0L
                    )
                }
            }
        }
    }

    fun cancelDownload() {
        if (_state.value.status != OtaStatus.DOWNLOADING) return
        downloadCancelledByUser = true
        activeDownloadCalls.forEach { runCatching { it.cancel() } }
        activeDownloadCalls.clear()
        activeJob?.cancel()
        activeJob = null
        markDownloadCancelled()
    }

    /** Remet l'état sur « disponible » et supprime le fichier partiel. Idempotent. */
    private fun markDownloadCancelled() {
        _state.update {
            it.copy(
                status = OtaStatus.UPDATE_AVAILABLE,
                downloadedBytes = 0L,
                speedBytesPerSec = 0L,
                parallelStreamsActive = 0,
                downloadedApkPath = null
            )
        }
        val partial = activeDownloadFile ?: return
        activeDownloadFile = null
        managerScope.launch(Dispatchers.IO) { runCatching { partial.delete() } }
    }

    /** Exécute un appel du téléchargement en le rendant annulable par [cancelDownload]. */
    private inline fun <T> executeDownloadCall(request: Request, block: (Response) -> T): T {
        if (downloadCancelledByUser) throw IOException("Téléchargement annulé")
        val call = downloadClient.newCall(request)
        activeDownloadCalls.add(call)
        try {
            if (downloadCancelledByUser) throw IOException("Téléchargement annulé")
            return call.execute().use(block)
        } finally {
            activeDownloadCalls.remove(call)
        }
    }

    fun canInstallPackages(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            appContext.packageManager.canRequestPackageInstalls()
        } else {
            true
        }
    }

    /**
     * True when Android installs this update without asking: Android 12+, Kokot allowed to install
     * apps, and no refusal of a silent install already seen for this version.
     */
    fun installsWithoutConfirmation(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !canInstallPackages()) return false
        val versionCode = _state.value.availableRelease?.versionCode ?: return true
        return prefs.getInt(KEY_SILENT_REFUSED_VERSION, -1) != versionCode
    }

    /** The user's "Installer maintenant": installs at once, with Android's dialog where it wants one. */
    fun launchInstall(activityContext: Context): Boolean {
        if (_state.value.status == OtaStatus.INSTALLING) return false
        val path = _state.value.downloadedApkPath ?: return false
        val apkFile = File(path)
        if (!apkFile.exists()) return false

        // Safety check: verify the downloaded APK's packageName strictly matches this app (Beta vs Production)
        if (!hasOwnPackageName(apkFile)) {
            apkFile.delete()
            _state.update {
                it.copy(
                    status = OtaStatus.ERROR,
                    downloadedApkPath = null
                )
            }
            return false
        }

        if (!canInstallPackages() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activityContext.packageName}")
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activityContext.startActivity(permIntent)
            return false
        }

        installWithSession(apkFile, fromBackground = false)
        // L'installation est lancée : la notification « prête » n'a plus lieu d'être.
        AppUpdateNotificationManager.cancel(appContext)
        return true
    }

    private fun hasOwnPackageName(apkFile: File): Boolean {
        @Suppress("DEPRECATION")
        val archivePackage = appContext.packageManager
            .getPackageArchiveInfo(apkFile.absolutePath, 0)
            ?.packageName
        return archivePackage.isNullOrBlank() || archivePackage == appContext.packageName
    }

    /**
     * Run by [OtaDownloadJobService]: fetches the update on Wi-Fi, whether Kokot is on screen or not.
     * In a process Android has just started for the job, the update is looked up first.
     * [onFinished] gets true when the job should run again (network failure).
     */
    internal fun downloadInBackground(onFinished: (retry: Boolean) -> Unit) {
        managerScope.launch {
            val before = _state.value
            if (before.availableRelease == null && before.status != OtaStatus.CHECKING) checkForUpdates()
            activeJob?.join()
            if (_state.value.status == OtaStatus.UPDATE_AVAILABLE && installsWithoutConfirmation()) {
                startHighSpeedDownload()
            }
            if (_state.value.status == OtaStatus.DOWNLOADING) activeJob?.join()
            val after = _state.value.status
            // Ready while the user is elsewhere: the install job takes over.
            if (after == OtaStatus.READY_TO_INSTALL && !isAppInForeground) onAppBackgrounded()
            onFinished(after == OtaStatus.ERROR)
        }
    }

    /** Android stopped the download job: the partial file is dropped, the next run starts over. */
    internal fun stopBackgroundDownload() {
        if (_state.value.status == OtaStatus.DOWNLOADING) cancelDownload()
    }

    enum class BackgroundInstall { NOTHING_TO_DO, RETRY_LATER, STARTED }

    /**
     * Run by [OtaInstallJobService] a while after the user left Kokot. Installs a downloaded
     * update only when Android needs no confirmation and no cooking timer would be cut short.
     * [onFinished] is called once the APK is handed to Android, or once it could not be.
     */
    internal fun installInBackground(onFinished: () -> Unit): BackgroundInstall {
        if (isAppInForeground || !installsWithoutConfirmation()) return BackgroundInstall.NOTHING_TO_DO
        val current = _state.value
        val release = current.availableRelease ?: return BackgroundInstall.NOTHING_TO_DO
        val path = current.downloadedApkPath ?: return BackgroundInstall.NOTHING_TO_DO
        if (current.status != OtaStatus.READY_TO_INSTALL) return BackgroundInstall.NOTHING_TO_DO

        // Installing stops Kokot, and with it a running or paused cooking timer.
        CookingTimerService.ensureHydrated(appContext)
        val timer = CookingTimerService.timerState.value
        if (timer.isRunning || timer.remainingSeconds > 0) return BackgroundInstall.RETRY_LATER

        managerScope.launch {
            val apkFile = File(path)
            val isValid = withContext(Dispatchers.IO) { isValidApkForRelease(apkFile, release) }
            if (!isValid) {
                clearPersistedDownload(deleteFiles = true)
                _state.update {
                    it.copy(status = OtaStatus.UPDATE_AVAILABLE, downloadedApkPath = null, downloadedBytes = 0L)
                }
                onFinished()
                return@launch
            }
            if (isAppInForeground || _state.value.status != OtaStatus.READY_TO_INSTALL) {
                onFinished()
                return@launch
            }
            installWithSession(apkFile, fromBackground = true, onCommitted = onFinished)
        }
        return BackgroundInstall.STARTED
    }

    /**
     * Writes the APK into a [PackageInstaller] session and commits it. On Android 12+ the session
     * asks for no confirmation; Android answers in [onInstallStatus], through [OtaInstallReceiver].
     */
    private fun installWithSession(apkFile: File, fromBackground: Boolean, onCommitted: () -> Unit = {}) {
        val previous = _state.value.status
        _state.update { it.copy(status = OtaStatus.INSTALLING) }
        managerScope.launch {
            val committed = withContext(Dispatchers.IO) { runCatching { commitSession(apkFile) } }
            if (committed.isFailure) {
                _state.update {
                    it.copy(status = if (fromBackground) previous else OtaStatus.ERROR)
                }
            }
            onCommitted()
        }
    }

    private fun commitSession(apkFile: File) {
        val installer = appContext.packageManager.packageInstaller
        // A session left by an earlier attempt (dialog dismissed, process stopped) is dropped.
        installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }

        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(appContext.packageName)
            setSize(apkFile.length())
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                // Honoured when Kokot updates itself, declares UPDATE_PACKAGES_WITHOUT_USER_ACTION and
                // holds REQUEST_INSTALL_PACKAGES, and the new APK targets a recent enough SDK
                // (34+ on Android 16). Otherwise Android answers STATUS_PENDING_USER_ACTION.
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
        }
        val sessionId = installer.createSession(params)
        try {
            installer.openSession(sessionId).use { session ->
                apkFile.inputStream().use { input ->
                    session.openWrite("base.apk", 0, apkFile.length()).use { output ->
                        input.copyTo(output, 1 shl 20)
                        session.fsync(output)
                    }
                }
                val statusIntent = Intent(appContext, OtaInstallReceiver::class.java)
                    .setAction(OtaInstallReceiver.ACTION_INSTALL_STATUS)
                // Mutable: Android adds the status and, if needed, its confirmation intent.
                val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                } else {
                    PendingIntent.FLAG_UPDATE_CURRENT
                }
                val statusReceiver = PendingIntent.getBroadcast(appContext, sessionId, statusIntent, flags)
                session.commit(statusReceiver.intentSender)
            }
        } catch (t: Throwable) {
            runCatching { installer.abandonSession(sessionId) }
            throw t
        }
    }

    /** Android's answer to a committed session. On success of a self-update Kokot is usually already stopped. */
    internal fun onInstallStatus(intent: Intent) {
        val release = _state.value.availableRelease
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirmIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (isAppInForeground && confirmIntent != null) {
                    // Android 8-11, or a rule for silent updates not met: the user confirms, as before.
                    confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    val shown = runCatching { appContext.startActivity(confirmIntent) }.isSuccess
                    if (!shown) _state.update { it.copy(status = OtaStatus.READY_TO_INSTALL) }
                } else {
                    // Never a dialog over another app: this version waits for "Installer maintenant".
                    val sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
                    if (sessionId >= 0) {
                        runCatching { appContext.packageManager.packageInstaller.abandonSession(sessionId) }
                    }
                    release?.let { prefs.edit().putInt(KEY_SILENT_REFUSED_VERSION, it.versionCode).apply() }
                    _state.update { it.copy(status = OtaStatus.READY_TO_INSTALL) }
                    release?.let {
                        AppUpdateNotificationManager.showUpdateAvailable(appContext, it, isReadyToInstall = true)
                    }
                }
            }
            PackageInstaller.STATUS_SUCCESS -> {
                clearPersistedDownload(deleteFiles = true)
                AppUpdateNotificationManager.cancel(appContext)
                _state.update {
                    it.copy(
                        status = OtaStatus.UP_TO_DATE,
                        availableRelease = null,
                        downloadedApkPath = null,
                        downloadedBytes = 0L,
                        totalBytes = 0L
                    )
                }
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                // The user declined Android's dialog: the update stays ready.
                _state.update { it.copy(status = OtaStatus.READY_TO_INSTALL) }
            }
            PackageInstaller.STATUS_FAILURE_INVALID,
            PackageInstaller.STATUS_FAILURE_CONFLICT,
            PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> {
                // This APK will never install: it is dropped and downloaded again on request.
                clearPersistedDownload(deleteFiles = true)
                _state.update {
                    it.copy(status = OtaStatus.ERROR, downloadedApkPath = null, downloadedBytes = 0L)
                }
            }
            else -> {
                // Blocked, storage or other failure: the APK is kept. Not retried silently for this version.
                release?.let { prefs.edit().putInt(KEY_SILENT_REFUSED_VERSION, it.versionCode).apply() }
                _state.update {
                    it.copy(status = if (isAppInForeground) OtaStatus.ERROR else OtaStatus.READY_TO_INSTALL)
                }
            }
        }
    }

    /** The user left Kokot: a ready update that needs no confirmation is installed a little later. */
    private fun onAppBackgrounded() {
        if (!installsWithoutConfirmation()) return
        when (_state.value.status) {
            OtaStatus.READY_TO_INSTALL -> OtaInstallJobService.schedule(appContext)
            // Started from the update page: a job keeps it going on Wi-Fi once Kokot is frozen.
            OtaStatus.DOWNLOADING -> OtaDownloadJobService.schedule(appContext, _state.value.totalBytes)
            else -> Unit
        }
    }

    private fun onAppForegrounded() {
        OtaInstallJobService.cancel(appContext)
    }

    private fun isOnUnmeteredNetwork(): Boolean {
        val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
        return !cm.isActiveNetworkMetered
    }

    private class OtaNotPublishedException : Exception()

    private fun fetchFirebaseRelease(url: String): OtaReleaseInfo? {
        if (url.isBlank()) return null
        val req = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("Cache-Control", "no-cache, no-store")
            .header("Pragma", "no-cache")
            .header("User-Agent", "Kokot-Android/${BuildConfig.VERSION_NAME}")
            .build()

        client.newCall(req).execute().use { resp ->
            if (resp.code == 404) throw OtaNotPublishedException()
            check(resp.isSuccessful) { "HTTP ${resp.code}" }
            val body = resp.body?.string()?.trim().orEmpty()
            if (body.isEmpty() || body == "null") return null
            val root = json.parseToJsonElement(body).jsonObject

            // 1. Firebase Firestore REST document (`fields: { versionCode: { integerValue }, ... }`)
            val firestoreFields = root["fields"]?.jsonObject
            if (firestoreFields != null) {
                return parseFirestoreRelease(firestoreFields)
            }

            // 2. Firebase Hosting / Firebase Storage / Firebase Realtime Database JSON
            val apkUrl = root["apkUrl"]?.jsonPrimitive?.contentOrNull
                ?: root["apk_url"]?.jsonPrimitive?.contentOrNull
                ?: root["downloadUrl"]?.jsonPrimitive?.contentOrNull
                ?: return null

            return OtaReleaseInfo(
                versionCode = root["versionCode"]?.jsonPrimitive?.intOrNull
                    ?: root["version_code"]?.jsonPrimitive?.intOrNull
                    ?: BuildConfig.VERSION_CODE,
                versionName = root["versionName"]?.jsonPrimitive?.contentOrNull
                    ?: root["version_name"]?.jsonPrimitive?.contentOrNull
                    ?: BuildConfig.VERSION_NAME,
                apkUrl = apkUrl,
                releaseNotes = root["releaseNotes"]?.jsonPrimitive?.contentOrNull
                    ?: root["release_notes"]?.jsonPrimitive?.contentOrNull
                    ?: "Améliorations de performance et nouvelles fonctionnalités.",
                sizeBytes = root["sizeBytes"]?.jsonPrimitive?.longOrNull
                    ?: root["size_bytes"]?.jsonPrimitive?.longOrNull
                    ?: 0L,
                channel = root["channel"]?.jsonPrimitive?.contentOrNull.orEmpty().trim().lowercase(),
                applicationId = root["applicationId"]?.jsonPrimitive?.contentOrNull
                    ?: root["application_id"]?.jsonPrimitive?.contentOrNull.orEmpty().trim(),
                whatsNew = ReleaseNews.parse(root["whatsNew"])
            )
        }
    }

    private fun isCompatibleRelease(release: OtaReleaseInfo): Boolean {
        val expectedChannel = BuildConfig.APP_CHANNEL.trim().lowercase()
        val expectedPackage = appContext.packageName
        if (release.channel.isNotBlank() && release.channel != expectedChannel) return false
        if (release.applicationId.isNotBlank() && release.applicationId != expectedPackage) return false
        val lowerUrl = release.apkUrl.lowercase()
        if (expectedChannel == "production" && ("-beta-" in lowerUrl || ".beta." in lowerUrl)) return false
        if (expectedChannel == "beta" && "-production-" in lowerUrl) return false
        return true
    }

    private fun parseFirestoreRelease(fields: JsonObject): OtaReleaseInfo? {
        val apkUrl = fields["apkUrl"]?.jsonObject?.get("stringValue")?.jsonPrimitive?.contentOrNull
            ?: fields["apk_url"]?.jsonObject?.get("stringValue")?.jsonPrimitive?.contentOrNull
            ?: return null
        val vCode = fields["versionCode"]?.jsonObject?.get("integerValue")?.jsonPrimitive?.contentOrNull?.toIntOrNull()
            ?: fields["version_code"]?.jsonObject?.get("integerValue")?.jsonPrimitive?.contentOrNull?.toIntOrNull()
            ?: BuildConfig.VERSION_CODE
        val vName = fields["versionName"]?.jsonObject?.get("stringValue")?.jsonPrimitive?.contentOrNull
            ?: fields["version_name"]?.jsonObject?.get("stringValue")?.jsonPrimitive?.contentOrNull
            ?: BuildConfig.VERSION_NAME
        val notes = fields["releaseNotes"]?.jsonObject?.get("stringValue")?.jsonPrimitive?.contentOrNull
            ?: fields["release_notes"]?.jsonObject?.get("stringValue")?.jsonPrimitive?.contentOrNull
            ?: "Nouvelle mise à jour Kokot disponible."
        val size = fields["sizeBytes"]?.jsonObject?.get("integerValue")?.jsonPrimitive?.contentOrNull?.toLongOrNull()
            ?: 0L

        return OtaReleaseInfo(
            versionCode = vCode,
            versionName = vName,
            apkUrl = apkUrl,
            releaseNotes = notes,
            sizeBytes = size
        )
    }

    private suspend fun downloadApkHighSpeed(apkUrl: String, destFile: File) {
        var resolvedUrl = apkUrl
        var contentLength = -1L
        var supportsRanges = false

        // Probe with `Range: bytes=0-0` to follow CDN redirects once & reliably detect 206 Partial Content support
        try {
            val probeReq = Request.Builder()
                .url(apkUrl)
                .header("Range", "bytes=0-0")
                .header("Accept-Encoding", "identity")
                .build()
            executeDownloadCall(probeReq) { resp ->
                resolvedUrl = resp.request.url.toString()
                if (resp.code == 206) {
                    supportsRanges = true
                    val contentRange = resp.header("Content-Range").orEmpty()
                    contentLength = contentRange.substringAfterLast('/', "").toLongOrNull() ?: -1L
                } else if (resp.isSuccessful) {
                    contentLength = resp.header("Content-Length")?.toLongOrNull() ?: -1L
                    supportsRanges = resp.header("Accept-Ranges")?.contains("bytes", ignoreCase = true) == true
                }
            }
        } catch (_: Throwable) {
        }

        if (contentLength <= 0L) {
            try {
                val headReq = Request.Builder()
                    .url(resolvedUrl)
                    .header("Accept-Encoding", "identity")
                    .head()
                    .build()
                executeDownloadCall(headReq) { resp ->
                    if (resp.isSuccessful) {
                        resolvedUrl = resp.request.url.toString()
                        contentLength = resp.header("Content-Length")?.toLongOrNull() ?: -1L
                        supportsRanges = supportsRanges ||
                            resp.header("Accept-Ranges")?.contains("bytes", ignoreCase = true) == true
                    }
                }
            } catch (_: Throwable) {
            }
        }

        val streamCount = if (supportsRanges && contentLength > 2L * 1024L * 1024L) 8 else 1
        _state.update {
            it.copy(
                totalBytes = contentLength.coerceAtLeast(it.totalBytes),
                parallelStreamsActive = streamCount
            )
        }

        val downloadedCounter = AtomicLong(0L)
        val startTimeNs = System.nanoTime()
        val lastUiEmitNs = AtomicLong(startTimeNs)

        fun reportProgress(total: Long) {
            val now = System.nanoTime()
            val prev = lastUiEmitNs.get()
            if (!downloadCancelledByUser && now - prev >= 100_000_000L && lastUiEmitNs.compareAndSet(prev, now)) {
                val elapsedSec = ((now - startTimeNs) / 1_000_000_000.0).coerceAtLeast(0.1)
                val done = downloadedCounter.get()
                val speed = (done / elapsedSec).toLong()
                _state.update {
                    it.copy(
                        downloadedBytes = done,
                        totalBytes = total.coerceAtLeast(done),
                        speedBytesPerSec = speed
                    )
                }
            }
        }

        if (streamCount > 1 && contentLength > 0L) {
            RandomAccessFile(destFile, "rw").use { raf ->
                raf.setLength(contentLength)
            }
            val chunkSize = contentLength / streamCount
            coroutineScope {
                val jobs = (0 until streamCount).map { idx ->
                    val rangeStart = idx * chunkSize
                    val rangeEnd = if (idx == streamCount - 1) contentLength - 1L else (rangeStart + chunkSize - 1L)
                    async(Dispatchers.IO) {
                        val req = Request.Builder()
                            .url(resolvedUrl)
                            .header("Range", "bytes=$rangeStart-$rangeEnd")
                            .header("Accept-Encoding", "identity")
                            .build()
                        executeDownloadCall(req) { resp ->
                            check(resp.isSuccessful) { "HTTP ${resp.code}" }
                            val input = resp.body?.byteStream() ?: error("Empty stream")
                            val buffer = ByteArray(512 * 1024)
                            RandomAccessFile(destFile, "rw").use { raf ->
                                raf.seek(rangeStart)
                                var read: Int
                                while (input.read(buffer).also { read = it } != -1) {
                                    if (downloadCancelledByUser) throw IOException("Téléchargement annulé")
                                    raf.write(buffer, 0, read)
                                    downloadedCounter.addAndGet(read.toLong())
                                    reportProgress(contentLength)
                                }
                            }
                        }
                    }
                }
                jobs.awaitAll()
            }
            _state.update {
                it.copy(downloadedBytes = contentLength, totalBytes = contentLength)
            }
        } else {
            val req = Request.Builder()
                .url(resolvedUrl)
                .header("Accept-Encoding", "identity")
                .build()
            executeDownloadCall(req) { resp ->
                check(resp.isSuccessful) { "HTTP ${resp.code}" }
                val body = resp.body ?: error("Empty response body")
                val total = body.contentLength().takeIf { it > 0L } ?: contentLength
                val buffer = ByteArray(512 * 1024)
                destFile.outputStream().buffered(512 * 1024).use { out ->
                    body.byteStream().use { input ->
                        var read: Int
                        while (input.read(buffer).also { read = it } != -1) {
                            if (downloadCancelledByUser) throw IOException("Téléchargement annulé")
                            out.write(buffer, 0, read)
                            downloadedCounter.addAndGet(read.toLong())
                            reportProgress(total)
                        }
                    }
                }
                _state.update {
                    val finalSize = destFile.length()
                    it.copy(downloadedBytes = finalSize, totalBytes = finalSize)
                }
            }
        }
    }

    private fun compareSemVer(remote: String, local: String): Int {
        val rParts = remote.split(".", "-", "_").mapNotNull { it.toIntOrNull() }
        val lParts = local.split(".", "-", "_").mapNotNull { it.toIntOrNull() }
        val maxLen = maxOf(rParts.size, lParts.size)
        for (i in 0 until maxLen) {
            val r = rParts.getOrElse(i) { 0 }
            val l = lParts.getOrElse(i) { 0 }
            if (r != l) return r.compareTo(l)
        }
        return 0
    }

    companion object {
        private const val PREFS_NAME = "afrocuisto_ota_prefs"
        private const val KEY_DOWNLOADED_RELEASE_JSON = "downloaded_release_json"
        private const val KEY_DOWNLOADED_APK_PATH = "downloaded_apk_path"
        private const val KEY_SILENT_REFUSED_VERSION = "silent_install_refused_version"

        /** True while one of Kokot's activities is started (visible). */
        @Volatile
        var isAppInForeground: Boolean = false
            private set

        /** Called once from [android.app.Application.onCreate]: tells when the user leaves or comes back. */
        fun watchAppVisibility(application: Application) {
            application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
                private var startedActivities = 0

                override fun onActivityStarted(activity: Activity) {
                    startedActivities++
                    if (!isAppInForeground) {
                        isAppInForeground = true
                        instance?.onAppForegrounded()
                    }
                }

                override fun onActivityStopped(activity: Activity) {
                    startedActivities = (startedActivities - 1).coerceAtLeast(0)
                    if (startedActivities == 0 && !activity.isChangingConfigurations) {
                        isAppInForeground = false
                        instance?.onAppBackgrounded()
                    }
                }

                override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
                override fun onActivityResumed(activity: Activity) = Unit
                override fun onActivityPaused(activity: Activity) = Unit
                override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
                override fun onActivityDestroyed(activity: Activity) = Unit
            })
        }

        @Volatile
        private var instance: OtaUpdateManager? = null

        fun getInstance(context: Context): OtaUpdateManager {
            return instance ?: synchronized(this) {
                instance ?: OtaUpdateManager(context.applicationContext).also { instance = it }
            }
        }

        fun formatBytes(bytes: Long): String {
            if (bytes <= 0L) return "0 Mo"
            val mb = bytes / (1024.0 * 1024.0)
            return if (mb >= 1.0) {
                String.format(java.util.Locale.FRANCE, "%.1f Mo", mb)
            } else {
                "${(bytes / 1024L).coerceAtLeast(1L)} Ko"
            }
        }

        fun formatSpeed(bytesPerSec: Long): String {
            if (bytesPerSec <= 0L) return "0 Ko/s"
            val mbps = bytesPerSec / (1024.0 * 1024.0)
            return if (mbps >= 1.0) {
                String.format(java.util.Locale.FRANCE, "%.1f Mo/s", mbps)
            } else {
                "${(bytesPerSec / 1024L).coerceAtLeast(1L)} Ko/s"
            }
        }
    }
}
