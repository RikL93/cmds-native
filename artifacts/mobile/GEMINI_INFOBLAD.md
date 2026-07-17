# CMDS Native GPS Module — Technisch Infoblad voor AI-samenwerking

> **Doel van dit document:** volledig technisch overzicht van de native Android-module
> zodat AI-assistenten (Gemini, Claude, etc.) op hetzelfde kennisniveau kunnen sparren
> over bugs, verbeteringen en Samsung One UI-specifieke problemen.

---

## 1. Architectuur — het grote plaatje

```
┌─────────────────────────────────────────────────────────┐
│  WebView (https://app.cmdsevent.nl)                     │
│  Supabase Auth, event-logica, UI                        │
└────────────────┬────────────────────────────────────────┘
                 │ window.CMDS_NATIVE.*  (JS→Native bridge)
                 │ events (Native→JS bridge)
┌────────────────▼────────────────────────────────────────┐
│  React Native app (Expo SDK 54, New Architecture)        │
│  app/index.tsx — WebView wrapper + bridge-logica        │
│  lib/buildInfo.ts — build-diagnostiek                   │
└────────────────┬────────────────────────────────────────┘
                 │ CmdsLocation.startService() etc.
┌────────────────▼────────────────────────────────────────┐
│  Native Kotlin module: CmdsLocation                     │
│  (expo-modules-core, Expo Module API)                   │
│  Pad: modules/cmds-location/                            │
└─────────────────────────────────────────────────────────┘
```

**Kern van de aanpak:** De app is een WebView-wrapper die `https://app.cmdsevent.nl` laadt.
Alle business-logica zit in de website. De native Kotlin-module zorgt uitsluitend voor
**24/7 achtergrond-GPS** en **persistente foreground service** — dingen die een puur WebView-app
niet kan op Samsung One UI.

---

## 2. Bestandsstructuur van de native module

```
modules/cmds-location/
├── index.ts                          # TypeScript API (enige interface voor JS)
├── package.json                      # name: "cmds-location", version: "1.0.0"
├── expo-module.config.json           # Android: ["cmds-location"]
├── app.plugin.js                     # Expo config plugin (AndroidManifest patches)
├── plugin.js                         # helper voor app.plugin.js
└── android/
    ├── build.gradle                  # Kotlin 2.1.0, compileSdk 35, minSdk 24
    └── src/main/java/nl/cmds/location/
        ├── CmdsLocationModule.kt     # Expo Module: JS-bridge definitie
        ├── CmdsLocationEvents.kt     # Singleton event-emitter naar JS
        ├── LocationTrackingService.kt # Foreground Service (KERN)
        ├── LocationWatchdogWorker.kt  # WorkManager periodic check (15 min)
        ├── ServiceRestartReceiver.kt  # AlarmManager booster (elke 1 min)
        ├── SupabaseTokenManager.kt   # JWT beheer volledig in native
        ├── LocationPoster.kt         # HTTP POST naar edge function
        ├── LocationStore.kt          # SharedPreferences wrapper
        ├── LocationPayload.kt        # Data class voor GPS-post
        ├── NetworkClient.kt          # OkHttp singleton
        ├── DiagnosticsHelper.kt      # Doze/battery/standby snapshot
        ├── OemIntentHelper.kt        # Samsung/Xiaomi battery-killer schermen
        ├── IncidentPoller.kt         # Polling voor nieuwe incidenten
        ├── VoiceRequestPoster.kt     # Spraakaanvragen via HTTP
        └── VoiceRequestReceiver.kt   # BroadcastReceiver voor notificatieknoppen
```

---

## 3. Android-machtigingen (app.json + app.plugin.js)

### Machtigingen in `app.json` (android.permissions):
```
ACCESS_FINE_LOCATION          — nauwkeurige GPS
ACCESS_COARSE_LOCATION        — netwerk-locatie fallback
ACCESS_BACKGROUND_LOCATION    — GPS terwijl scherm uit is (Android 10+)
FOREGROUND_SERVICE            — persistente notificatie/service
FOREGROUND_SERVICE_LOCATION   — service-type "location" (Android 14+)
WAKE_LOCK                     — CPU wakker houden tijdens GPS+HTTP
REQUEST_IGNORE_BATTERY_OPTIMIZATIONS — direct vragen om whitelist-vrijstelling
POST_NOTIFICATIONS            — Android 13+ notificatie-toestemming
INTERNET                      — HTTP POST naar edge function
```

### AndroidManifest patches (via app.plugin.js):
```xml
<!-- Service: type=location verplicht op Android 10+ / 14+ -->
<service
  android:name="nl.cmds.location.LocationTrackingService"
  android:foregroundServiceType="location"
  android:exported="false" />

<!-- WorkManager watchdog -->
<service android:name="nl.cmds.location.LocationWatchdogWorker" />

<!-- AlarmManager booster -->
<receiver android:name="nl.cmds.location.ServiceRestartReceiver"
  android:exported="false">
  <intent-filter>
    <action android:name="nl.cmds.location.ACTION_SERVICE_RESTART_CHECK" />
  </intent-filter>
</receiver>

<!-- Notificatieknop BroadcastReceiver -->
<receiver android:name="nl.cmds.location.VoiceRequestReceiver"
  android:exported="false" />
```

---

## 4. Klasse-voor-klasse uitleg

### `LocationTrackingService.kt` — de kern
**Rol:** Android Foreground Service die 24/7 GPS bijhoudt.

Belangrijkste eigenschappen:
- `START_STICKY` → Android herstart de service automatisch na een kill
- `PARTIAL_WAKE_LOCK` met 4-uur timeout → CPU wakker, geen batterijverspilling bij crash
- `FusedLocationProviderClient` met:
  - interval: 10s, minimaal: 5s
  - `setMaxUpdateDelayMillis(15s)` → forceert levering ook bij Doze-mode
- **Heartbeat elke 30s:** post de laatste locatie direct naar de edge function (omzeilt JS-laag volledig)
- **Liveness-heartbeat elke 5s:** schrijft timestamp naar SharedPreferences (`service_alive_at`)
- **Interne watchdog elke 3 min:** als laatste POST > 60s geleden → FusedLocation reset (remove + re-request)
- **Notificatiekanaal:** `cmds_location_v2`, `IMPORTANCE_DEFAULT` (niet LOW — LOW verbergt knoppen op Samsung!)
- **Notificatieknoppen:** "Spraak" en "URGENT" — sturen broadcast naar `VoiceRequestReceiver`

```kotlin
// Levenscyclus beveiligingen:
companion object {
    const val HEARTBEAT_INTERVAL_MS = 30_000L
    const val ALIVE_HEARTBEAT_INTERVAL_MS = 5_000L
    const val INTERNAL_WATCHDOG_INTERVAL_MS = 3 * 60 * 1000L
    const val STALE_THRESHOLD_MS = 60_000L
    const val CHANNEL_ID = "cmds_location_v2"  // v2 = IMPORTANCE_DEFAULT
}
```

---

### `LocationWatchdogWorker.kt` — WorkManager
**Rol:** Periodieke check elke 15 minuten (Android WorkManager minimum).

Controleert:
1. Is de liveness-timestamp < 15s oud? → zo nee: herstart de service
2. Is de laatste GPS-POST > 60s geleden? → zo ja: herstart de service

Gepland via `ExistingPeriodicWorkPolicy.KEEP` → nooit dubbele workers.

---

### `ServiceRestartReceiver.kt` — AlarmManager booster
**Rol:** Proactieve "poke" elke minuut via `setExactAndAllowWhileIdle`.

**Waarom proactief (niet reactief):**
- Reactief (alleen starten bij dood) = raam van 0–2 min zonder GPS
- Proactief = service krijgt elke minuut een `onStartCommand()` poke
- `onStartCommand()` is idempotent: als service al draait → keert direct terug

Werkt als een ketting: elke ontvangst herplant de volgende alarm.

---

### `SupabaseTokenManager.kt` — JWT volledig in native
**Rol:** Supabase-token beheer geheel in Kotlin, onafhankelijk van de WebView.

- Token wordt opgeslagen in SharedPreferences (via `LocationStore`)
- `getValidToken()`: geeft direct token terug, of refresht proactief als < 5 min resterend
- `forceRefresh()`: aangeroepen door `LocationPoster` na een HTTP 401
- **Race-condition fix:** als Supabase `refresh_token_already_used` (code 430) teruggeeft:
  - Wacht 5s (geeft WebView kans om `token_refreshed` te sturen)
  - Vergelijkt token voor/na: als WebView het heeft bijgewerkt → gebruik hun token
  - Bij 2 opeenvolgende mislukkingen → `onAuthExpired` event → JS logt de user uit
- Proactieve refresh elke 25 minuten (Supabase JWT leeft 60 minuten)
- **Mutex:** voorkomt gelijktijdige refreshes → rotate-token nooit dubbel geconsumeerd

Supabase endpoint: `https://txauyjkivyzgxetmadkj.supabase.co/auth/v1/token?grant_type=refresh_token`

---

### `LocationPoster.kt` — HTTP naar edge function
**Rol:** POST GPS-coördinaten naar de CMDS edge function.

- Interne queue voor betrouwbaarheid bij tijdelijke netwerkstoringen
- Roept `SupabaseTokenManager.forceRefresh()` aan bij HTTP 401
- Schrijft `last_post_at` timestamp naar SharedPreferences (gebruikt door watchdog)
- Voegt `DiagnosticsHelper.snapshot()` toe aan elk event voor diagnostiek in de ingest-log

---

### `CmdsLocationModule.kt` — JS bridge definitie
**Rol:** Expo Module, de "lijm" tussen JavaScript en Kotlin.

Geëxporteerde async functies (aanroepbaar vanuit TypeScript):

| Functie | Doel |
|---|---|
| `startService(config)` | Start de foreground service (debounce: identieke unit_id = alleen token refresh) |
| `stopService()` | Stop service + annuleer watchdog/alarms |
| `isServiceRunning()` | Check liveness-timestamp (< 15s oud = actief) |
| `updateTokens(access, refresh, expiresAt)` | Verse tokens doorgeven aan native |
| `getQueueSize()` | Aantal gepoolde GPS-posts in de wachtrij |
| `getAccessToken()` | Huidige access token uit SharedPreferences |
| `requestBatteryOptimizationExemption()` | Opent Android "Accu-optimalisatie" instellingen |
| `pushCurrentTokenToWebView()` | Refresht token + emitteert event zodat WebView bijwerkt |
| `getDiagnosticsSnapshot()` | Doze/battery/standby/OEM snapshot |
| `isBatteryOptimizationIgnored()` | True als app in whitelist zit |
| `openOemBatterySettings()` | Samsung/Xiaomi specifieke battery-killer schermen |
| `setNotificationSound(sound)` | Geluidskeuze opslaan voor `IncidentPoller` |

Geëmitteerde events (ontvangen in TypeScript via `addListener`):

| Event | Inhoud |
|---|---|
| `onLocationPosted` | Locatie succesvol verstuurd + diagnostics |
| `onLocationPostError` | Fout bij versturen + diagnostics |
| `onServiceStateChanged` | Service gestart/gestopt/watchdog + Doze-info |
| `onSupabaseTokenRefreshed` | Vers token-paar voor WebView sync |
| `onAuthExpired` | Twee opeenvolgende refresh-mislukkingen → uitloggen |

---

### `DiagnosticsHelper.kt` — diagnostiek snapshot
Geeft bij elk event mee:
- `dozeMode`: is het apparaat in Doze-mode?
- `batteryOptIgnored`: staat de app in de battery-whitelist?
- `standbyBucket`: Android App Standby Bucket (ACTIVE/WORKING_SET/FREQUENT/RARE)
- `manufacturer`, `model`, `sdkInt`

---

### `OemIntentHelper.kt` — Samsung/Xiaomi battery-killers
Probeert OEM-specifieke instellingenschermen te openen:
- Samsung: `com.samsung.android.lool` (Device Care), `com.samsung.android.sm`
- Huawei: `com.huawei.systemmanager`
- Xiaomi: `com.miui.powerkeeper`
- OnePlus: `com.oneplus.opti`
- Fallback: generieke `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`

---

## 5. TypeScript API (`modules/cmds-location/index.ts`)

```typescript
import { CmdsLocation, isNativeModuleLoaded, getNativeModuleLoadError } from 'cmds-location';

// Check of native module geladen is (gebruik in diagnostiek-scherm)
isNativeModuleLoaded()        // boolean
getNativeModuleLoadError()    // string | null

// Service beheer
CmdsLocation.startService({
  callSign: "Delta 1",
  unitId: "uuid-van-eenheid",
  eventId: "uuid-van-event",        // optioneel
  organizationId: "uuid-van-org",   // optioneel
  accessToken: "...",
  refreshToken: "...",
  expiresAt: 1234567890,            // unix seconds
})
CmdsLocation.stopService()
CmdsLocation.isServiceRunning()     // Promise<boolean>
CmdsLocation.updateTokens(access, refresh, expiresAt)

// Events luisteren
CmdsLocation.addListener('onServiceStateChanged', (event) => {
  console.log(event.running, event.source, event.dozeMode)
})
```

---

## 6. Build-configuratie

### `modules/cmds-location/android/build.gradle`
```
Kotlin versie:   2.1.0  (was 1.9.25 — veroorzaakte ABI-mismatch met expo-modules-core 3.x)
compileSdkVersion: 35
minSdkVersion:     24    (Android 7.0+)
targetSdkVersion:  35
JVM target:        17
```

### Externe Android-dependencies:
```
com.google.android.gms:play-services-location:21.3.0   — FusedLocationProvider
com.squareup.okhttp3:okhttp:4.12.0                      — HTTP POST
androidx.work:work-runtime-ktx:2.9.1                    — WorkManager
org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1  — Coroutines
androidx.core:core-ktx:1.15.0                           — ContextCompat etc.
expo-modules-core                                        — Expo Module API
```

### `app.json` — Expo config
```
Bundle ID: nl.cmdsevent.app
EAS project ID: b310a007-0e69-40f8-9a6d-a581d56b3460
EAS owner: r.lemmens
SDK: Expo ~54.0.35
New Architecture: true (Fabric/TurboModules)
```

---

## 7. Bekende problemen en hun oplossingen

| Probleem | Oorzaak | Oplossing |
|---|---|---|
| Native module laadt niet | Kotlin 1.9.x ABI-mismatch met expo-modules-core 3.x | `kotlinVersion = '2.1.0'` in build.gradle |
| Notificatieknoppen verborgen op Samsung | `IMPORTANCE_LOW` verbergt knoppen | Kanaal-ID gewijzigd naar `cmds_location_v2` met `IMPORTANCE_DEFAULT` + `setSound(null,null)` |
| `isServiceRunning()` vals-negatief op OEM | `ActivityManager.getRunningServices()` verouderd | Liveness-heartbeat via SharedPreferences (`service_alive_at` elke 5s) |
| Service wordt gekilled na scherm-uit | Samsung One UI battery-optimizer | `requestBatteryOptimizationExemption()` + `openOemBatterySettings()` |
| GPS stopt zonder service-kill | FusedLocation stopt stilletjes in Doze | Interne watchdog (3 min) reset de FusedLocation-stream |
| JWT verlopen als scherm lang uit is | WebView en native refreshen tegelijk → race | Mutex + 5s backoff + token-snapshot vergelijking in `SupabaseTokenManager` |
| EAS build: "package.json not found" | EAS git archive werkt niet met diepe monorepo-paden | `.easignore` in repo-root: EAS negeert dan `.gitignore` en stuurt alle bestanden direct |
| `catalog:` versies in package.json | pnpm workspace shorthand, niet beschikbaar op EAS server | Vervangen door echte versienummers (`^5.90.21`, `19.1.0`, `^3.25.76`) |

---

## 8. Driefase herstart-beveiliging

Om te garanderen dat de GPS-service altijd herstart bij een kill:

```
Fase 1: START_STICKY
        Android herstart de service automatisch na een OOM-kill
        (werkt NIET betrouwbaar op Samsung One UI)

Fase 2: onDestroy() → OneTimeWorkRequest (15s vertraging)
        Als onDestroy() wél aangroepen wordt (nette kill),
        plant de service zelf een snelle WorkManager herstart

Fase 3: ServiceRestartReceiver (AlarmManager, elke 1 min)
        Poke via setExactAndAllowWhileIdle — werkt ook in Doze-mode
        Idempotent: al actieve service krijgt alleen een onStartCommand() poke

Fase 4: LocationWatchdogWorker (WorkManager, elke 15 min)
        Vangnet voor het geval alarm en START_STICKY allebei falen
```

---

## 9. Communicatie-flow WebView ↔ Native

### JS → Native (brug vanuit website):
```javascript
// Website roept aan via window.CMDS_NATIVE (gedefinieerd in app/index.tsx)
window.CMDS_NATIVE.startLocationService({ callSign, unitId, accessToken, ... })
window.CMDS_NATIVE.stopLocationService()
window.CMDS_NATIVE.updateTokens({ accessToken, refreshToken, expiresAt })
window.CMDS_NATIVE.onSupabaseTokenRefreshed({ accessToken, refreshToken, expiresAt })
```

### Native → JS (events vanuit Kotlin):
```typescript
// app/index.tsx luistert naar deze events en injecteert ze in de WebView
CmdsLocation.addListener('onSupabaseTokenRefreshed', ({ accessToken, refreshToken, expiresAt }) => {
  webViewRef.injectJavaScript(`
    window.CMDS_NATIVE.onSupabaseTokenRefreshed(${JSON.stringify({...})})
  `)
})
```
