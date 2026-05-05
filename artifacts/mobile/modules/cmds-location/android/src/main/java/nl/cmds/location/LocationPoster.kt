package nl.cmds.location

import android.content.Context
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.*

/**
 * Queue + exponential-backoff poster.
 *
 * - enqueue()    : voegt een locatie toe; als de queue vol is (max 200) wordt het
 *                  oudste item verwijderd (FIFO drop). Triggert flush() asynchroon.
 * - flush()      : probeert alle items in de queue te POSTen. Bij netwerkverlies:
 *                  exponential backoff (5s → 60s) en een vertraagde herpoging.
 *                  Bij 401: forceRefresh() en 2s wachten, daarna retry in de loop.
 * - postDirect() : directe POST zonder queue — gebruikt door de heartbeat.
 *
 * Veldnamen zijn identiek aan JS buildPayload() en de edge-function contract:
 *   latitude, longitude, accuracy, altitude, altitude_accuracy,
 *   speed, heading, recorded_at, timestamp, unit_id, source
 */
object LocationPoster {

    private const val MAX_QUEUE = 200
    internal const val INGEST_URL =
        "https://txauyjkivyzgxetmadkj.supabase.co/functions/v1/ingest-location"
    internal const val ANON_KEY =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InR4YXV5amtpdnl6Z3hldG1hZGtqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE4NTQ4MDQsImV4cCI6MjA4NzQzMDgwNH0.PEm8ItUT-9D1PJLwBXEydKYf-cPUQdQhQdLEnkWC-hk"

    private val queue = ArrayDeque<LocationPayload>()
    private val flushMutex = Mutex()
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var backoffMs = 5_000L

    // Application context — wordt bij CmdsLocationModule.OnCreate geïnjecteerd zodat
    // we DiagnosticsHelper.snapshot() kunnen aanroepen en de Doze/battery status
    // mee kunnen sturen in elk onLocationPosted / onLocationPostError event.
    @Volatile
    private var appContext: Context? = null

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    private fun diagSnapshot(): Map<String, Any?> {
        val ctx = appContext ?: return emptyMap()
        return DiagnosticsHelper.snapshot(ctx)
    }

    // ThreadLocal omdat SimpleDateFormat niet thread-safe is en flush() op Dispatchers.IO
    // (meerdere threads) kan draaien.
    //
    // LET OP: ThreadLocal.withInitial() is Java 8 en pas beschikbaar op Android API 26+.
    // Wij ondersteunen minSdkVersion 24 (Android 7.x) — gebruik dus de klassieke
    // subclass-syntax die op alle API levels werkt.
    private val isoFmt = object : ThreadLocal<SimpleDateFormat>() {
        override fun initialValue() = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
    }

    fun enqueue(payload: LocationPayload) {
        synchronized(queue) {
            if (queue.size >= MAX_QUEUE) queue.removeFirst()
            queue.addLast(payload)
        }
        scope.launch { flush() }
    }

    private suspend fun flush() {
        if (!flushMutex.tryLock()) return
        // Vlag: bijhouden of DEZE coroutine de mutex al heeft vrijgegeven.
        // Nodig voor het NETWORK_FAIL-pad: daar unlockten we vroeg, en de
        // finally-block mag dan niet nóg een keer unlocken — dat zou de mutex
        // kunnen vrijgeven die inmiddels door een andere coroutine is vergrendeld.
        var released = false
        try {
            while (true) {
                val payload = synchronized(queue) { queue.firstOrNull() } ?: break

                when (doPost(payload, "android-native")) {
                    PostResult.OK -> {
                        synchronized(queue) { if (queue.isNotEmpty()) queue.removeFirst() }
                        backoffMs = 5_000L
                        LocationStore.putLong("last_post_at", System.currentTimeMillis())
                        CmdsLocationEvents.emit(
                            "onLocationPosted",
                            mapOf("status" to 200, "queueSize" to synchronized(queue) { queue.size }) +
                                diagSnapshot(),
                        )
                    }

                    PostResult.AUTH_FAIL -> {
                        CmdsLocationEvents.emit(
                            "onLocationPostError",
                            mapOf("status" to 401, "willRetry" to true) + diagSnapshot(),
                        )
                        delay(2_000L)
                        // Doorloop de lus — token is ververst door forceRefresh() in doPost()
                    }

                    PostResult.NETWORK_FAIL -> {
                        val retryAfter = backoffMs
                        backoffMs = (backoffMs * 2).coerceAtMost(60_000L)
                        CmdsLocationEvents.emit(
                            "onLocationPostError",
                            mapOf("status" to 0, "message" to "network", "willRetry" to true) +
                                diagSnapshot(),
                        )
                        // Geef de mutex vrij vóór de backoff-delay zodat enqueue()
                        // een nieuwe flush() kan starten als er een locatie binnenkomt
                        // tijdens de wachttijd. released=true zorgt dat de finally-block
                        // de mutex NIET nogmaals vrijgeeft.
                        released = true
                        flushMutex.unlock()
                        delay(retryAfter)
                        scope.launch { flush() }
                        return
                    }
                }
            }
        } finally {
            if (!released) flushMutex.unlock()
        }
    }

    /**
     * Direct POST zonder queue — gebruikt door de heartbeat in LocationTrackingService.
     * Geeft de HTTP-statuscode terug, of null bij netwerkverlies.
     * Bij 401 wordt forceRefresh() aangeroepen zodat de volgende heartbeat slaagt.
     */
    suspend fun postDirect(payload: LocationPayload, source: String): Int? =
        withContext(Dispatchers.IO) {
            val token = SupabaseTokenManager.getValidToken() ?: return@withContext null
            val unitId = LocationStore.getString("unit_id") ?: return@withContext null
            val bodyJson = buildJson(payload, unitId, source)

            return@withContext try {
                NetworkClient.http.newCall(buildRequest(bodyJson, token)).execute().use { resp ->
                    if (resp.isSuccessful) {
                        LocationStore.putLong("last_post_at", System.currentTimeMillis())
                        CmdsLocationEvents.emit(
                            "onLocationPosted",
                            mapOf("status" to resp.code, "source" to source) + diagSnapshot(),
                        )
                    } else if (resp.code == 401) {
                        SupabaseTokenManager.forceRefresh()
                    }
                    resp.code
                }
            } catch (e: Exception) {
                null
            }
        }

    // ── Privé queue-poster ─────────────────────────────────────────────────

    private suspend fun doPost(payload: LocationPayload, source: String): PostResult =
        withContext(Dispatchers.IO) {
            val token = SupabaseTokenManager.getValidToken()
                ?: return@withContext PostResult.AUTH_FAIL

            val unitId = LocationStore.getString("unit_id")
                ?: return@withContext PostResult.AUTH_FAIL

            val bodyJson = buildJson(payload, unitId, source)

            return@withContext try {
                NetworkClient.http.newCall(buildRequest(bodyJson, token)).execute().use { resp ->
                    when {
                        resp.isSuccessful -> PostResult.OK
                        resp.code == 401 -> {
                            SupabaseTokenManager.forceRefresh()
                            PostResult.AUTH_FAIL
                        }
                        else -> PostResult.NETWORK_FAIL
                    }
                }
            } catch (e: Exception) {
                PostResult.NETWORK_FAIL
            }
        }

    // ── Gedeelde bouw-helpers ───────────────────────────────────────────────

    private fun buildJson(payload: LocationPayload, unitId: String, source: String): String {
        val eventId = LocationStore.getString("event_id")
        val orgId = LocationStore.getString("organization_id")
        val recordedAt = isoFmt.get()!!.format(Date(payload.timestamp))

        return JSONObject().apply {
            put("unit_id", unitId)
            eventId?.let { put("event_id", it) }
            orgId?.let { put("organization_id", it) }
            // Veldnamen identiek aan JS buildPayload() + edge-function contract
            put("latitude", payload.lat)
            put("longitude", payload.lng)
            // NaN/Infinity → JSON null (JSONObject.put would otherwise throw).
            putNumericOrNull("accuracy", payload.accuracy.toDouble())
            putNumericOrNull("altitude", payload.altitude)
            putNumericOrNull("altitude_accuracy", payload.altitudeAccuracy.toDouble())
            putNumericOrNull("speed", payload.speed.toDouble())
            putNumericOrNull("heading", payload.heading.toDouble())
            put("recorded_at", recordedAt)
            put("timestamp", payload.timestamp)
            put("source", source)
        }.toString()
    }

    /**
     * Veilig een numerieke waarde in een JSONObject zetten. Als de waarde NaN of
     * Infinite is, schrijven we JSON null in plaats van te crashen op
     * `JSONException: Forbidden numeric value`.
     */
    private fun JSONObject.putNumericOrNull(key: String, value: Double) {
        if (value.isNaN() || value.isInfinite()) {
            put(key, JSONObject.NULL)
        } else {
            put(key, value)
        }
    }

    private fun buildRequest(bodyJson: String, token: String): Request =
        Request.Builder()
            .url(INGEST_URL)
            .header("Authorization", "Bearer $token")
            .header("apikey", ANON_KEY)
            .header("Content-Type", "application/json")
            .post(bodyJson.toRequestBody("application/json".toMediaType()))
            .build()

    fun getQueueSize(): Int = synchronized(queue) { queue.size }

    fun clear() = synchronized(queue) { queue.clear() }

    private enum class PostResult { OK, AUTH_FAIL, NETWORK_FAIL }
}
