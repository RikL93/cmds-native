package nl.cmds.location

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/**
 * Verstuurt een spraakaanvraag (normaal of urgent) rechtstreeks naar Supabase,
 * exact zoals de webapp doet in `UnitView.tsx` (`handleVoiceRequest`):
 *
 *   await supabase.from('unit_status_events').insert({
 *     event_id, unit_id, unit_call_sign, incident_id, kind,
 *   });
 *
 * Draait volledig los van de WebView/JS-laag zodat de notificatie-knoppen ook
 * werken zonder de app te openen. Hergebruikt hetzelfde authenticatie- en
 * retry-patroon als LocationPoster (SupabaseTokenManager + 401-refresh-retry).
 */
object VoiceRequestPoster {

    private const val REST_URL =
        "https://txauyjkivyzgxetmadkj.supabase.co/rest/v1/unit_status_events"

    enum class Result { OK, AUTH_FAIL, NOT_LINKED, NETWORK_FAIL }

    /**
     * @param urgent true → kind 'urgent_voice_request', false → kind 'voice_request'
     */
    suspend fun send(urgent: Boolean): Result = withContext(Dispatchers.IO) {
        val unitId = LocationStore.getString("unit_id")
        val eventId = LocationStore.getString("event_id")
        val callSign = LocationStore.getString("call_sign")
        if (unitId == null || eventId == null || callSign == null) {
            return@withContext Result.NOT_LINKED
        }

        val attempt = doSend(unitId, eventId, callSign, urgent)
        if (attempt != Result.AUTH_FAIL) return@withContext attempt

        // 401: token verversen en één keer opnieuw proberen, net als LocationPoster.
        SupabaseTokenManager.forceRefresh()
        delay(500L)
        doSend(unitId, eventId, callSign, urgent)
    }

    private suspend fun doSend(
        unitId: String,
        eventId: String,
        callSign: String,
        urgent: Boolean,
    ): Result {
        val token = SupabaseTokenManager.getValidToken() ?: return Result.AUTH_FAIL
        val incidentId = LocationStore.getString("current_incident_id")

        val body = JSONObject().apply {
            put("event_id", eventId)
            put("unit_id", unitId)
            put("unit_call_sign", callSign)
            put("incident_id", incidentId ?: JSONObject.NULL)
            put("kind", if (urgent) "urgent_voice_request" else "voice_request")
        }.toString()

        val request = Request.Builder()
            .url(REST_URL)
            .header("Authorization", "Bearer $token")
            .header("apikey", LocationPoster.ANON_KEY)
            .header("Content-Type", "application/json")
            .header("Prefer", "return=minimal")
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()

        return try {
            NetworkClient.http.newCall(request).execute().use { resp ->
                when {
                    resp.isSuccessful -> Result.OK
                    resp.code == 401 -> Result.AUTH_FAIL
                    else -> Result.NETWORK_FAIL
                }
            }
        } catch (e: Exception) {
            Result.NETWORK_FAIL
        }
    }
}
