package nl.cmds.location

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/**
 * Beheert het Supabase JWT volledig in native code, los van de WebView/JS-laag.
 *
 * - getValidToken()  : geeft direct het token terug, of refresht proactief als
 *                      het token binnen 5 minuten verloopt (met Mutex → nooit
 *                      twee gelijktijdige refreshes → rotate-token wordt nooit
 *                      dubbel geconsumeerd).
 * - setTokens()      : slaat tokens op vanuit JS (unit_linked / token_refreshed
 *                      bridge-event) en herplant de proactieve 25-minuten timer.
 * - forceRefresh()   : wordt door LocationPoster aangeroepen na een 401.
 *
 * Race-condition fix (reproductie #2):
 *   Als Supabase `refresh_token_already_used` of HTTP 430 teruggeeft, heeft de
 *   WebView (autoRefreshToken) de race gewonnen. We wachten dan 5s zodat de
 *   WebView's `token_refreshed` bridge-event kan binnenkomen en setTokens() kan
 *   bijwerken. Daarna controleren we of het access_token veranderd is — zo ja:
 *   gebruik het nieuwe token van de WebView. Zo nee: tweede poging tellen, en
 *   pas bij twee opeenvolgende mislukkingen onAuthExpired() dispatchen.
 */
object SupabaseTokenManager {

    private const val REFRESH_URL =
        "https://txauyjkivyzgxetmadkj.supabase.co/auth/v1/token?grant_type=refresh_token"
    private const val ANON_KEY =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InR4YXV5amtpdnl6Z3hldG1hZGtqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE4NTQ4MDQsImV4cCI6MjA4NzQzMDgwNH0.PEm8ItUT-9D1PJLwBXEydKYf-cPUQdQhQdLEnkWC-hk"

    // Refresh proactief als <5 minuten resterend
    private const val SAFETY_MARGIN_MS = 5 * 60 * 1000L
    // Proactieve refresh elke 25 minuten (Supabase JWT = 60 min)
    private const val PROACTIVE_INTERVAL_MS = 25 * 60 * 1000L
    // Wachttijd bij race-condition: geeft de WebView tijd om token_refreshed te sturen
    private const val RACE_BACKOFF_MS = 5_000L

    private val mutex = Mutex()
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var proactiveJob: Job? = null

    // Teller voor opeenvolgende refresh-mislukkingen (reset bij succes / race-win)
    private var consecutiveFailures = 0

    fun setTokens(accessToken: String, refreshToken: String, expiresAtSeconds: Long) {
        LocationStore.putString("access_token", accessToken)
        LocationStore.putString("refresh_token", refreshToken)
        LocationStore.putLong("token_expires_at", expiresAtSeconds)
        consecutiveFailures = 0   // verse tokens → reset failure-teller
        scheduleProactiveRefresh()
    }

    suspend fun getValidToken(): String? = mutex.withLock {
        val token = LocationStore.getString("access_token") ?: return@withLock null
        val expiresAt = LocationStore.getLong("token_expires_at", 0L)
        val now = System.currentTimeMillis()

        // expiresAt is in unix seconds — vergelijk in ms
        return@withLock if (expiresAt > 0L && expiresAt * 1000L - now < SAFETY_MARGIN_MS) {
            refreshNow()
        } else {
            token
        }
    }

    suspend fun forceRefresh(): String? = mutex.withLock { refreshNow() }

    private suspend fun refreshNow(): String? = withContext(Dispatchers.IO) {
        val rt = LocationStore.getString("refresh_token") ?: return@withContext null
        // Snapshot van het access_token vóór de poging — gebruikt om te detecteren
        // of de WebView ondertussen een nieuw token heeft geschreven.
        val tokenSnapshot = LocationStore.getString("access_token")

        val body = JSONObject().put("refresh_token", rt).toString()
        val req = Request.Builder()
            .url(REFRESH_URL)
            .header("apikey", ANON_KEY)
            .header("Content-Type", "application/json")
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()

        return@withContext try {
            NetworkClient.http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    val bodyText = try { resp.body?.string() ?: "" } catch (e: Exception) { "" }

                    // Detecteer race-condition: WebView heeft de refresh gewonnen
                    val isRace = bodyText.contains("refresh_token_already_used") ||
                                 resp.code == 430

                    if (isRace) {
                        // Wacht op token_refreshed bridge-event van de WebView
                        // (arriveert via setTokens() in CmdsLocationModule)
                        delay(RACE_BACKOFF_MS)
                        val freshToken = LocationStore.getString("access_token")
                        if (freshToken != null && freshToken != tokenSnapshot) {
                            // WebView heeft succesvol ge-refresht — gebruik hun token
                            consecutiveFailures = 0
                            return@use freshToken
                        }
                        // Token ongewijzigd na wachten — teller ophogen
                        consecutiveFailures++
                        if (consecutiveFailures >= 2) {
                            consecutiveFailures = 0
                            clearTokens()
                            CmdsLocationEvents.emit("onAuthExpired")
                        }
                        return@use null
                    }

                    // Overige auth-fouten (400/401/403 zonder race-indicator)
                    if (resp.code in listOf(400, 401, 403)) {
                        consecutiveFailures++
                        if (consecutiveFailures >= 2) {
                            consecutiveFailures = 0
                            clearTokens()
                            CmdsLocationEvents.emit("onAuthExpired")
                        }
                    }
                    return@use null
                }

                // Succesvolle refresh
                consecutiveFailures = 0
                val json = JSONObject(resp.body!!.string())
                val newAccess = json.getString("access_token")
                val newRefresh = json.getString("refresh_token")
                val expiresIn = json.getLong("expires_in")
                val newExpiresAt = System.currentTimeMillis() / 1000L + expiresIn

                LocationStore.putString("access_token", newAccess)
                LocationStore.putString("refresh_token", newRefresh)
                LocationStore.putLong("token_expires_at", newExpiresAt)

                // Stuur volledige token-payload zodat de JS-laag AsyncStorage kan
                // bijwerken en de WebView setSession() kan aanroepen — zo stopt de
                // WebView met zelf re-refreshen (fix voor de race-condition).
                CmdsLocationEvents.emit(
                    "onSupabaseTokenRefreshed",
                    mapOf(
                        "accessToken" to newAccess,
                        "refreshToken" to newRefresh,
                        "expiresAt" to newExpiresAt,
                    ),
                )
                newAccess
            }
        } catch (e: Exception) {
            null
        }
    }

    private fun scheduleProactiveRefresh() {
        proactiveJob?.cancel()
        proactiveJob = scope.launch {
            while (isActive) {
                delay(PROACTIVE_INTERVAL_MS)
                mutex.withLock { refreshNow() }
            }
        }
    }

    fun clearTokens() {
        proactiveJob?.cancel()
        consecutiveFailures = 0
        LocationStore.remove("access_token")
        LocationStore.remove("refresh_token")
        LocationStore.remove("token_expires_at")
    }
}
