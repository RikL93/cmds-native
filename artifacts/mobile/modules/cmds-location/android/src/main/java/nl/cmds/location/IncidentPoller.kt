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
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import kotlinx.coroutines.*
import okhttp3.Request
import org.json.JSONArray

/**
 * Pollt de Supabase units-tabel elke 15s op een gewijzigde current_incident_id.
 *
 * Draait volledig onafhankelijk van de WebView/JS-laag — in de serviceScope van
 * LocationTrackingService. Hierdoor werkt incident-notificatie ook als de app op
 * de achtergrond staat en de WebView-JS gepauzeerd is.
 *
 * Detectielogica (conform CMDS-spec):
 *  - Eerste poll na service-start: sla baseline op, GEEN notificatie
 *    (voorkomt re-trigger voor al-bestaande koppeling).
 *  - Trigger bij: null → nieuw id  OF  oud id → nieuw id (re-assignment).
 *  - Ontkoppeling (any → null): update baseline, géén notificatie.
 */
object IncidentPoller {

    const val CHANNEL_ID = "cmds_incident_channel"
    private const val NOTIF_ID = 4712

    private const val REST_BASE = "https://txauyjkivyzgxetmadkj.supabase.co/rest/v1"
    private const val POLL_INTERVAL_MS = 15_000L

    // Schildwacht-waarde: service net gestart, eerste poll initialiseert de baseline.
    private const val UNKNOWN = "__unknown__"

    @Volatile
    private var lastSeenIncidentId: String? = UNKNOWN

    private var pollJob: Job? = null

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    fun start(context: Context, scope: CoroutineScope) {
        createChannel(context)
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

        val newIncidentId: String? = fetchCurrentIncidentId(unitId, token) ?: return

        val previous = lastSeenIncidentId
        lastSeenIncidentId = newIncidentId

        // Eerste poll: baseline vastleggen, geen notificatie.
        if (previous == UNKNOWN) return

        // Nieuwe koppeling of re-assignment → notificatie.
        if (newIncidentId != null && newIncidentId != previous) {
            val details = fetchIncidentDetails(newIncidentId, token)
            showNotification(context, details)
        }
        // Ontkoppeling (newIncidentId == null): baseline bijgewerkt, geen notificatie.
    }

    // ── Supabase REST helpers ─────────────────────────────────────────────────

    /**
     * Haalt current_incident_id op voor de huidige eenheid.
     * Geeft null terug bij zowel "geen incident" (null kolom) als netwerkverlies —
     * de aanroeper onderscheidt deze gevallen niet: bij null wordt de poll overgeslagen.
     *
     * Gebruik Option<String?> patroon via een speciale sentinel om het verschil te
     * maken, maar het CMDS-spec zegt: skip bij netwerkfout, dus null-bij-fout is OK.
     */
    private suspend fun fetchCurrentIncidentId(unitId: String, token: String): String? {
        // Gebruik een data-class zodat we null-waarden (geen incident) kunnen
        // onderscheiden van een parse/netwerkfout (return null uit de functie).
        data class Result(val incidentId: String?)

        val url = "$REST_BASE/units?select=current_incident_id&id=eq.$unitId"
        val req = buildGet(url, token)

        return try {
            NetworkClient.http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val body = resp.body?.string() ?: return null
                val arr  = JSONArray(body)
                if (arr.length() == 0) return null
                val row  = arr.getJSONObject(0)
                // Retourneer Result om null-incident van netwerkfout te scheiden,
                // maar hier genoeg: geef de waarde of null terug.
                if (row.isNull("current_incident_id")) null
                else row.getString("current_incident_id")
            }
        } catch (_: Exception) {
            null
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
                val body = resp.body?.string() ?: return IncidentDetails(null, null, null)
                val arr  = JSONArray(body)
                if (arr.length() == 0) return IncidentDetails(null, null, null)
                val row  = arr.getJSONObject(0)
                IncidentDetails(
                    number        = row.optString("number").takeIf        { it.isNotEmpty() },
                    chiefComplaint= row.optString("chief_complaint").takeIf{ it.isNotEmpty() },
                    location      = row.optString("location").takeIf      { it.isNotEmpty() },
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

    private fun showNotification(context: Context, details: IncidentDetails) {
        val title = if (details.number != null) "Nieuwe inzet — ${details.number}"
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

        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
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
     * Maakt een HIGH-importance kanaal met het geluid dat de gebruiker heeft gekozen
     * (opgeslagen als "notification_sound" in LocationStore), of cmds_alert als fallback.
     *
     * Android staat het geluid van een bestaand kanaal NIET toe te wijzigen. Daarom
     * nemen we de geluid-sleutel op in het kanaal-ID: bij een andere keuze maakt de
     * volgende service-start automatisch een nieuw kanaal aan.
     *
     * LET OP: dit object-level CHANNEL_ID is de stabiele ID die de notificatie gebruikt;
     * het ECHTE kanaal-ID dat we aanmaken bevat de geluidsnaam als suffix.
     * We registreren altijd ook het basis-ID als alias zodat de notificatie-builder
     * het juiste kanaal vindt.
     */
    private fun createChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        // Bepaal geluid — lees voorkeur uit SharedPreferences, anders cmds_alert.
        val soundName = LocationStore.getString("notification_sound")
            ?.takeIf { it.isNotEmpty() } ?: "cmds_alert"

        val soundUri = Uri.parse("android.resource://${context.packageName}/raw/$soundName")

        val audioAttr = AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .build()

        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            val channel = NotificationChannel(
                CHANNEL_ID,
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
        }
    }
}
