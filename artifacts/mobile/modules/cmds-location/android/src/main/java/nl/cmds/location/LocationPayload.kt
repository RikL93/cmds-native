package nl.cmds.location

data class LocationPayload(
    val lat: Double,
    val lng: Double,
    val accuracy: Float,
    val timestamp: Long,
    val speed: Float = 0f,
    val heading: Float = 0f,
    val altitude: Double = 0.0,
    val altitudeAccuracy: Float = 0f,
)
