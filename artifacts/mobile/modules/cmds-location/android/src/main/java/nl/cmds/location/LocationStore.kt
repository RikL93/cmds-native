package nl.cmds.location

import android.content.Context
import android.content.SharedPreferences

/**
 * Lichtgewicht SharedPreferences wrapper voor tokens, unit-config en diagnostics.
 * Tokens worden door de JS-laag via updateTokens() hier naartoe geschreven;
 * SupabaseTokenManager en LocationPoster lezen ze van hier.
 */
object LocationStore {
    private const val PREFS_NAME = "cmds_location_store"
    private var prefs: SharedPreferences? = null

    fun init(context: Context) {
        prefs = context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    fun getString(key: String): String? = prefs?.getString(key, null)
    fun putString(key: String, value: String) {
        prefs?.edit()?.putString(key, value)?.apply()
    }

    fun getLong(key: String, default: Long = 0L): Long =
        prefs?.getLong(key, default) ?: default

    fun putLong(key: String, value: Long) {
        prefs?.edit()?.putLong(key, value)?.apply()
    }

    fun remove(key: String) {
        prefs?.edit()?.remove(key)?.apply()
    }

    fun clear() {
        prefs?.edit()?.clear()?.apply()
    }
}
