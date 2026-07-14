package nl.cmds.location

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import kotlinx.coroutines.*
import okhttp3.Request
import org.json.JSONArray

/**
 * Pollt de Supabase units-tabel elke 3s op een gewijzigde current_incident_id.
 *
 * Draait volledig onafhankelijk van de WebView/JS-laag — in de serviceScope van
 * LocationTrackingService. Dit is de ENIGE bron van incident-notificaties.
 *
 * Geluidskeuze: wordt éénmalig per 60s direct uit de Supabase settings-tabel
 * gelezen (key = 'system_native_alert_sound', organization_id IS NULL). Hierdoor
 * werkt het juiste geluid ook op een verse installatie, zonder dat de WebView
 * ooit een bridge-event hoeft te hebben verstuurd.
 *
 * Detectielogica (conform CMDS-spec):
 *  - Eerste poll na service-start: sla baseline op, GEEN notificatie
 *    (voorkomt re-trigger voor al-bestaande koppeling).
 *  - Trigger bij: null → nieuw id  OF  oud id → nieuw id (re-assignment).
 *  - Ontkoppeling (any → null): update baseline, géén notificatie.
 *
 * Kanaalstrategie:
 *  Android notification channels zijn immutable na aanmaak. Per geluidsnaam
 *  wordt een apart kanaal aangemaakt ("cmds_incident_channel_<sound>"). Bij een
 *  gewijzigde geluidskeuze wordt automatisch een nieuw kanaal aangemaakt.
 */
object IncidentPoller {

    private const val TAG = "IncidentPoller"
    private const val CHANNEL_PREFIX = "cmds_incident_channel"
    private const val NOTIF_ID = 4712

    private const val REST_BASE = "https://txauyjkivyzgxetmadkj.supabase.co/rest/v1"
    private const val POLL_INTERVAL_MS = 3_000L
    private const val SOUND_CACHE_TTL_MS = 60_000L

    private val VALID_SOUNDS = setOf("cmds_alert", "cmds_siren", "cmds_chime", "cmds_radio", "cmds_pager")
    private const val DEFAULT_SOUND = "cmds_alert"

    private const val UNKNOWN = "__unknown__"

    @Volatile private var lastSeenIncidentId: String? = UNKNOWN

    // Sound cache: direct opgehaald uit Supabase settings, 60s TTL.
    // Bij start() gereset zodat een nieuwe sessie altijd vers ophaalt.
    @Volatile private var cachedSound: String = DEFAULT_SOUND
    @Volatile private var soundCachedAt: Long = 0L

    private var pollJob: Job? = null

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    fun start(context: Context, scope: CoroutineScope) {
        // Cache resetten: elke service-start (= app-resume / nieuwe login) haalt
        // de geluidskeuze opnieuw op uit Supabase.
        soundCachedAt = 0L
        createChannel(context, DEFAULT_SOUND)
        pollJob?.cancel()
        lastSeenIncidentId = UNKNOWN
        pollJob = scope.launch {
            while (isActive) {
                runCatching { poll(context) }
                delay(POLL_INTERVAL_MS)
            }
        }
    }

    fun stop() {
        pollJob?.cancel()
        pollJob = null
    }

    // ── Poll ──────────────────────────────────────────────────────────────────

    private suspend fun poll(context: Context) {
        val unitId = LocationStore.getString("unit_id") ?: return
        val token  = SupabaseTokenManager.getValidToken() ?: return

        // Result<String?>: success(null)=geen incident, success("uuid")=incident, failure=netwerkverlies
        val result = fetchCurrentIncidentId(unitId, token)
        val newIncidentId = result.getOrElse { return } // netwerkverlies → overslaan

        val previous = lastSeenIncidentId
        lastSeenIncidentId = newIncidentId

        // Cache current_incident_id native zodat de spraakaanvraag-knoppen in de
        // notificatie (VoiceRequestReceiver) hem direct kunnen meesturen zonder
        // een extra netwerk-roundtrip op het moment van indrukken.
        if (newIncidentId != null) {
            LocationStore.putString("current_incident_id", newIncidentId)
        } else {
            LocationStore.remove("current_incident_id")
        }

        // Eerste poll: baseline vastleggen, geen notificatie.
        if (previous == UNKNOWN) return

        // Nieuwe koppeling of re-assignment → notificatie.
        if (newIncidentId != null && newIncidentId != previous) {
            val details = fetchIncidentDetails(newIncidentId, token)
            val soundId = getSound(token)
            showNotification(context, details, soundId)
        }
        // Ontkoppeling (newIncidentId == null): baseline bijgewerkt, geen notificatie.
    }

    // ── Sound (gecached, 60s TTL) ─────────────────────────────────────────────

    /**
     * Geeft de huidige geluidskeuze terug uit de Supabase settings-tabel:
     *   GET /settings?select=value&organization_id=is.null&key=eq.system_native_alert_sound
     *
     * Resultaat wordt 60s gecached om extra requests per poll-cyclus te vermijden.
     * Bij netwerkverlies, lege respons of onbekende waarde: fallback 'cmds_alert'.
     */
    private suspend fun getSound(token: String): String {
        val now = System.currentTimeMillis()
        if (now - soundCachedAt < SOUND_CACHE_TTL_MS) return cachedSound

        val fetched = fetchSoundSetting(token)
        cachedSound = fetched
        soundCachedAt = now
        return fetched
    }

    private suspend fun fetchSoundSetting(token: String): String {
        val url = "$REST_BASE/settings" +
            "?select=value" +
            "&organization_id=is.null" +
            "&key=eq.system_native_alert_sound"
        val req = buildGet(url, token)
        return try {
            NetworkClient.http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return DEFAULT_SOUND
                val body = resp.body?.string() ?: return DEFAULT_SOUND
                val arr = JSONArray(body)
                if (arr.length() == 0) return DEFAULT_SOUND
                val value = arr.getJSONObject(0).optString("value", "").trim()
                if (value in VALID_SOUNDS) value else DEFAULT_SOUND
            }
        } catch (_: Exception) {
            DEFAULT_SOUND
        }
    }

    // ── Supabase REST helpers ─────────────────────────────────────────────────

    /**
     * Haalt current_incident_id op voor de huidige eenheid.
     *
     * Retourneert:
     *   Result.success(null)   — eenheid heeft geen actief incident
     *   Result.success("uuid") — eenheid is gekoppeld aan dit incident
     *   Result.failure(...)    — netwerkverlies of HTTP-fout → poll overslaan
     */
    private suspend fun fetchCurrentIncidentId(unitId: String, token: String): Result<String?> {
        val url = "$REST_BASE/units?select=current_incident_id&id=eq.$unitId"
        val req = buildGet(url, token)
        return try {
            NetworkClient.http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return Result.failure(Exception("HTTP ${resp.code}"))
                val body = resp.body?.string()
                    ?: return Result.failure(Exception("leeg antwoord"))
                val arr = JSONArray(body)
                if (arr.length() == 0) return Result.failure(Exception("lege array"))
                val row = arr.getJSONObject(0)
                if (row.isNull("current_incident_id")) Result.success(null)
                else Result.success(row.getString("current_incident_id"))
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    private data class IncidentDetails(
        val number: String?,
        val chiefComplaint: String?,
        val location: String?,
    )

    private suspend fun fetchIncidentDetails(incidentId: String, token: String): IncidentDetails {
        val url = "$REST_BASE/incidents?select=number,chief_complaint,location&id=eq.$incidentId"
        val req = buildGet(url, token)
        return try {
            NetworkClient.http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return IncidentDetails(null, null, null)
                val body = resp.body?.string()
                    ?: return IncidentDetails(null, null, null)
                val arr = JSONArray(body)
                if (arr.length() == 0) return IncidentDetails(null, null, null)
                val row = arr.getJSONObject(0)
                IncidentDetails(
                    number         = row.optString("number").takeIf         { it.isNotEmpty() },
                    chiefComplaint = row.optString("chief_complaint").takeIf { it.isNotEmpty() },
                    location       = row.optString("location").takeIf       { it.isNotEmpty() },
                )
            }
        } catch (_: Exception) {
            IncidentDetails(null, null, null)
        }
    }

    private fun buildGet(url: String, token: String): Request =
        Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $token")
            .header("apikey", LocationPoster.ANON_KEY)
            .header("Accept", "application/json")
            .get()
            .build()

    // ── Notificatie ───────────────────────────────────────────────────────────

    private fun showNotification(context: Context, details: IncidentDetails, soundId: String) {
        val title = if (details.number != null) "Nieuwe inzet \u2014 ${details.number}"
                    else "Nieuwe inzet"

        val body = buildString {
            details.chiefComplaint?.let { append(it) }
            details.location?.let {
                if (isNotEmpty()) append(" \u2014 ")
                append(it)
            }
        }.takeIf { it.isNotEmpty() } ?: "Incident toegewezen aan uw eenheid"

        val launchIntent = context.packageManager
            .getLaunchIntentForPackage(context.packageName)
            ?.apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP }
        val pendingIntent = PendingIntent.getActivity(
            context, NOTIF_ID, launchIntent ?: Intent(),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val iconRes = context.resources
            .getIdentifier("ic_notification", "drawable", context.packageName)
            .takeIf { it != 0 } ?: android.R.drawable.ic_menu_mylocation

        val channelId = createChannel(context, soundId)

        Log.i(TAG, "unit-coupled notif shown, sound=$soundId, channel=$channelId")

        val notification = NotificationCompat.Builder(context, channelId)
            .setContentTitle(title)
            .setContentText(body)
            .setSmallIcon(iconRes)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setContentIntent(pendingIntent)
            .setVibrate(longArrayOf(0, 400, 200, 400))
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build()

        try {
            NotificationManagerCompat.from(context).notify(NOTIF_ID, notification)
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS permission niet verleend — niets te doen.
        }
    }

    // ── Notification channel ──────────────────────────────────────────────────

    /**
     * Maakt een HIGH-importance kanaal aan voor de opgegeven geluidsnaam en geeft
     * het kanaal-ID terug. Per geluidsnaam een eigen kanaal zodat Android het geluid
     * correct koppelt (channels zijn immutable qua sound na aanmaak op Android 8+).
     */
    private fun createChannel(context: Context, soundName: String): String {
        val channelId = "${CHANNEL_PREFIX}_$soundName"

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return channelId

        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(channelId) != null) return channelId

        val soundUri = Uri.parse("android.resource://${context.packageName}/raw/$soundName")

        val audioAttr = AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .build()

        val channel = NotificationChannel(
            channelId,
            "CMDS Inzet-meldingen",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "Melding bij nieuwe incident-koppeling"
            setSound(soundUri, audioAttr)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 400, 200, 400)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        nm.createNotificationChannel(channel)

        return channelId
    }
}
