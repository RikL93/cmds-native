package nl.cmds.location

/**
 * Globale event-emitter singleton.
 * CmdsLocationModule registreert de sendEvent-callback bij OnCreate.
 * LocationTrackingService, LocationPoster en SupabaseTokenManager roepen
 * CmdsLocationEvents.emit() aan om events naar de React Native JS-laag te sturen.
 */
object CmdsLocationEvents {
    var sendEvent: ((name: String, payload: Map<String, Any?>) -> Unit)? = null

    fun emit(name: String, payload: Map<String, Any?> = emptyMap()) {
        sendEvent?.invoke(name, payload)
    }
}
