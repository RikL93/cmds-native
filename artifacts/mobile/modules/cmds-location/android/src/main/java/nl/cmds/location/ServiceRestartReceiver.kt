package nl.cmds.location

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * "Keep-alive booster" — roept elke minuut startForegroundService() aan, ongeacht
 * of LocationTrackingService al actief lijkt.
 *
 * Waarom altijd starten, niet alleen bij "dood"?
 *  Op Android roept startForegroundService() op een al-lopende service gewoon
 *  onStartCommand() opnieuw aan — de service herstart NIET, hij krijgt een poke.
 *  onStartCommand() is idempotent: als de coroutines al actief zijn, herregistreert
 *  hij niets en keert direct terug. Zo wordt de service elke minuut opgefrist zonder
 *  dat Samsung hem ooit stilletjes kan laten verdwijnen.
 *
 *  Reactieve aanpak (alleen starten bij dood) geeft een raam van 0–2 minuten zonder GPS.
 *  Deze proactieve aanpak elimineert dat raam.
 *
 * Levenscyclus:
 *  - schedule() wordt aangeroepen vanuit LocationTrackingService.onStartCommand().
 *  - Elke ontvangst herplant de volgende poke (ketting van enkelvoudige alarmen).
 *  - Stopt vanzelf als unit_id null is bij ontvangst (geen actieve eenheid).
 *  - cancel() voor bewuste stop bij ontkoppelen.
 */
class ServiceRestartReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        LocationStore.init(context)
        LocationPoster.init(context)

        // Geen actieve eenheid → geen service nodig, ketting stopt hier.
        val callSign = LocationStore.getString("call_sign") ?: run {
            if (LocationStore.getString("unit_id") == null) return
            "Eenheid"
        }

        // Altijd starten — als de service al loopt, vuurt alleen onStartCommand()
        // opnieuw (idempotent). Als hij dood was, start hij opnieuw op.
        val startIntent = Intent(context, LocationTrackingService::class.java)
            .putExtra("callSign", callSign)
            .putExtra("source", "booster")
        ContextCompat.startForegroundService(context, startIntent)

        // Volgende poke inplannen (ketting: elk alarm herplant zichzelf).
        schedule(context)
    }

    companion object {
        private const val POKE_INTERVAL_MS = 60 * 1000L // 1 minuut
        private const val REQUEST_CODE = 9001
        const val ACTION = "nl.cmds.location.ACTION_SERVICE_RESTART_CHECK"

        /**
         * Plant een enkelvoudig exact alarm in voor over 1 minuut.
         * Wordt aangeroepen vanuit LocationTrackingService.onStartCommand()
         * en vanuit onReceive() (ketting).
         */
        fun schedule(context: Context) {
            val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            am.setExactAndAllowWhileIdle(
                AlarmManager.RTC_WAKEUP,
                System.currentTimeMillis() + POKE_INTERVAL_MS,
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
