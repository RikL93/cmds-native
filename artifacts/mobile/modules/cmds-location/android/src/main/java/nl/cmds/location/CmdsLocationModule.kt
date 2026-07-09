package nl.cmds.location

import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import kotlinx.coroutines.runBlocking

class ServiceConfig : Record {
    @Field val callSign: String = "Eenheid"
    @Field val unitId: String = ""
    @Field val eventId: String? = null
    @Field val organizationId: String? = null
    @Field val accessToken: String = ""
    @Field val refreshToken: String = ""
    @Field val expiresAt: Double = 0.0
}

class CmdsLocationModule : Module() {

    override fun definition() = ModuleDefinition {
        Name("CmdsLocation")

        Events(
            "onLocationPosted",
            "onLocationPostError",
            "onServiceStateChanged",
            "onSupabaseTokenRefreshed",
            "onAuthExpired",
        )

        OnCreate {
            val ctx = appContext.reactContext ?: return@OnCreate
            LocationStore.init(ctx)
            // LocationPoster heeft een Context nodig om DiagnosticsHelper.snapshot()
            // mee te sturen in elk onLocationPosted/onLocationPostError event.
            LocationPoster.init(ctx)
            // Registreer de sendEvent-callback zodat Kotlin-objecten events kunnen
            // sturen naar de React Native JS-laag zonder directe module-referentie.
            CmdsLocationEvents.sendEvent = { name, payload ->
                sendEvent(name, payload)
            }
        }

        OnDestroy {
            CmdsLocationEvents.sendEvent = null
        }

        AsyncFunction("startService") { config: ServiceConfig ->
            val ctx = appContext.reactContext ?: return@AsyncFunction null

            // Debounce: als de service al draait én dezelfde unit_id heeft,
            // update alleen de tokens en skip de stop/start. Dit voorkomt de
            // cascade van drie startService()-aanroepen bij een dubbel
            // onUnitLinked-event (WebView stuurt hem soms 2-3x in 100ms).
            val aliveAt = LocationStore.getLong(LocationTrackingService.ALIVE_AT_KEY, 0L)
            val serviceAlive = aliveAt > 0L && (System.currentTimeMillis() - aliveAt) < 15_000L
            val sameUnit = LocationStore.getString("unit_id") == config.unitId

            if (serviceAlive && sameUnit) {
                // Service draait al voor deze unit — token refresh volstaat.
                SupabaseTokenManager.setTokens(
                    config.accessToken,
                    config.refreshToken,
                    config.expiresAt.toLong(),
                )
                return@AsyncFunction null
            }

            // Sla unit-config op voor LocationPoster en Watchdog
            LocationStore.putString("unit_id", config.unitId)
            LocationStore.putString("call_sign", config.callSign)
            config.eventId?.let { LocationStore.putString("event_id", it) }
            config.organizationId?.let { LocationStore.putString("organization_id", it) }

            // Zet tokens — SupabaseTokenManager plant proactieve refresh
            SupabaseTokenManager.setTokens(
                config.accessToken,
                config.refreshToken,
                config.expiresAt.toLong(),
            )

            // Start de foreground service
            val intent = Intent(ctx, LocationTrackingService::class.java)
                .putExtra("callSign", config.callSign)
            ContextCompat.startForegroundService(ctx, intent)

            // Plan de watchdog (KEEP: niet opnieuw plannen als al actief)
            LocationWatchdogWorker.schedule(ctx)
        }

        AsyncFunction("stopService") {
            val ctx = appContext.reactContext ?: return@AsyncFunction null
            // KRITIEK: wis unit_id VOOR stopService() zodat onDestroy() geen
            // WorkManager-herstart plant. ctx.stopService() is asynchroon —
            // onDestroy() kan draaien voordat de regels eronder zijn uitgevoerd.
            // Als unit_id op dat moment nog aanwezig is, ziet onDestroy() het
            // als een onverwachte kill en plant hij een restart na 15s.
            //
            // Bewaar geluidskeuze: dit is een gebruikersvoorkeur, geen sessiegegeven.
            // Clear() wist anders ook "notification_sound" waardoor IncidentPoller na
            // herstart terugvalt op cmds_alert totdat de website opnieuw showNotification aanroept.
            val savedSound = LocationStore.getString("notification_sound")
            LocationStore.clear()
            savedSound?.let { LocationStore.putString("notification_sound", it) }
            SupabaseTokenManager.clearTokens()
            LocationPoster.clear()
            LocationWatchdogWorker.cancel(ctx)
            ctx.stopService(Intent(ctx, LocationTrackingService::class.java))
        }

        AsyncFunction("isServiceRunning") {
            // ActivityManager.getRunningServices() is verouderd (API 26) en
            // geeft op OEM-toestellen vals-negatief terug voor de eigen service.
            // We gebruiken in plaats daarvan de liveness-tijdstempel die de
            // LocationTrackingService elke 5s schrijft naar SharedPreferences.
            // Als het stempel < 15s oud is, draait de service nog.
            // onDestroy() wist het stempel zodat dit correct false teruggeeft.
            val ctx = appContext.reactContext ?: return@AsyncFunction false
            LocationStore.init(ctx)
            val aliveAt = LocationStore.getLong(LocationTrackingService.ALIVE_AT_KEY, 0L)
            aliveAt > 0L && (System.currentTimeMillis() - aliveAt) < 15_000L
        }

        AsyncFunction("updateTokens") { accessToken: String, refreshToken: String, expiresAt: Double ->
            SupabaseTokenManager.setTokens(accessToken, refreshToken, expiresAt.toLong())
        }

        AsyncFunction("getQueueSize") {
            LocationPoster.getQueueSize()
        }

        /**
         * Roep aan bij elke app-resume (AppState 'active').
         *
         * Haalt een geldig token op (refresht proactief als < 5 min resterend),
         * en emitteert vervolgens onSupabaseTokenRefreshed zodat de JS-laag in
         * index.tsx de WebView direct bijwerkt via window.CMDS_NATIVE.onSupabase-
         * TokenRefreshed() + supabase.auth.setSession(). Hiermee wordt het
         * "Eenheid gekoppeld: nee" bij wake-from-Doze opgelost.
         */
        AsyncFunction("pushCurrentTokenToWebView") {
            // getValidToken() refresht proactief als token < 5 min geldig is.
            // runBlocking is hier veilig: AsyncFunction draait al op achtergrond-thread.
            val token = runBlocking { SupabaseTokenManager.getValidToken() }
                ?: return@AsyncFunction null

            val refreshToken = LocationStore.getString("refresh_token") ?: ""
            val expiresAt = LocationStore.getLong("token_expires_at", 0L)

            CmdsLocationEvents.emit(
                "onSupabaseTokenRefreshed",
                mapOf(
                    "accessToken" to token,
                    "refreshToken" to refreshToken,
                    "expiresAt" to expiresAt,
                ),
            )
        }

        /**
         * Geeft het huidige access_token terug vanuit SharedPreferences (LocationStore).
         * Gebruikt door de Expo background task als de AsyncStorage-kopie expired/null is:
         * de Kotlin SupabaseTokenManager kan het token hebben ververst terwijl het scherm
         * uit was, maar de JS event-handler kon de AsyncStorage dan niet bijwerken.
         * Dit is een read-only fallback — er wordt GEEN refresh getriggerd.
         */
        AsyncFunction("getAccessToken") {
            LocationStore.getString("access_token")
        }

        /**
         * Slaat de geluidskeuze op in LocationStore zodat IncidentPoller het juiste
         * notificatiekanaal aanmaakt bij de volgende service-start.
         * Geldige waarden: cmds_alert, cmds_siren, cmds_chime, cmds_radio, cmds_pager.
         */
        AsyncFunction("setNotificationSound") { sound: String ->
            LocationStore.putString("notification_sound", sound)
        }

        AsyncFunction("requestBatteryOptimizationExemption") {
            val ctx = appContext.reactContext ?: return@AsyncFunction null
            val pm = ctx.getSystemService(android.content.Context.POWER_SERVICE) as PowerManager
            if (!pm.isIgnoringBatteryOptimizations(ctx.packageName)) {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:${ctx.packageName}")
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                ctx.startActivity(intent)
            }
        }

        /**
         * Geeft een snapshot terug van Doze/battery/standby/manufacturer waarden.
         * Wordt door JS aangeroepen voor de hard-gate check en om elke service_state
         * log-entry te verrijken met de live Doze status.
         */
        AsyncFunction("getDiagnosticsSnapshot") {
            val ctx = appContext.reactContext ?: return@AsyncFunction emptyMap<String, Any?>()
            DiagnosticsHelper.snapshot(ctx)
        }

        /**
         * True als de app in de battery-optimalisatie whitelist zit.
         * Roundtrip-check voor de hard-gate modal: pas weghalen wanneer dit true is.
         */
        AsyncFunction("isBatteryOptimizationIgnored") {
            val ctx = appContext.reactContext ?: return@AsyncFunction false
            DiagnosticsHelper.isBatteryOptIgnored(ctx)
        }

        /**
         * Probeer in volgorde alle bekende OEM-specifieke battery-killer
         * instellingenschermen te openen, met fallback op de generieke Android
         * intent. Geeft de naam van het geopende intent terug, of null als alles faalde.
         */
        AsyncFunction("openOemBatterySettings") {
            val ctx = appContext.reactContext ?: return@AsyncFunction null
            OemIntentHelper.tryOpenOemSettings(ctx)
        }

        /**
         * Geeft OEM-info terug (manufacturer, of we hem herkennen, displayName,
         * gebruikersinstructie). Gebruikt om te bepalen of de OEM-modal getoond
         * moet worden + welke tekst.
         */
        AsyncFunction("getOemInfo") {
            val info = OemIntentHelper.getOemInfo()
            mapOf(
                "manufacturer" to info.manufacturer,
                "isRecognized" to info.isRecognized,
                "displayName" to info.displayName,
                "instructions" to info.instructions,
            )
        }
    }
}
