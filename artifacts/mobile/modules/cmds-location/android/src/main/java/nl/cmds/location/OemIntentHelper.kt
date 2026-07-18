package nl.cmds.location

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings

/**
 * OEM-specifieke battery-killer instellingen.
 *
 * Op Samsung/Xiaomi/Huawei/OnePlus/Oppo/Vivo/Realme/Honor is de generieke
 * REQUEST_IGNORE_BATTERY_OPTIMIZATIONS NIET genoeg — elke OEM heeft ook nog
 * een eigen "killer-laag" met een aparte whitelist:
 *   Samsung   - "Sleeping apps" / "Never sleeping apps"
 *   Xiaomi    - MIUI Autostart + Battery saver
 *   Huawei    - "Protected apps" / "App launch"
 *   OnePlus   - "Battery optimization" + "Auto-launch"
 *   Oppo      - "Startup manager" + "Background freeze"
 *   Vivo      - "Background apps" + "High background power consumption"
 *   Honor     - kopie van Huawei "Protected apps"
 *
 * We proberen per fabrikant een lijst van bekende component-intents tot er
 * één lukt. Lukt geen enkele dan vallen we terug op de generieke
 * REQUEST_IGNORE_BATTERY_OPTIMIZATIONS dialoog.
 *
 * Return-waarden van tryOpenOemSettings():
 *   "samsung"          — Samsung-specifiek scherm geopend ("Nooit sluimerende apps")
 *   "battery_settings" — Generieke Android batterij-instellingen geopend
 *   "app_details"      — App-instellingen pagina geopend (altijd betrouwbaar als last resort)
 *   "fallback"         — Ander OEM-scherm geopend
 *   null               — Alle intents gefaald (praktisch onmogelijk na de fixes)
 */
object OemIntentHelper {

    data class OemInfo(
        val manufacturer: String,
        val isRecognized: Boolean,
        val displayName: String,
        val instructions: String,
    )

    fun getOemInfo(): OemInfo {
        val mf = (Build.MANUFACTURER ?: "").lowercase()
        return when (mf) {
            "samsung" -> OemInfo(
                manufacturer = mf,
                isRecognized = true,
                displayName = "Samsung",
                instructions = "Je ziet nu het scherm \"Nooit sluimerende apps\". " +
                    "Tik op het +-icoon rechtsonder of rechtsboven en voeg CMDS toe. " +
                    "Staat CMDS niet in de lijst? Dan is de app al beschermd via stap 2 — " +
                    "tik dan op \"Ik heb het toegevoegd\".",
            )
            "xiaomi", "redmi", "poco" -> OemInfo(
                manufacturer = mf,
                isRecognized = true,
                displayName = "Xiaomi / MIUI",
                instructions = "Open Beveiliging → Toestemmingen → Autostart en zet CMDS aan. " +
                    "Vervolgens: Instellingen → Apps → CMDS → Batterijbesparing → \"Geen beperkingen\".",
            )
            "huawei", "honor" -> OemInfo(
                manufacturer = mf,
                isRecognized = true,
                displayName = if (mf == "honor") "Honor" else "Huawei",
                instructions = "Open Telefoonbeheer → Beveiligde apps en voeg CMDS toe. " +
                    "Daarna: Instellingen → Batterij → App-start → CMDS → handmatig beheren " +
                    "→ alle drie de schakelaars AAN.",
            )
            "oneplus" -> OemInfo(
                manufacturer = mf,
                isRecognized = true,
                displayName = "OnePlus",
                instructions = "Open Instellingen → Batterij → Batterijoptimalisatie → CMDS → " +
                    "\"Niet optimaliseren\". Plus: Instellingen → Apps → CMDS → Batterij → \"Geen beperkingen\".",
            )
            "oppo" -> OemInfo(
                manufacturer = mf,
                isRecognized = true,
                displayName = "Oppo",
                instructions = "Open Instellingen → Apps → Speciale toegang → \"Achtergrondbevriezing\" " +
                    "→ haal CMDS uit de lijst. Plus Startup-manager: laat CMDS toe.",
            )
            "vivo" -> OemInfo(
                manufacturer = mf,
                isRecognized = true,
                displayName = "Vivo",
                instructions = "Open Instellingen → Batterij → Achtergrondstroomverbruik → CMDS → \"Toestaan\". " +
                    "Plus iManager → App Manager → Auto-start → CMDS aan.",
            )
            "realme" -> OemInfo(
                manufacturer = mf,
                isRecognized = true,
                displayName = "Realme",
                instructions = "Open Instellingen → Apps → Speciale toegang → Auto-start → CMDS aan. " +
                    "Plus: Instellingen → Batterij → CMDS → \"Toestaan op de achtergrond\".",
            )
            else -> OemInfo(
                manufacturer = mf,
                isRecognized = false,
                displayName = Build.MANUFACTURER ?: "onbekend",
                instructions = "",
            )
        }
    }

    // Trefwoorden in Samsung-classnames die duiden op het directe
    // "Nooit sluimerende apps"-scherm of een equivalent whitelist-scherm waar de
    // gebruiker de app DIRECT kan toevoegen. Generieke battery-pagina's
    // (BatteryActivity, BatteryBackgroundLimit) tellen NIET als succes —
    // de gebruiker moet dan alsnog handmatig navigeren.
    private val SAMSUNG_DIRECT_KEYWORDS = listOf(
        "NeverSleeping",
        "WhiteListApp",
        "SleepingApps",
    )

    /**
     * Bouwt de lijst van te proberen intents in volgorde van specifiek → generiek.
     * Component-namen komen uit publieke OEM-documentatie en community reverse-engineering;
     * falen ze (bijv. nieuwere of oudere ROM) dan vallen we terug op de volgende intent.
     */
    fun buildIntentChain(context: Context): List<Intent> {
        val mf = (Build.MANUFACTURER ?: "").lowercase()
        val pkg = context.packageName
        val intents = mutableListOf<Intent>()

        when (mf) {
            "samsung" -> {
                // One UI 7 / One UI 6.1 (Android 15/14): NeverSleepingApps direct
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.sm",
                        "com.samsung.android.sm.battery.ui.neverSleeping.NeverSleepingAppsActivity",
                    )
                })
                // One UI 6.x alternatief: WhiteListApp variant
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.sm",
                        "com.samsung.android.sm.battery.ui.whitelistapp.WhiteListAppActivity",
                    )
                })
                // One UI 6.0 (Android 14): sm-package, SleepingApps
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.sm",
                        "com.samsung.android.sm.battery.ui.SleepingAppsActivity",
                    )
                })
                // One UI 3–5 (Android 11–13): lool-package, NeverSleeping variant
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.lool",
                        "com.samsung.android.sm.battery.ui.neverSleeping.NeverSleepingAppsActivity",
                    )
                })
                // One UI 3–5 (Android 11–13): lool-package, SleepingApps direct
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.lool",
                        "com.samsung.android.sm.battery.ui.SleepingAppsActivity",
                    )
                })
                // One UI 3–5 fallback: BatteryBackgroundLimitActivity
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.lool",
                        "com.samsung.android.sm.battery.ui.usage.BatteryBackgroundLimitActivity",
                    )
                })
                // Fallback: algemene Battery-pagina (gebruiker navigeert zelf naar "Nooit sluimerend")
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.lool",
                        "com.samsung.android.sm.ui.battery.BatteryActivity",
                    )
                })
                // Oudste Samsung (pre-lool): sm-package BatteryActivity
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.sm",
                        "com.samsung.android.sm.ui.battery.BatteryActivity",
                    )
                })
            }
            "xiaomi", "redmi", "poco" -> {
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.miui.securitycenter",
                        "com.miui.permcenter.autostart.AutoStartManagementActivity",
                    )
                })
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.miui.powerkeeper",
                        "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
                    )
                })
            }
            "huawei", "honor" -> {
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.huawei.systemmanager",
                        "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
                    )
                })
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.huawei.systemmanager",
                        "com.huawei.systemmanager.optimize.process.ProtectActivity",
                    )
                })
            }
            "oneplus" -> {
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.oneplus.security",
                        "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity",
                    )
                })
            }
            "oppo" -> {
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.coloros.safecenter",
                        "com.coloros.safecenter.permission.startup.StartupAppListActivity",
                    )
                })
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.coloros.safecenter",
                        "com.coloros.safecenter.startupapp.StartupAppListActivity",
                    )
                })
            }
            "vivo" -> {
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.iqoo.secure",
                        "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
                    )
                })
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.vivo.permissionmanager",
                        "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
                    )
                })
            }
            "realme" -> {
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.coloros.safecenter",
                        "com.coloros.safecenter.permission.startup.StartupAppListActivity",
                    )
                })
            }
        }

        // Generieke fallbacks — werken op bijna alle Android-toestellen
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            intents.add(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$pkg")
            })
            intents.add(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
        // Altijd als absolute last resort: app-instellingen pagina (nooit geweigerd door Android)
        intents.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.parse("package:$pkg")
        })

        // FLAG_ACTIVITY_NEW_TASK: vereist voor start vanuit non-Activity context.
        // FLAG_ACTIVITY_RESET_TASK_IF_NEEDED: zorgt dat bestaande taak-stack gereset wordt
        // zodat het juiste scherm bovenaan staat (Samsung One UI-specifieke fix).
        intents.forEach {
            it.flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED
        }
        return intents
    }

    /**
     * Probeer alle intents in volgorde tot er één start.
     *
     * Vangt ALLE exception-types op (niet alleen de drie bekende) zodat de
     * fallback-keten altijd volledig doorlopen wordt, ook bij onverwachte
     * exceptions op specifieke Samsung ROM-versies.
     *
     * Geeft een categoriek label terug:
     *   "samsung"          — Samsung Device Care "Nooit sluimerende apps" geopend
     *   "battery_settings" — Generieke Android batterij-instellingen geopend
     *   "app_details"      — App-instellingen pagina geopend (betrouwbare last resort)
     *   "fallback"         — Ander OEM-scherm geopend
     *   null               — Alle intents gefaald (zou niet meer voor mogen komen)
     */
    fun tryOpenOemSettings(context: Context): String? {
        val ctx = context.applicationContext
        val mf = (Build.MANUFACTURER ?: "").lowercase()
        for (intent in buildIntentChain(ctx)) {
            try {
                ctx.startActivity(intent)
                val componentClass = intent.component?.className ?: ""
                val action = intent.action ?: ""
                return when {
                    mf == "samsung" && SAMSUNG_DIRECT_KEYWORDS.any { componentClass.contains(it) } -> "samsung"
                    action == Settings.ACTION_APPLICATION_DETAILS_SETTINGS -> "app_details"
                    action.contains("BATTERY", ignoreCase = true) -> "battery_settings"
                    else -> "fallback"
                }
            } catch (e: Exception) {
                // Vang ALLE exception-types op (ActivityNotFoundException, SecurityException,
                // IllegalStateException, RuntimeException, etc.) zodat de fallback-keten
                // altijd volledig doorlopen wordt.
            }
        }
        return null
    }
}
