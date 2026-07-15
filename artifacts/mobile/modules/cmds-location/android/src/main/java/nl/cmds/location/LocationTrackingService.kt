package nl.cmds.location

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.location.Location
import android.os.*
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.*
import com.google.android.gms.location.*
import kotlinx.coroutines.*
import java.util.concurrent.TimeUnit

/**
 * Android Foreground Service met PARTIAL_WAKE_LOCK en FusedLocationProviderClient.
 *
 * - Draait onafhankelijk van de JS-runtime / WebView.
 * - START_STICKY: Android herstart de service automatisch als het systeem hem killt.
 * - WakeLock: houdt de CPU wakker tijdens locatie-delivery en HTTP POST.
 * - setMaxUpdateDelayMillis(15s): forceert levering ook bij stilstand / Doze-mode.
 *
 * Heartbeat (elke 30s):
 *   Ongeacht of de Expo background task actief is, post de Kotlin service zelf elke
 *   30 seconden de laatste bekende locatie rechtstreeks naar de edge function — exact
 *   zoals de "test een post" knop dat doet. Hiermee is GPS-doorstuur gegarandeerd ook
 *   als het scherm lang uit is en de JS-laag niet bereikbaar is.
 *
 * Interne watchdog (elke 3 min):
 *   WorkManager-minimum is 15 min, maar een GPS-gat van 11½ min is onacceptabel.
 *   Daarom draait er een coroutine in de service zelf die elke 3 minuten checkt of
 *   de laatste succesvolle POST meer dan 60s geleden was. Zo ja: FusedLocation-
 *   updates worden opnieuw geregistreerd (removeLocationUpdates + requestLocation-
 *   Updates) om de stream te resetten zonder de notificatie te onderbreken.
 */
class LocationTrackingService : Service() {

    private lateinit var fused: FusedLocationProviderClient
    private lateinit var wakeLock: PowerManager.WakeLock

    private val serviceScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var internalWatchdogJob: Job? = null
    private var heartbeatJob: Job? = null
    private var aliveHeartbeatJob: Job? = null

    // Laatste bekende locatie — bijgewerkt door locationCallback
    @Volatile
    private var lastKnownLocation: Location? = null

    companion object {
        const val NOTIF_ID = 4711
        // v2: kanaal-ID gewijzigd zodat Android een nieuw kanaal aanmaakt met
        // IMPORTANCE_DEFAULT. Het oude kanaal (cmds_location_channel) was gecached
        // met IMPORTANCE_LOW waardoor actieknoppen (Spraak/URGENT) verborgen bleven.
        const val CHANNEL_ID = "cmds_location_v2"
        // SharedPreferences sleutel voor de liveness-heartbeat.
        // isServiceRunning() in de module en worker leest deze sleutel in
        // plaats van de verouderde getRunningServices() API die op moderne
        // OEM-toestellen vals-negatief teruggeeft.
        const val ALIVE_AT_KEY = "service_alive_at"
        // Heartbeat: post elke 30s direct naar de edge function
        private const val HEARTBEAT_INTERVAL_MS = 30_000L
        // Liveness-heartbeat: schrijf elke 5s een tijdstempel naar SharedPreferences
        private const val ALIVE_HEARTBEAT_INTERVAL_MS = 5_000L
        // Interne watchdog: controleer elke 3 min (WorkManager-minimum = 15 min)
        private const val INTERNAL_WATCHDOG_INTERVAL_MS = 3 * 60 * 1000L
        // Maximale stilte voordat de stream wordt hersteld (was 90s, nu 60s)
        // De heartbeat vuurt elke 30s — 60s stilte = 2 gemiste heartbeats → ingrijpen
        private const val STALE_THRESHOLD_MS = 60_000L
    }

    override fun onCreate() {
        super.onCreate()
        fused = LocationServices.getFusedLocationProviderClient(this)
        wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CMDS::LocationLock")
    }

    /**
     * Voegt de huidige Doze/battery/standby snapshot toe aan een service-event
     * payload zodat we in de Ingest Diagnose log per event direct zien of het
     * toestel toen in Doze zat of de battery-opt vrijstelling miste.
     */
    private fun withDiagnostics(extra: Map<String, Any?>): Map<String, Any?> {
        return extra + DiagnosticsHelper.snapshot(applicationContext)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val callSign = intent?.getStringExtra("callSign") ?: "Eenheid"
        val source   = intent?.getStringExtra("source")   ?: "unknown"

        // Defensieve init — als de service door WorkManager / system-restart
        // gestart is voordat CmdsLocationModule.OnCreate liep, zorgen we dat
        // SharedPreferences én LocationPoster's context beschikbaar zijn.
        // Zonder dit blijven de diagnostiek-velden in onLocationPosted leeg.
        LocationStore.init(applicationContext)
        LocationPoster.init(applicationContext)

        createNotificationChannel()

        // KRITIEK: op Android 10+ (API 29) MOET de service-type worden meegegeven
        // aan startForeground() wanneer android:foregroundServiceType="location" in
        // het manifest staat. Zonder dit type erkent Android de service NIET als
        // location foreground service → zodra het scherm uitgaat worden locatie-
        // updates geblokkeerd door de background location restrictions.
        // Op Android 14 (API 34) gooit het systeem een InvalidForegroundServiceTypeException
        // als het type ontbreekt.
        //
        // VEILIGHEIDSNET: startForeground() met type kan een SecurityException of
        // InvalidForegroundServiceTypeException gooien als de background location
        // permission op dit exacte moment niet volledig beschikbaar is (race condition
        // bij START_STICKY herstart voordat RN geladen is, of OEM-toestel quirks).
        // Bij een exception vallen we terug op startForeground() zonder type zodat
        // de service ALTIJD een notificatie toont en nooit onverwacht crasht.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                startForeground(
                    NOTIF_ID,
                    buildNotification(callSign),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION,
                )
            } catch (e: Exception) {
                // Fallback: start zonder type — service draait dan als gewone foreground
                // service zonder location-type guarantee, maar crasht niet.
                startForeground(NOTIF_ID, buildNotification(callSign))
                CmdsLocationEvents.emit(
                    "onServiceStateChanged",
                    withDiagnostics(mapOf(
                        "running" to true,
                        "warning" to "startForeground_type_failed: ${e.message}",
                    )),
                )
            }
        } else {
            startForeground(NOTIF_ID, buildNotification(callSign))
        }

        // ── Idempotentie-check (booster-poke pad) ────────────────────────────
        // ServiceRestartReceiver roept startForegroundService() elke minuut aan.
        // Als de coroutines al actief zijn, hangen we alleen de WakeLock op en
        // keren terug — geen dubbele registratie van GPS-updates of heartbeats.
        // "Al actief" = heartbeatJob loopt én wakeLock is al in bezit.
        if (heartbeatJob?.isActive == true && wakeLock.isHeld) {
            // Service draait al — booster-poke ontvangen, niets te doen.
            return START_STICKY
        }

        // Timeout van 4 uur: als de service crasht zonder onDestroy() (OOM-kill,
        // crash in coroutine) wordt de WakeLock automatisch vrijgegeven. Zo blijft
        // de CPU niet permanent wakker bij een onverwachte service-crash.
        // START_STICKY herstart de service daarna automatisch en pakt een nieuwe WakeLock.
        if (!wakeLock.isHeld) wakeLock.acquire(4 * 60 * 60 * 1000L)
        startLocationUpdates()
        startHeartbeat()
        startInternalWatchdog()
        startAliveHeartbeat()
        IncidentPoller.start(this, serviceScope)
        // AlarmManager-booster: poke de service elke minuut via startForegroundService().
        // Als hij al draait → idempotent no-op hierboven. Als hij dood was → herstart.
        ServiceRestartReceiver.schedule(this)

        CmdsLocationEvents.emit(
            "onServiceStateChanged",
            withDiagnostics(mapOf("running" to true, "source" to source)),
        )
        return START_STICKY
    }

    override fun onDestroy() {
        IncidentPoller.stop()
        aliveHeartbeatJob?.cancel()
        heartbeatJob?.cancel()
        internalWatchdogJob?.cancel()
        // Wis de liveness-tijdstempel zodat isServiceRunning() onmiddellijk
        // false teruggeeft nadat de service gestopt is.
        LocationStore.remove(ALIVE_AT_KEY)
        serviceScope.cancel()
        if (::wakeLock.isInitialized && wakeLock.isHeld) wakeLock.release()
        if (::fused.isInitialized) fused.removeLocationUpdates(locationCallback)
        CmdsLocationEvents.emit(
            "onServiceStateChanged",
            withDiagnostics(mapOf("running" to false, "source" to "onDestroy")),
        )

        // Snelle herstart: als de service wordt gekilled (door OEM, Android Doze,
        // of lage geheugendruk) plan dan een OneTimeWorkRequest in met 15s vertraging.
        // Dit is veel sneller dan de periodieke WorkManager-watchdog (15 min minimum).
        // START_STICKY herstart de service al via Android, maar OEM's (Samsung, Xiaomi)
        // negeren START_STICKY soms — de OneTimeWorkRequest is een tweede vangnet.
        val unitId = LocationStore.getString("unit_id")
        if (unitId != null) {
            try {
                val req = OneTimeWorkRequestBuilder<LocationWatchdogWorker>()
                    .setInitialDelay(15, TimeUnit.SECONDS)
                    .build()
                WorkManager.getInstance(applicationContext).enqueue(req)
            } catch (_: Exception) {
                // WorkManager niet beschikbaar — geen probleem, START_STICKY vangt dit op.
            }
        }

        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /**
     * Liveness-heartbeat: schrijft elke 5s System.currentTimeMillis() naar
     * SharedPreferences onder de sleutel ALIVE_AT_KEY.
     *
     * Waarom: ActivityManager.getRunningServices() is verouderd (API 26) en
     * geeft op moderne OEM-toestellen (Samsung, Xiaomi, Oppo) vals-negatief
     * terug — de service draait, maar getRunningServices() zegt van niet.
     * Dit veroorzaakte een eindeloze restart-lus: app detecteert service als
     * dood → herstart → detecteert opnieuw als dood → etc.
     *
     * CmdsLocationModule.isServiceRunning() en LocationWatchdogWorker.isServiceRunning()
     * lezen nu ALIVE_AT_KEY en geven true terug als het stempel < 15s oud is.
     * onDestroy() wist het stempel zodat de check direct false teruggeeft.
     */
    private fun startAliveHeartbeat() {
        aliveHeartbeatJob?.cancel()
        // Zet direct bij start zodat isServiceRunning() meteen true is.
        LocationStore.putLong(ALIVE_AT_KEY, System.currentTimeMillis())
        aliveHeartbeatJob = serviceScope.launch {
            while (isActive) {
                delay(ALIVE_HEARTBEAT_INTERVAL_MS)
                LocationStore.putLong(ALIVE_AT_KEY, System.currentTimeMillis())
            }
        }
    }

    private fun startLocationUpdates() {
        val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 10_000L)
            .setMinUpdateIntervalMillis(5_000L)
            // KRITIEK: forceert levering ook bij stilstand / diepe Doze-mode
            .setMaxUpdateDelayMillis(15_000L)
            .setWaitForAccurateLocation(false)
            .build()

        try {
            fused.requestLocationUpdates(req, locationCallback, Looper.getMainLooper())
        } catch (e: SecurityException) {
            CmdsLocationEvents.emit(
                "onServiceStateChanged",
                withDiagnostics(mapOf("running" to false, "error" to "missing_permission")),
            )
            stopSelf()
        }
    }

    /**
     * Heartbeat: post elke 30s de laatste bekende locatie direct naar de edge function.
     *
     * Dit is het automatische equivalent van de "test een post" knop: het gebruikt
     * altijd het verse token uit SupabaseTokenManager (SharedPreferences), bypast de
     * Expo background task volledig, en werkt ongeacht de status van de JS-laag.
     * Bij netwerkverlies wordt de post stil geskipt — de volgende heartbeat pakt het op.
     */
    private fun startHeartbeat() {
        heartbeatJob?.cancel()
        heartbeatJob = serviceScope.launch {
            // Wacht 10s bij start zodat de eerste GPS-fix beschikbaar is
            delay(10_000L)
            while (isActive) {
                // Her-post de notificatie via notify() zodat die terugkomt
                // nadat de gebruiker hem heeft weggeswiped (Android 13/14).
                // startForeground() updatet alleen de gebonden FGS-notificatie
                // intern maar plaatst hem NIET terug in de notificatiebalk na
                // dismiss. NotificationManagerCompat.notify() doet dat wel.
                val cs = LocationStore.getString("call_sign") ?: "Eenheid"
                val notif = buildNotification(cs)
                startForeground(NOTIF_ID, notif)            // FGS-binding bijhouden
                NotificationManagerCompat.from(this@LocationTrackingService)
                    .notify(NOTIF_ID, notif)                // opnieuw in balk plaatsen
                postHeartbeat()
                delay(HEARTBEAT_INTERVAL_MS)
            }
        }
    }

    private suspend fun postHeartbeat() {
        val loc = lastKnownLocation ?: return
        val unitId = LocationStore.getString("unit_id") ?: return

        val payload = LocationPayload(
            lat = loc.latitude,
            lng = loc.longitude,
            accuracy = loc.accuracy,
            timestamp = loc.time,
            speed = if (loc.hasSpeed()) loc.speed else 0f,
            heading = if (loc.hasBearing()) loc.bearing else 0f,
            altitude = if (loc.hasAltitude()) loc.altitude else 0.0,
            altitudeAccuracy = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy())
                loc.verticalAccuracyMeters else 0f,
        )

        val status = LocationPoster.postDirect(payload, "android-heartbeat")
        if (status != null && status >= 200 && status < 300) {
            // last_post_at al bijgewerkt door postDirect()
        }
        // Bij null (netwerk) of 4xx/5xx: stil skippen, volgende heartbeat pakt het op.
        // 401 triggert forceRefresh() in postDirect() — token is vers bij de volgende beat.
    }

    /**
     * Interne watchdog: elke 3 minuten checken of de GPS-stream nog leeft.
     * Als de laatste POST meer dan 60s geleden is → stream resetten.
     * Dit vangt het geval op waarbij FusedLocationProvider stilletjes stopt
     * zonder dat de service gestopt wordt (Doze / Android Automotive quirks).
     *
     * 60s drempel: heartbeat vuurt elke 30s — 60s = 2 gemiste heartbeats → ingrijpen.
     */
    private fun startInternalWatchdog() {
        internalWatchdogJob?.cancel()
        internalWatchdogJob = serviceScope.launch {
            while (isActive) {
                delay(INTERNAL_WATCHDOG_INTERVAL_MS)
                val lastPostAt = LocationStore.getLong("last_post_at", 0L)
                val now = System.currentTimeMillis()
                if (lastPostAt > 0L && (now - lastPostAt) > STALE_THRESHOLD_MS) {
                    val staleSec = (now - lastPostAt) / 1000
                    // Stream resetten: remove + re-request
                    fused.removeLocationUpdates(locationCallback)
                    startLocationUpdates()
                    CmdsLocationEvents.emit(
                        "onServiceStateChanged",
                        withDiagnostics(mapOf(
                            "running" to true,
                            "source" to "internal_watchdog",
                            "staleSec" to staleSec,
                        )),
                    )
                }
            }
        }
    }

    private val locationCallback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            result.locations.forEach { loc ->
                // Bewaar meest recente locatie voor de heartbeat
                lastKnownLocation = loc

                LocationPoster.enqueue(
                    LocationPayload(
                        lat = loc.latitude,
                        lng = loc.longitude,
                        accuracy = loc.accuracy,
                        timestamp = loc.time,
                        speed = if (loc.hasSpeed()) loc.speed else 0f,
                        heading = if (loc.hasBearing()) loc.bearing else 0f,
                        altitude = if (loc.hasAltitude()) loc.altitude else 0.0,
                        altitudeAccuracy = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy())
                            loc.verticalAccuracyMeters else 0f,
                    )
                )
            }
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "CMDS GPS Tracking",
                // IMPORTANCE_DEFAULT i.p.v. LOW: LOW verbergt actieknoppen ("Spraak"/"URGENT")
                // op Samsung One UI zelfs in de uitgevouwen weergave. DEFAULT toont ze wel.
                // Geluid wordt expliciet uitgeschakeld zodat de persistente GPS-melding stil blijft.
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                setSound(null, null)
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(channel)
        }
    }

    private fun buildNotification(callSign: String): Notification {
        val iconRes = resources
            .getIdentifier("ic_notification", "drawable", packageName)
            .takeIf { it != 0 } ?: android.R.drawable.ic_menu_mylocation

        // Exacte kleuren van de webapp-knoppen zijn niet mogelijk op Android
        // notificatie-actieknoppen (OS-beperking) — gebruik in plaats daarvan
        // een grijs microfoon-icoon voor "Spraak" en een rood waarschuwings-
        // icoon voor "URGENT" als visuele vervanging.
        val voiceIconRes = R.drawable.ic_voice_request
        val urgentIconRes = R.drawable.ic_voice_urgent

        // Tik op de melding opent de app (brengt bestaande instantie naar voren).
        val launchIntent = packageManager
            .getLaunchIntentForPackage(packageName)
            ?.apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP }
        val pendingIntent = PendingIntent.getActivity(
            this, 0, launchIntent ?: Intent(),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        // Spraakaanvraag-knoppen: sturen een broadcast naar VoiceRequestReceiver
        // zodat de aanvraag rechtstreeks native wordt verstuurd, zonder de app
        // te openen. Teksten zijn identiek aan de webapp ("Spraak" / "URGENT").
        val voicePendingIntent = PendingIntent.getBroadcast(
            this,
            5001,
            Intent(this, VoiceRequestReceiver::class.java)
                .setAction(VoiceRequestReceiver.ACTION_VOICE_REQUEST),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val urgentVoicePendingIntent = PendingIntent.getBroadcast(
            this,
            5002,
            Intent(this, VoiceRequestReceiver::class.java)
                .setAction(VoiceRequestReceiver.ACTION_URGENT_VOICE_REQUEST),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            // Titel bewust anders dan de Expo-locatieservice ("CMDS — $callSign actief")
            // zodat de gebruiker de twee notificaties in de Samsung-groep uit elkaar kan houden.
            .setContentTitle("CMDS GPS \u25cf $callSign")
            .setContentText("Locatie actief \u2022 Spraak / URGENT beschikbaar")
            .setSmallIcon(iconRes)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            // BigTextStyle met een LANGERE tekst dan contentText: Samsung One UI toont het
            // expand-pijltje alleen als er uitbreidbare inhoud is. Als bigText == contentText
            // beschouwt Samsung de notificatie als "compact" en verbergt het pijltje en de knoppen.
            .setStyle(NotificationCompat.BigTextStyle()
                .setBigContentTitle("CMDS GPS \u25cf $callSign")
                .bigText(
                    "GPS-locatie actief en wordt doorgestuurd naar de meldkamer.\n" +
                    "Tik op \u25bc om Spraak of URGENT te versturen."
                ))
            .setContentIntent(pendingIntent)
            .addAction(NotificationCompat.Action(voiceIconRes, "Spraak", voicePendingIntent))
            .addAction(NotificationCompat.Action(urgentIconRes, "URGENT", urgentVoicePendingIntent))
            .build()
    }
}
