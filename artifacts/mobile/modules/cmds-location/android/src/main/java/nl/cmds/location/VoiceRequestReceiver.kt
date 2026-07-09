package nl.cmds.location

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Looper
import android.widget.Toast
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Verwerkt een tik op de "Spraak" / "URGENT" actieknoppen in de ongoing
 * GPS-notificatie — volledig zonder de app te openen (geen Activity-launch).
 *
 * Gebruikt goAsync() zodat de coroutine (netwerk-IO) kan afronden nadat
 * onReceive() zelf al is teruggekeerd; de BroadcastReceiver-instantie mag
 * anders na onReceive() door het systeem worden opgeruimd voordat de
 * asynchrone POST klaar is.
 */
class VoiceRequestReceiver : BroadcastReceiver() {

    companion object {
        const val ACTION_VOICE_REQUEST = "nl.cmds.location.ACTION_VOICE_REQUEST"
        const val ACTION_URGENT_VOICE_REQUEST = "nl.cmds.location.ACTION_URGENT_VOICE_REQUEST"

        // Voorkomt spam-aanvragen bij dubbeltikken op dezelfde of de andere knop.
        private const val COOLDOWN_MS = 4_000L
        private const val LAST_SENT_AT_KEY = "last_voice_request_sent_at"

        private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    }

    override fun onReceive(context: Context, intent: Intent) {
        val urgent = intent.action == ACTION_URGENT_VOICE_REQUEST
        val appContext = context.applicationContext
        LocationStore.init(appContext)

        val now = System.currentTimeMillis()
        val lastSentAt = LocationStore.getLong(LAST_SENT_AT_KEY, 0L)
        if (now - lastSentAt < COOLDOWN_MS) {
            toast(appContext, "Even wachten voor de volgende aanvraag")
            return
        }
        LocationStore.putLong(LAST_SENT_AT_KEY, now)

        val pendingResult = goAsync()
        scope.launch {
            try {
                when (VoiceRequestPoster.send(urgent)) {
                    VoiceRequestPoster.Result.OK ->
                        toast(appContext, if (urgent) "Urgente spraakaanvraag verstuurd" else "Spraakaanvraag verstuurd")
                    VoiceRequestPoster.Result.NOT_LINKED ->
                        toast(appContext, "Geen eenheid gekoppeld")
                    VoiceRequestPoster.Result.AUTH_FAIL, VoiceRequestPoster.Result.NETWORK_FAIL ->
                        toast(appContext, "Spraakaanvraag mislukt")
                }
            } finally {
                pendingResult.finish()
            }
        }
    }

    private fun toast(context: Context, message: String) {
        val show = { Toast.makeText(context, message, Toast.LENGTH_SHORT).show() }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            show()
        } else {
            android.os.Handler(Looper.getMainLooper()).post(show)
        }
    }
}
