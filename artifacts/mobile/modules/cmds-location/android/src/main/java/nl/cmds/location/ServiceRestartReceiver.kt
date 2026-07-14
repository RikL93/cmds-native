package nl.cmds.location

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * BroadcastReceiver die elke 2 minuten via AlarmManager.setExactAndAllowWhileIdle()
 * controleert of LocationTrackingService nog actief is, en hem herstart als dat niet zo is.
 *
 * Waarom AlarmManager en niet alleen WorkManager?
 *  WorkManager heeft een minimum interval van 15 minuten. Een GPS-gat van 13+ minuten
 *  is onacceptabel voor dispatching. setExactAndAllowWhileIdle() vuurt ook in Doze-mode
 *  en op Samsung One UI, waar START_STICKY en onDestroy()-OneTimeWorkRequests soms
 *  worden genegeerd of vertraagd na een OEM-kill.
 *
 * Levenscyclus:
 *  - Schedule() wordt aangeroepen vanuit LocationTrackingService.onStartCommand().
 *  - Elke ontvangst herplant de volgende check (ketting van enkelvoudige alarmen).
 *  - Cancel() wordt aangeroepen als de gebruiker ontkoppelt (unit_id verwijderd).
 *  - Als unit_id null is bij ontvangst: stille return, geen herplanning.
 */
class ServiceRestartReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        LocationStore.init(context)
        LocationPoster.init(context)

        // Geen actieve eenheid → geen service nodig, alarm niet herplannen.
        val unitId = LocationStore.getString("unit_id") ?: return

        val aliveAt = LocationStore.getLong(LocationTrackingService.ALIVE_AT_KEY, 0L)
        val isAlive = aliveAt > 0L &&
            (System.currentTimeMillis() - aliveAt) < 15_000L

        if (!isAlive) {
            val callSign = LocationStore.getString("call_sign") ?: "Eenheid"
            val startIntent = Intent(context, LocationTrackingService::class.java)
                .putExtra("callSign", callSign)
            ContextCompat.startForegroundService(context, startIntent)
        }

        // Volgende check inplannen (ketting: elk alarm herplant zichzelf).
        schedule(context)
    }

    companion object {
        private const val CHECK_INTERVAL_MS = 2 * 60 * 1000L // 2 minuten
        private const val REQUEST_CODE = 9001
        const val ACTION = "nl.cmds.location.ACTION_SERVICE_RESTART_CHECK"

        /**
         * Plant een enkelvoudig exact alarm in voor over 2 minuten.
         * Wordt aangeroepen vanuit LocationTrackingService.onStartCommand()
         * en vanuit de onReceive() zelf (ketting).
         */
        fun schedule(context: Context) {
            val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            am.setExactAndAllowWhileIdle(
                AlarmManager.RTC_WAKEUP,
                System.currentTimeMillis() + CHECK_INTERVAL_MS,
                getPendingIntent(context),
            )
        }

        /**
         * Annuleert het lopende alarm. Aanroepen bij bewuste stop (ontkoppelen).
         */
        fun cancel(context: Context) {
            val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            am.cancel(getPendingIntent(context))
        }

        private fun getPendingIntent(context: Context): PendingIntent {
            val intent = Intent(context, ServiceRestartReceiver::class.java)
                .setAction(ACTION)
            return PendingIntent.getBroadcast(
                context,
                REQUEST_CODE,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
