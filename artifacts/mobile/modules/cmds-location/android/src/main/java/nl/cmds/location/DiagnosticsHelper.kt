package nl.cmds.location

import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.Build
import android.os.PowerManager

/**
 * Centrale helper die per snapshot de Doze/battery-optimalisatie status,
 * de App Standby Bucket en device-info teruggeeft als een Map<String, Any?>.
 *
 * Wordt door LocationTrackingService en LocationPoster aangeroepen zodat elke
 * service_state en post_response event in de Ingest Diagnose log direct laat
 * zien waarom de service stopte of waarom een POST hangt.
 *
 * Waarden:
 *   dozeMode            - true als het toestel op DIT moment in Doze is.
 *                         Tijdens Doze worden netwerksockets bevroren — een
 *                         hangende POST van >60s is hier het bewijs van.
 *   batteryOptIgnored   - true als de app in de battery-opt whitelist zit.
 *                         False = Android mag de service na ~1 min killen.
 *   standbyBucket       - 10/20/30/40/50 (active/working/frequent/rare/restricted)
 *                         Hoger nummer = strakkere restricties. Pas vanaf API 28.
 *   manufacturer/model  - voor OEM-specifieke killer-detectie
 *                         (Samsung "Sleeping apps", Xiaomi MIUI, Huawei EMUI).
 *   sdkInt              - Android API level voor versie-conditional logic JS-side.
 *
 * NB: alle calls zijn null-safe en defensief — als een SystemService faalt
 * (bijv. Robolectric tests, exotic OEMs) krijgen we gewoon null-waarden i.p.v.
 * een crash die de service zou stoppen.
 */
object DiagnosticsHelper {

    fun snapshot(context: Context): Map<String, Any?> {
        val ctx = context.applicationContext
        return mapOf(
            "dozeMode" to isDozeActive(ctx),
            "batteryOptIgnored" to isBatteryOptIgnored(ctx),
            "standbyBucket" to getStandbyBucket(ctx),
            "standbyBucketLabel" to standbyBucketLabel(getStandbyBucket(ctx)),
            "manufacturer" to (Build.MANUFACTURER ?: "unknown"),
            "model" to (Build.MODEL ?: "unknown"),
            "sdkInt" to Build.VERSION.SDK_INT,
        )
    }

    fun isDozeActive(context: Context): Boolean {
        return try {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            // isDeviceIdleMode bestaat sinds API 23 (Marshmallow).
            // We targeten minSdk 24 dus deze is altijd beschikbaar.
            pm?.isDeviceIdleMode ?: false
        } catch (e: Exception) {
            false
        }
    }

    fun isBatteryOptIgnored(context: Context): Boolean {
        return try {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isIgnoringBatteryOptimizations(context.packageName) ?: false
        } catch (e: Exception) {
            false
        }
    }

    /**
     * App Standby Bucket — Android 28+ (Pie). Op oudere versies geven we -1.
     * Buckets:
     *   10 = ACTIVE
     *   20 = WORKING_SET
     *   30 = FREQUENT
     *   40 = RARE
     *   45 = RESTRICTED (Android 12+)
     *   50 = NEVER
     */
    fun getStandbyBucket(context: Context): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return -1
        return try {
            val usm = context.getSystemService(Context.USAGE_STATS_SERVICE)
                as? UsageStatsManager ?: return -1
            usm.appStandbyBucket
        } catch (e: Exception) {
            -1
        }
    }

    private fun standbyBucketLabel(bucket: Int): String = when (bucket) {
        10 -> "ACTIVE"
        20 -> "WORKING_SET"
        30 -> "FREQUENT"
        40 -> "RARE"
        45 -> "RESTRICTED"
        50 -> "NEVER"
        -1 -> "n/a"
        else -> "bucket_$bucket"
    }
}
