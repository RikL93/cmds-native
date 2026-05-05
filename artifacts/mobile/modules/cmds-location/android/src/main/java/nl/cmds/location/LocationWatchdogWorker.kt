package nl.cmds.location

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import androidx.work.*
import java.util.concurrent.TimeUnit

/**
 * WorkManager periodic worker — draait elke 15 minuten (Android-minimum).
 *
 * Controleert:
 * 1. Is LocationTrackingService nog actief?   → nee: herstart
 * 2. Was de laatste succesvolle POST > 60s geleden? → ja: herstart
 *
 * Dit dekt het geval waarbij de service stilletjes is gestopt zonder
 * onDestroy() (bijv. OEM-kill) én het geval waarbij de service draait
 * maar geen locaties meer doorstuurt.
 */
class LocationWatchdogWorker(ctx: Context, params: WorkerParameters) :
    Worker(ctx, params) {

    override fun doWork(): Result {
        // LocationStore.init() wordt normaal door CmdsLocationModule.onCreate() gedaan,
        // maar WorkManager kan de worker starten ZONDER dat de React Native module al
        // geladen is (bijv. na system-kill van de app terwijl GPS nog actief was).
        // Hier zelf initialiseren zodat SharedPreferences altijd beschikbaar zijn.
        LocationStore.init(applicationContext)
        // Idem voor LocationPoster: zonder deze init zou diagSnapshot() in de
        // poster emptyMap() teruggeven na cold start, waardoor de eerste
        // post-events geen Doze/battery diagnostiek bevatten — precies de
        // events die we nodig hebben om Doze-kills zichtbaar te maken.
        LocationPoster.init(applicationContext)

        val unitId = LocationStore.getString("unit_id") ?: return Result.success()

        val running = isServiceRunning()
        val lastPostAt = LocationStore.getLong("last_post_at", 0L)
        val now = System.currentTimeMillis()
        // 60s drempel: heartbeat in LocationTrackingService vuurt elke 30s;
        // 60s stilte betekent 2 gemiste heartbeats → service herstarten.
        val stalePosts = lastPostAt > 0L && (now - lastPostAt) > 60_000L

        if (!running || stalePosts) {
            restartService(if (!running) "service_not_running" else "stale_posts_${(now - lastPostAt) / 1000}s")
        }

        return Result.success()
    }

    private fun isServiceRunning(): Boolean {
        // ActivityManager.getRunningServices() is verouderd (API 26) en geeft
        // op OEM-toestellen vals-negatief terug. We lezen de liveness-tijdstempel
        // die LocationTrackingService elke 5s schrijft — als die < 15s oud is,
        // draait de service nog.
        val aliveAt = LocationStore.getLong(LocationTrackingService.ALIVE_AT_KEY, 0L)
        return aliveAt > 0L && (System.currentTimeMillis() - aliveAt) < 15_000L
    }

    private fun restartService(reason: String) {
        val callSign = LocationStore.getString("call_sign") ?: "Eenheid"
        val intent = Intent(applicationContext, LocationTrackingService::class.java)
            .putExtra("callSign", callSign)
        ContextCompat.startForegroundService(applicationContext, intent)

        CmdsLocationEvents.emit(
            "onServiceStateChanged",
            mapOf("running" to true, "source" to "watchdog", "reason" to reason) +
                DiagnosticsHelper.snapshot(applicationContext),
        )
    }

    companion object {
        private const val WORK_NAME = "cmds_location_watchdog"

        fun schedule(context: Context) {
            val req = PeriodicWorkRequestBuilder<LocationWatchdogWorker>(
                15, TimeUnit.MINUTES,
            ).build()

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                req,
            )
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME)
        }
    }
}
