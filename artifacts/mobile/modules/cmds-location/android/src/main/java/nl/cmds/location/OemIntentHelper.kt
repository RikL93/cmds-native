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
                    "Tik op het +-icoon rechtsboven en kies CMDS uit de lijst. " +
                    "CMDS wordt dan nooit meer door Samsung stopgezet.",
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

    /**
     * Bouwt de lijst van te proberen intents in volgorde van specifiek → generiek.
     * Component-namen komen uit publieke OEM-documentatie en zijn stabiel
     * over meerdere versies; falen ze (bijv. nieuwere ROM) dan vallen we
     * terug op de volgende intent.
     */
    fun buildIntentChain(context: Context): List<Intent> {
        val mf = (Build.MANUFACTURER ?: "").lowercase()
        val pkg = context.packageName
        val intents = mutableListOf<Intent>()

        when (mf) {
            "samsung" -> {
                // One UI 6+ (Android 14): nieuw packagepad voor Device Care
                intents.add(Intent().apply {
                    component = ComponentName(
                        "com.samsung.android.sm",
                        "com.samsung.android.sm.battery.ui.SleepingAppsActivity",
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
                // Oudste Samsung (pre-lool): sm-package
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
        intents.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.parse("package:$pkg")
        })

        // Allemaal als nieuwe taak openen — anders crash bij start vanuit non-activity context
        intents.forEach { it.flags = Intent.FLAG_ACTIVITY_NEW_TASK }
        return intents
    }

    /**
     * Probeer alle intents in volgorde tot er één start.
     * Geeft het label van het gestarte intent terug, of null als alles faalde.
     */
    fun tryOpenOemSettings(context: Context): String? {
        val ctx = context.applicationContext
        for (intent in buildIntentChain(ctx)) {
            try {
                ctx.startActivity(intent)
                return intent.component?.flattenToShortString()
                    ?: intent.action
                    ?: "unknown_intent"
            } catch (e: android.content.ActivityNotFoundException) {
                // Component bestaat niet op deze ROM — volgende intent proberen
            } catch (e: SecurityException) {
                // Permissie ontbreekt of OEM blokkeert — volgende intent proberen
            } catch (e: IllegalStateException) {
                // Context-state probleem — volgende intent proberen
            }
        }
        return null
    }
}
