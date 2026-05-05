package nl.cmds.location

import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * Gedeelde OkHttpClient singleton.
 * LocationPoster, SupabaseTokenManager en LocationTrackingService delen
 * dezelfde connection-pool en thread-pool, wat resource-leaks voorkomt
 * bij herstart van de service en het aantal open sockets beperkt.
 */
object NetworkClient {
    val http: OkHttpClient = OkHttpClient.Builder()
        .callTimeout(15, TimeUnit.SECONDS)
        .build()
}
