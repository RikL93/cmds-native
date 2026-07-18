import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  type AppStateStatus,
  BackHandler,
  Linking,
  Modal,
  PermissionsAndroid,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  hasSeenOemInstructions,
  isBatteryOptIgnoredNative,
  markOemInstructionsDone,
  openAppDetailsSettings,
  requestIgnoreBatteryOptimizations,
} from "@/lib/batteryOptimization";
import { onBridgeEvent } from "@/lib/bridgeEvents";
import { CmdsLocation, isNativeModuleLoaded, getNativeModuleLoadError } from "cmds-location";
import {
  clearDiagnostics,
  diagnosticsPatchFromLinkedStatus,
  getDiagnostics,
  getSupabaseAccessToken,
  fetchDiagnosticsForLog,
  isBackgroundLocationActive,
  postForegroundLocation,
  sendTestPing,
  setSupabaseAccessToken,
  startBackgroundLocation,
  stopBackgroundLocation,
  updateAccessToken,
  updateLastKnownLocation,
  type Diagnostics,
} from "@/lib/backgroundLocation";
import {
  fetchLinkedUnitStatus,
  getCachedLinkedUnitStatus,
  invalidateLinkedUnitCache,
  type LinkedUnitStatus,
} from "@/lib/linkedUnit";
import {
  clearIngestLog,
  getIngestLog,
  logIngest,
  type IngestLogEntry,
} from "@/lib/ingestLog";
import { BUILD_FINGERPRINT } from "@/lib/buildInfo";

const TARGET_URL = "https://app.cmdsevent.nl";
const SUPABASE_PROJECT_REF = "txauyjkivyzgxetmadkj";
const FOREGROUND_LINKED_POLL_MS = 15_000;

const WebView: typeof import("react-native-webview").WebView | null =
  Platform.OS === "web"
    ? null
    : (require("react-native-webview")
        .WebView as typeof import("react-native-webview").WebView);

type WebViewNavigation = import("react-native-webview").WebViewNavigation;
type WebViewMessageEvent = import("react-native-webview").WebViewMessageEvent;

type PermissionState = "checking" | "granted" | "denied" | "background-denied";

const NATIVE_PLATFORM = Platform.OS === "ios" ? "ios" : "android";

const INJECTED_BRIDGE = `
(function() {
  if (window.CMDS_NATIVE) return true;
  var SUPABASE_TOKEN_KEY = 'sb-${SUPABASE_PROJECT_REF}-auth-token';
  var lastToken = null;

  function send(msg) {
    try {
      window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    } catch (e) {}
  }

  function readSupabaseToken() {
    try {
      var raw = window.localStorage.getItem(SUPABASE_TOKEN_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (parsed && parsed.access_token) return parsed.access_token;
      if (Array.isArray(parsed) && parsed[0]) return parsed[0];
      return null;
    } catch (e) {
      return null;
    }
  }

  function syncToken() {
    var token = readSupabaseToken();
    if (token !== lastToken) {
      lastToken = token;
      send({ type: 'supabase_token', token: token });
    }
  }

  window.CMDS_NATIVE = {
    isNativeApp: true,
    platform: '${NATIVE_PLATFORM}',
    startBackgroundGPS: function() { send({ type: 'start_gps' }); },
    stopBackgroundGPS: function() { send({ type: 'stop_gps' }); },
    syncSupabaseToken: syncToken,
    lastLocation: undefined,

    // Backwards-compatible object-payload variant (older Lovable builds).
    onSupabaseTokenRefreshed: function(payload) {
      try {
        if (!payload || !payload.accessToken) return;
        lastToken = payload.accessToken;
        send({ type: 'token_refreshed', payload: {
          accessToken: payload.accessToken,
          refreshToken: payload.refreshToken || null,
          expiresAt: payload.expiresAt || null,
          userId: payload.userId || null,
        }});
      } catch (e) {}
    },

    // Lovable bridge contract: positional args
    // onAuthChanged(accessToken, refreshToken, userId)
    onAuthChanged: function(accessToken, refreshToken, userId) {
      try {
        if (!accessToken) return;
        lastToken = accessToken;
        console.log('[CMDS-BRIDGE] onAuthChanged userId=' + (userId || '-'));
        send({ type: 'token_refreshed', payload: {
          accessToken: accessToken,
          refreshToken: refreshToken || null,
          expiresAt: null,
          userId: userId || null,
        }});
      } catch (e) {}
    },

    // Called when the user logs out.
    onAuthCleared: function() {
      try {
        lastToken = null;
        console.log('[CMDS-BRIDGE] onAuthCleared');
        send({ type: 'auth_cleared' });
      } catch (e) {}
    },

    // DUAL SIGNATURE: Lovable's cmdsNative.ts kan beide aanroepen:
    //   object-vorm:    onUnitLinked({unitId, callSign, eventId, organizationId})
    //   positional-vorm: onUnitLinked(unitId, callSign, eventId, organizationId)
    // We ondersteunen BEIDE zodat zowel oude als nieuwe builds werken.
    onUnitLinked: function(unitIdOrPayload, callSign, eventId, organizationId) {
      try {
        var unitId, cs, eid, orgId;
        if (unitIdOrPayload && typeof unitIdOrPayload === 'object') {
          // Object-vorm: {unitId, callSign, eventId, organizationId}
          unitId = unitIdOrPayload.unitId;
          cs = unitIdOrPayload.callSign;
          eid = unitIdOrPayload.eventId;
          orgId = unitIdOrPayload.organizationId;
        } else {
          // Positional-vorm
          unitId = unitIdOrPayload;
          cs = callSign;
          eid = eventId;
          orgId = organizationId;
        }
        if (!unitId) {
          console.log('[CMDS-BRIDGE] onUnitLinked: unitId ontbreekt — genegeerd');
          return;
        }
        console.log('[CMDS-BRIDGE] onUnitLinked unitId=' + unitId + ' callSign=' + (cs || '-'));
        send({ type: 'unit_linked', unitId: unitId, callSign: cs || null, eventId: eid || null, organizationId: orgId || null });
      } catch (e) {}
    },

    // Called by the Lovable webapp when the user unlinks from a unit.
    onUnitUnlinked: function() {
      try {
        console.log('[CMDS-BRIDGE] onUnitUnlinked');
        send({ type: 'unit_unlinked' });
      } catch (e) {}
    },

    // Returns a JSON string with current native status (called by diagnose page).
    getNativeStatus: function() {
      try {
        return JSON.stringify({
          platform: '${NATIVE_PLATFORM}',
          isNativeApp: true,
          hasBridge: true,
          hasToken: lastToken !== null,
          lastLocation: window.CMDS_NATIVE.lastLocation || null,
          ts: new Date().toISOString(),
        });
      } catch(e) { return '{"error":"failed"}'; }
    },

    // Vraagt de native shell om een lokale push notificatie te tonen.
    // Wordt aangeroepen door de webapp wanneer de app op de achtergrond staat.
    showNotification: function(payload) {
      try {
        send({
          type: 'show_notification',
          title: payload.title || 'CMDS',
          body: payload.body || '',
          sound: payload.sound || 'cmds_alert.wav',
          incidentId: payload.incidentId || null,
          notifType: payload.type || null,
        });
      } catch(e) {}
    },

    // Haalt de huidige Supabase-sessie op vanuit de native AsyncStorage.
    // De webapp roept dit aan bij elke visibility/focus-change om er zeker
    // van te zijn dat de WebView Supabase-client hetzelfde (verse) token
    // gebruikt als de native shell — die het token beheert en ververst
    // tijdens Doze/achtergrond. Geeft een Promise terug; null als er geen
    // sessie is. De native kant antwoordt via een cmds-stored-session-{reqId}
    // CustomEvent dat door RN wordt geïnjecteerd.
    getStoredSession: function() {
      return new Promise(function(resolve) {
        var reqId = Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        var eventName = 'cmds-stored-session-' + reqId;
        var timer = setTimeout(function() {
          window.removeEventListener(eventName, handler);
          resolve(null);
        }, 2000);
        function handler(e) {
          clearTimeout(timer);
          window.removeEventListener(eventName, handler);
          resolve((e.detail != null) ? e.detail : null);
        }
        window.addEventListener(eventName, handler);
        send({ type: 'get_stored_session', reqId: reqId });
      });
    },
  };

  // Alias: Lovable may call window.CMDSNative (Capacitor convention) OR
  // window.CMDS_NATIVE (our convention). Support both.
  window.CMDSNative = window.CMDS_NATIVE;

  syncToken();
  setInterval(syncToken, 5000);
  window.addEventListener('storage', syncToken);

  // Op page-load: vraag de webview de actieve eenheid opnieuw te sturen.
  // Lovable luistert op 'cmds-native-request-unit-sync' en roept dan
  // opnieuw onUnitLinked aan als er een actieve unit geselecteerd is.
  function dispatchUnitResync() {
    try {
      window.dispatchEvent(new Event('cmds-native-request-unit-sync'));
      console.log('[CMDS-BRIDGE] cmds-native-request-unit-sync dispatched');
    } catch(e) {}
  }
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', dispatchUnitResync);
  } else {
    // Pagina al geladen — direct dispatchen (ook bij elke injectedJavaScript heruitvoering)
    dispatchUnitResync();
  }

  window.CMDS_NATIVE._receiveLocation = function(coords) {
    try {
      var evt = new CustomEvent('cmds-native-location', { detail: coords });
      window.dispatchEvent(evt);
    } catch (e) {}
    window.CMDS_NATIVE.lastLocation = coords;
  };

  send({ type: 'ready', url: window.location.href });
  true;
})();
`;

function formatTimeAgo(iso: string | null): string {
  if (!iso) return "nooit";
  const then = new Date(iso).getTime();
  const diff = Math.max(0, Date.now() - then);
  const sec = Math.round(diff / 1000);
  if (sec < 60) return `${sec}s geleden`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s geleden`;
  const hr = Math.floor(min / 60);
  return `${hr}u ${min % 60}m geleden`;
}

function linkedStatusLabel(d: Diagnostics | null): {
  text: string;
  good: boolean | null;
} {
  if (!d || !d.lastLinkedStatus) {
    return { text: "nog niet gecontroleerd", good: null };
  }
  switch (d.lastLinkedStatus) {
    case "linked":
      return {
        text: `Ja — ${d.lastLinkedCallSign ?? "(onbekend)"}`,
        good: true,
      };
    case "no_unit":
      return {
        text: "Nee — kies een call sign in CMDS (UnitView)",
        good: false,
      };
    case "token_invalid":
      return { text: "Token verlopen — login op website", good: false };
    case "error":
      return { text: d.lastLinkedError ?? "fout", good: false };
    default:
      return { text: d.lastLinkedStatus, good: null };
  }
}

export default function Index() {
  const insets = useSafeAreaInsets();
  const webViewRef = useRef<InstanceType<NonNullable<typeof WebView>>>(null);
  const [permissionState, setPermissionState] =
    useState<PermissionState>("checking");
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [, setCanGoBack] = useState(false);

  // Diagnostics state
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [serviceActive, setServiceActive] = useState(false);
  const [testRunning, setTestRunning] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [appActive, setAppActive] = useState(true);
  const [bridgeUnitId, setBridgeUnitId] = useState<string | null>(null);
  const [bridgeCallSign, setBridgeCallSign] = useState<string | null>(null);

  // Unit linking diagnostics state
  const [showUnitDiag, setShowUnitDiag] = useState(false);
  const [unitDiagRunning, setUnitDiagRunning] = useState(false);
  const [unitDiagResult, setUnitDiagResult] = useState<string | null>(null);
  const [unitLinkedAt, setUnitLinkedAt] = useState<string | null>(null);
  const [unitUnlinkedAt, setUnitUnlinkedAt] = useState<string | null>(null);
  const [unitEventId, setUnitEventId] = useState<string | null>(null);
  const [unitOrgId, setUnitOrgId] = useState<string | null>(null);
  const [tokenUserId, setTokenUserId] = useState<string | null>(null);
  const [tokenExpiresAt, setTokenExpiresAt] = useState<number | null>(null);
  const [locationPermStatus, setLocationPermStatus] = useState<string>("onbekend");
  const [bgPermStatus, setBgPermStatus] = useState<string>("onbekend");
  const [cachedLinkedStatus, setCachedLinkedStatus] =
    useState<LinkedUnitStatus | null>(null);

  // Ingest diagnose log state
  const [showIngestDiag, setShowIngestDiag] = useState(false);
  const [ingestLogEntries, setIngestLogEntries] = useState<IngestLogEntry[]>([]);

  // Productie-statusknop state
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [batteryOptIgnored, setBatteryOptIgnored] = useState(true);

  // Hard-gate: Android-only blokkerende modal die de app onbruikbaar maakt
  // tot de gebruiker batterijoptimalisatie écht heeft uitgezet (gemeten via
  // PowerManager.isIgnoringBatteryOptimizations). Geen "Later" knop.
  const [showBatteryGate, setShowBatteryGate] = useState(false);

  // OEM-vervolgstap: na de hard-gate tonen we een tweede modal met OEM-
  // specifieke instructies (Samsung Sleeping apps, Xiaomi MIUI Autostart,
  // Huawei Protected apps, etc.) — pas dan is de app écht "Doze-proof".
  const [showOemModal, setShowOemModal] = useState(false);
  // Resultaat van de laatste openOemBatterySettings()-aanroep:
  //   null       → nog niet geprobeerd of mislukt
  //   "samsung"  → Samsung "Nooit sluimerende apps"-scherm geopend
  //   "app_details" / "battery_settings" / "fallback" → generieke fallback geopend
  const [oemOpenResult, setOemOpenResult] = useState<string | null>(null);
  const [oemInfo, setOemInfo] = useState<{
    displayName: string;
    instructions: string;
    isRecognized: boolean;
  } | null>(null);

  const refreshDiagnostics = useCallback(async () => {
    // Op Android: beschouw de service als actief als de Expo task OF de Kotlin service draait.
    const activePromise =
      Platform.OS === "android"
        ? Promise.all([
            isBackgroundLocationActive(),
            CmdsLocation.isServiceRunning(),
          ]).then(([expoActive, kotlinActive]) => expoActive || kotlinActive)
        : isBackgroundLocationActive();
    const [d, active, uid, cs] = await Promise.all([
      getDiagnostics(),
      activePromise,
      AsyncStorage.getItem("cmds_active_unit_id"),
      AsyncStorage.getItem("cmds_active_unit_call_sign"),
    ]);
    setDiagnostics(d);
    setServiceActive(active);
    setBridgeUnitId(uid);
    setBridgeCallSign(cs);
  }, []);

  const refreshUnitDiag = useCallback(async () => {
    const [uid, cs, eid, orgId, userId, expiresAtRaw, lat, ulat, cached] =
      await Promise.all([
        AsyncStorage.getItem("cmds_active_unit_id"),
        AsyncStorage.getItem("cmds_active_unit_call_sign"),
        AsyncStorage.getItem("cmds_active_unit_event_id"),
        AsyncStorage.getItem("cmds_active_organization_id"),
        AsyncStorage.getItem("cmds_supabase_user_id"),
        AsyncStorage.getItem("cmds.supabaseTokenExpiresAt"),
        AsyncStorage.getItem("cmds_unit_linked_at"),
        AsyncStorage.getItem("cmds_unit_unlinked_at"),
        getCachedLinkedUnitStatus(),
      ]);
    setBridgeUnitId(uid);
    setBridgeCallSign(cs);
    setUnitEventId(eid);
    setUnitOrgId(orgId);
    setTokenUserId(userId);
    setTokenExpiresAt(expiresAtRaw ? Number(expiresAtRaw) : null);
    setUnitLinkedAt(lat);
    setUnitUnlinkedAt(ulat);
    setCachedLinkedStatus(cached);

    // Check permissions
    if (Platform.OS !== "web") {
      try {
        const fg = await Location.getForegroundPermissionsAsync();
        setLocationPermStatus(fg.status === "granted" ? "GRANTED" : "DENIED");
        const bg = await Location.getBackgroundPermissionsAsync();
        setBgPermStatus(bg.status === "granted" ? "GRANTED" : "DENIED");
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    if (!showUnitDiag) return;
    refreshUnitDiag();
    const handle = setInterval(refreshUnitDiag, 2000);
    return () => clearInterval(handle);
  }, [showUnitDiag, refreshUnitDiag]);

  const runWhoamiTest = useCallback(async () => {
    setUnitDiagRunning(true);
    setUnitDiagResult(null);
    try {
      const token = await getSupabaseAccessToken();
      if (!token) {
        setUnitDiagResult("✗ Geen token — log in op de website");
        return;
      }
      const result = await fetchLinkedUnitStatus(token);
      setCachedLinkedStatus(result);
      if (result.tokenInvalid) {
        setUnitDiagResult("✗ 401 Token verlopen");
      } else if (result.linked) {
        setUnitDiagResult(
          `✓ Linked — ${result.unit?.call_sign ?? "?"} (HTTP ${result.httpStatus})`,
        );
      } else {
        setUnitDiagResult(
          `✗ Niet gekoppeld (HTTP ${result.httpStatus ?? "-"}) ${result.error ?? ""}`,
        );
      }
    } catch (e) {
      setUnitDiagResult(
        `✗ Fout: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setUnitDiagRunning(false);
    }
  }, []);

  const clearBridgeUnit = useCallback(async () => {
    await AsyncStorage.multiRemove([
      "cmds_active_unit_id",
      "cmds_active_unit_call_sign",
      "cmds_active_unit_event_id",
      "cmds_active_organization_id",
    ]);
    await AsyncStorage.setItem(
      "cmds_unit_unlinked_at",
      new Date().toISOString(),
    );
    setBridgeUnitId(null);
    setBridgeCallSign(null);
    setUnitOrgId(null);
    setUnitDiagResult("Bridge eenheid gewist.");
    await stopBackgroundLocation();
    await refreshUnitDiag();
  }, [refreshUnitDiag]);

  const forcePushGps = useCallback(async () => {
    setUnitDiagRunning(true);
    setUnitDiagResult(null);
    try {
      const result = await sendTestPing();
      if (result.skipped) {
        setUnitDiagResult(
          `↷ Overgeslagen — ${result.skipReason ?? result.error ?? "onbekend"}`,
        );
      } else if (result.ok) {
        setUnitDiagResult(
          `✓ GPS Push OK (HTTP ${result.status})\n${result.body?.slice(0, 200) ?? ""}`,
        );
      } else {
        setUnitDiagResult(
          `✗ GPS Push mislukt (HTTP ${result.status ?? "?"})\n${result.body?.slice(0, 200) ?? result.error ?? ""}`,
        );
      }
      await refreshUnitDiag();
    } finally {
      setUnitDiagRunning(false);
    }
  }, [refreshUnitDiag]);

  const copyDiagToClipboard = useCallback(async () => {
    const expiresInMin =
      tokenExpiresAt != null
        ? Math.round((tokenExpiresAt * 1000 - Date.now()) / 60_000)
        : null;
    const lines = [
      "=== UNIT LINK DIAGNOSE ===",
      "",
      "[BRIDGE STATUS]",
      `WebView geladen:           ${hasLoadedOnce ? "Ja" : "Nee"}`,
      `CMDSNative bridge actief:  Ja`,
      `onUnitLinked ontvangen:    ${unitLinkedAt ? formatTimeAgo(unitLinkedAt) : "Nooit"}`,
      "",
      "[ACTIEVE KOPPELING]",
      `cmds_active_unit_id:           ${bridgeUnitId ?? "leeg"}`,
      `cmds_active_call_sign:         ${bridgeCallSign ?? "leeg"}`,
      `cmds_active_event_id:          ${unitEventId ?? "leeg"}`,
      `cmds_active_organization_id:   ${unitOrgId ?? "leeg"}`,
      `Laatste onUnitLinked:          ${unitLinkedAt ?? "leeg"}`,
      `Laatste onUnitUnlinked:        ${unitUnlinkedAt ?? "leeg"}`,
      "",
      "[AUTH STATUS]",
      `access_token aanwezig:     ${diagnostics && diagnostics.lastTokenLength > 0 ? "Ja" : "Nee"}`,
      `token verloopt over:       ${expiresInMin != null ? `${expiresInMin} minuten` : "onbekend"}`,
      `user_id:                   ${tokenUserId ?? "leeg"}`,
      "",
      "[FOREGROUND SERVICE]",
      `Service draait:            ${serviceActive ? "Ja" : "Nee"}`,
      `Locatie permissie:         ${locationPermStatus}`,
      `Background permissie:      ${bgPermStatus}`,
      "",
      `[GEGENEREERD: ${new Date().toISOString()}]`,
    ];
    const text = lines.join("\n");
    await Share.share({ message: text, title: "CMDS Unit Link Diagnose" });
  }, [
    hasLoadedOnce,
    unitLinkedAt,
    bridgeUnitId,
    bridgeCallSign,
    unitEventId,
    unitOrgId,
    unitUnlinkedAt,
    diagnostics,
    tokenExpiresAt,
    tokenUserId,
    serviceActive,
    locationPermStatus,
    bgPermStatus,
  ]);

  const requestWebViewResync = useCallback(() => {
    const js = `
      try {
        window.CMDSNative_requestResync && window.CMDSNative_requestResync();
      } catch(e) {}
      true;
    `;
    webViewRef.current?.injectJavaScript(js);
    setUnitDiagResult("Re-sync verzoek verstuurd naar WebView.");
  }, []);

  const refreshIngestLog = useCallback(async () => {
    const entries = await getIngestLog();
    setIngestLogEntries(entries);
  }, []);

  const clearIngestLogCb = useCallback(async () => {
    await clearIngestLog();
    setIngestLogEntries([]);
  }, []);

  const copyIngestLog = useCallback(async () => {
    const text = JSON.stringify(ingestLogEntries, null, 2);
    await Share.share({ message: text, title: "CMDS Ingest Log" });
  }, [ingestLogEntries]);

  useEffect(() => {
    if (!showIngestDiag) return;
    void refreshIngestLog();
    const handle = setInterval(() => void refreshIngestLog(), 2000);
    return () => clearInterval(handle);
  }, [showIngestDiag, refreshIngestLog]);

  useEffect(() => {
    if (!showDiagnostics) return;
    refreshDiagnostics();
    const handle = setInterval(refreshDiagnostics, 2000);
    return () => clearInterval(handle);
  }, [showDiagnostics, refreshDiagnostics]);

  // Track foreground/background to throttle the linked-unit poll loop.
  // Bij elke wake (active) ook het native token naar de WebView pushen zodat
  // de WebView-sessie nooit met een verlopen JWT werkt na Doze-periode.
  useEffect(() => {
    const sub = AppState.addEventListener(
      "change",
      (next: AppStateStatus) => {
        setAppActive(next === "active");
        if (next === "active" && Platform.OS === "android") {
          // pushCurrentTokenToWebView() doet getValidToken() (refresht indien
          // nodig) en triggert daarna de onSupabaseTokenRefreshed handler die
          // de WebView bijwerkt via window.CMDS_NATIVE.onSupabaseTokenRefreshed.
          CmdsLocation.pushCurrentTokenToWebView().catch(() => undefined);
        }
      },
    );
    return () => sub.remove();
  }, []);

  // Auto-herstart GPS-service zodra de app naar de voorgrond komt en de
  // service niet meer actief is. Dekt het geval waarbij Doze of een OEM-skin
  // de foreground service heeft gekilled terwijl het scherm uit was.
  useEffect(() => {
    if (!appActive || permissionState !== "granted") return;

    if (Platform.OS === "android") {
      // Op Android: check BEIDE services. Herstart wat er niet draait.
      // - Expo TaskManager task: primaire GPS-bron in achtergrond
      // - Kotlin LocationTrackingService: token-management + backup GPS
      Promise.all([
        isBackgroundLocationActive(),
        CmdsLocation.isServiceRunning(),
      ])
        .then(async ([expoRunning, kotlinRunning]) => {
          const cs = bridgeCallSign ?? undefined;
          const bothRunning = expoRunning && kotlinRunning;
          if (bothRunning) return;

          // Haal opgeslagen config op (nodig voor Kotlin service herstart)
          const [[, accessToken], [, refreshToken], [, expiresAtRaw], [, unitId], [, storedCs]] =
            await AsyncStorage.multiGet([
              "cmds.supabase.access_token",
              "cmds.supabaseRefreshToken",
              "cmds.supabaseTokenExpiresAt",
              "cmds_active_unit_id",
              "cmds_active_unit_call_sign",
            ]);
          const callSign = cs ?? storedCs ?? "Eenheid";

          // Privacy-gate: herstart GPS alleen als ZOWEL een token ALS een unitId
          // aanwezig zijn in AsyncStorage. Zo voorkomt stale AsyncStorage-data
          // (na update-install) een ongewenste GPS-herstart voor uitgelogde gebruikers.
          if (!expoRunning && unitId && accessToken) {
            void logIngest("service_state", {
              serviceRunning: false,
              source: "foreground_check_dead_android_expo",
              ...(await fetchDiagnosticsForLog()),
            });
            // Herstart de Expo background task (primaire achtergrond-GPS)
            void startBackgroundLocation(callSign);
          }

          if (!kotlinRunning && accessToken && refreshToken && unitId) {
            void logIngest("service_state", {
              serviceRunning: false,
              source: "foreground_check_dead_android_kotlin",
              ...(await fetchDiagnosticsForLog()),
            });
            // Herstart de Kotlin service (token-management + backup GPS)
            void CmdsLocation.startService({
              callSign,
              unitId,
              eventId: null,
              organizationId: null,
              accessToken,
              refreshToken,
              expiresAt: expiresAtRaw ? Number(expiresAtRaw) : 0,
            });
          }
        })
        .catch(() => undefined);
      return;
    }

    // iOS: check de Expo TaskManager background task
    isBackgroundLocationActive()
      .then(async (running) => {
        if (running) return;
        const cs = bridgeCallSign ?? undefined;
        void logIngest("service_state", {
          serviceRunning: false,
          source: "foreground_check_dead",
          ...(await fetchDiagnosticsForLog()),
        });
        void startBackgroundLocation(cs);
      })
      .catch(() => undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appActive, permissionState]);

  // Foreground polling of whoami-unit so the diagnostics screen and the
  // background task always have a fresh "linked" answer cached.
  useEffect(() => {
    if (permissionState !== "granted" || !appActive) return;
    let cancelled = false;

    const poll = async () => {
      const token = await getSupabaseAccessToken();
      if (!token) return;
      const status = await fetchLinkedUnitStatus(token);
      if (cancelled) return;
      // Persist into diagnostics so the screen reflects it without a manual
      // refresh and the background task reuses the cache.
      const patch = diagnosticsPatchFromLinkedStatus(status);
      const current = await getDiagnostics();
      const merged = { ...current, ...patch };
      // Use private write through getDiagnostics + AsyncStorage indirectly
      // by re-using the linked-unit module's writeCachedStatus side-effect
      // is enough; here we just trigger a UI refresh.
      setDiagnostics(merged);
    };

    poll();
    const handle = setInterval(poll, FOREGROUND_LINKED_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(handle);
    };
  }, [permissionState, appActive]);

  const requestPermissions = useCallback(async () => {
    setPermissionState("checking");

    try {
      const foreground = await Location.requestForegroundPermissionsAsync();
      if (foreground.status !== "granted") {
        setPermissionState("denied");
        return;
      }

      if (Platform.OS !== "web") {
        const background = await Location.requestBackgroundPermissionsAsync();
        if (background.status !== "granted") {
          setPermissionState("background-denied");
          return;
        }
      }

      // Android 13+ (API 33): notificatietoestemming nodig voor zichtbare
      // foreground service notificatie. Zonder dit is de notificatie onzichtbaar
      // en kan Android de service als achtergrondproces behandelen → Doze-mode.
      if (Platform.OS === "android" && Platform.Version >= 33) {
        await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
        );
      }

      setPermissionState("granted");
    } catch {
      setPermissionState("denied");
    }
  }, []);

  useEffect(() => {
    requestPermissions();
  }, [requestPermissions]);

  // GPS START: bewust NIET hier op basis van permissie alleen.
  // GPS start uitsluitend via het 'unit_linked' bridge-event (handleWebViewMessage)
  // nadat zowel inloggen als eenheidskoppeling zijn bevestigd door de webapp.
  // Privacy: locatiedata mag pas worden verzameld als aan beide voorwaarden is voldaan.

  // ── HARD GATE: native roundtrip-check ───────────────────────────────────
  // Roept Android PowerManager rechtstreeks aan om te zien of de battery-
  // opt vrijstelling *echt* is verleend (niet alleen "user heeft op de
  // knop getikt"). Wordt opnieuw uitgevoerd bij elke voorgrond-overgang
  // zodat we de modal sluiten zodra de gebruiker terugkomt uit Instellingen
  // mét de juiste switch aan, en weer openen als hij hem zou uitschakelen.
  //
  // FLICKER-GUARD: een ref houdt bij of er al een recheck loopt. Anders kan
  // appActive snel toggle (bv. systeem-dialog) twee parallelle rechecks
  // triggeren met conflicterende state-updates → modal flikkert open/dicht.
  const recheckInFlightRef = useRef(false);

  // AUTO-POPUP GUARD: de battery-opt systeempopup wordt één keer per sessie
  // automatisch getoond (net als locatiepermissie). Na die eerste auto-trigger
  // valt de flow terug op de gate-modal met "Open instellingen"-knop.
  const hasAutoShownBatteryDialogRef = useRef(false);

  const recheckBatteryGate = useCallback(async () => {
    if (Platform.OS !== "android") return;
    if (recheckInFlightRef.current) return; // skip — vorige recheck nog bezig
    recheckInFlightRef.current = true;
    try {
      const ignored = await isBatteryOptIgnoredNative();
      setBatteryOptIgnored(ignored);
      const shouldShowGate = !ignored && permissionState === "granted";
      // Automatische systeempopup: toon de Android "Toestaan/Weigeren"-dialog
      // direct, zonder dat de gebruiker eerst op een knop hoeft te tikken.
      // Werkt identiek aan de locatiepermissie-popup. Ref-guard voorkomt een
      // infinite loop (appActive wijzigt als de dialog opent → recheckBatteryGate
      // zou anders opnieuw de dialog openen zodra de gebruiker terugkomt).
      if (shouldShowGate && !hasAutoShownBatteryDialogRef.current) {
        hasAutoShownBatteryDialogRef.current = true;
        // Vrijgeven vóór de await — anders blokkeert de in-flight guard de
        // recheck die na terugkeer uit de popup direct moet draaien.
        recheckInFlightRef.current = false;
        await requestIgnoreBatteryOptimizations();
        // Hercheck direct na de popup zodat de gate verdwijnt als Toestaan
        // gekozen werd, of juist zichtbaar blijft als Weigeren gekozen werd.
        const ignoredAfter = await isBatteryOptIgnoredNative();
        setBatteryOptIgnored(ignoredAfter);
        setShowBatteryGate(!ignoredAfter && permissionState === "granted");
        recheckInFlightRef.current = true; // herstel guard voor finally-block
        return;
      }
      // Alleen tonen wanneer permissions granted zijn én de battery-opt
      // vrijstelling ontbreekt; anders (initial state) niet flashen.
      setShowBatteryGate(shouldShowGate);
      // GUARD: open de OEM-modal alléén als de hard-gate verborgen is.
      // Anders kun je twee modals tegelijk hebben (gate boven, OEM eronder)
      // — verwarrend voor de gebruiker en de hard-gate verliest zijn lock.
      if (ignored && !shouldShowGate) {
        const seen = await hasSeenOemInstructions();
        if (!seen) {
          const info = await CmdsLocation.getOemInfo();
          if (info.isRecognized) {
            setOemInfo({
              displayName: info.displayName,
              instructions: info.instructions,
              isRecognized: info.isRecognized,
            });
            setShowOemModal(true);
          } else {
            // Onbekende OEM → niets doen, geen valse instructies tonen.
            await markOemInstructionsDone();
          }
        }
      }
    } catch {
      // Native module faalt? Niet falen — bij volgende appActive transitie
      // proberen we het opnieuw. De gebruiker raakt nooit "stuck" want zonder
      // succesvolle roundtrip blijft showBatteryGate op zijn vorige waarde.
    } finally {
      recheckInFlightRef.current = false;
    }
  }, [permissionState]);

  useEffect(() => {
    void recheckBatteryGate();
  }, [recheckBatteryGate, appActive]);

  // OEM-instellingen openen. Gedeclareerd VÓÓR de auto-open useEffect
  // hieronder (TS2448: block-scoped variable used before declaration).
  // BELANGRIJK: alleen het EXPLICIETE "Ik heb het toegevoegd" en "Sla over"
  // markeren de OEM-instructies als done. "Open instellingen" alléén opent
  // het OEM-scherm maar laat de modal open zodat de gebruiker daarna nog
  // de bevestigingsknop ziet.
  const handleOpenOemSettings = useCallback(async () => {
    try {
      const result = await CmdsLocation.openOemBatterySettings();
      setOemOpenResult(result);
    } catch {
      // Bij een onverwachte fout: markeer als mislukt zodat de modal
      // de handmatige instructies toont in plaats van "we openen het scherm".
      setOemOpenResult(null);
    }
    // Modal blijft open — gebruiker moet expliciet bevestigen of overslaan.
  }, []);

  // AUTO-OPEN OEM: zodra de OEM-modal zichtbaar wordt voor Samsung openen we
  // het "Nooit sluimerende apps"-scherm automatisch — zonder dat de gebruiker
  // op een knop hoeft te tikken. De modal blijft op de achtergrond zichtbaar
  // als instructie-overlay; de gebruiker ziet hem zodra hij terugkomt uit de
  // Samsung-instellingen en kan dan "Ik heb het toegevoegd" tikken.
  useEffect(() => {
    if (!showOemModal) return;
    if (Platform.OS !== "android") return;
    if (oemInfo?.displayName !== "Samsung") return;
    // Korte vertraging zodat de modal eerst volledig gerenderd is voordat
    // Android de intent afvuurt (anders kan de transitie-animatie glitchen).
    const t = setTimeout(() => {
      void handleOpenOemSettings();
    }, 600);
    return () => clearTimeout(t);
  }, [showOemModal, oemInfo, handleOpenOemSettings]);

  // BackHandler: wanneer de hard-gate open is mag de back-knop NIET de modal
  // sluiten. We onderscheppen hem en doen niets — de gebruiker moet via
  // "Open instellingen" óf "Sluit app" door.
  //
  // NB: we koppelen de listener aan zowel showBatteryGate als showOemModal
  // zodat een snelle close+reopen race nooit een venster opent waarin back
  // de modal alsnog kan sluiten.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    if (!showBatteryGate && !showOemModal) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      // Hard-gate: alle back-events onderscheppen.
      // OEM-modal: idem, gebruiker moet via "Sla over" / "Open …" door.
      return true;
    });
    return () => sub.remove();
  }, [showBatteryGate, showOemModal]);

  // ── Bridge events: native → WebView ─────────────────────────────────────
  // Subscribet op bridge-events (onLocationPosted, onLocationPostError,
  // onSupabaseTokenRefreshed, onAuthExpired) en injecteert ze als
  // CustomEvents in de WebView zodat de Lovable webapp ze kan verwerken.
  // Werkt alleen als de WebView geladen is en de app in de voorgrond staat.
  useEffect(() => {
    const inject = (js: string) => {
      webViewRef.current?.injectJavaScript(js + "\ntrue;");
    };

    const unsubs = [
      onBridgeEvent("onLocationPosted", (payload) => {
        inject(
          `window.dispatchEvent(new CustomEvent('onLocationPosted',{detail:${JSON.stringify(payload)}}));`,
        );
      }),
      onBridgeEvent("onLocationPostError", (payload) => {
        inject(
          `window.dispatchEvent(new CustomEvent('onLocationPostError',{detail:${JSON.stringify(payload)}}));`,
        );
      }),
      onBridgeEvent("onSupabaseTokenRefreshed", (payload) => {
        inject(
          `window.dispatchEvent(new CustomEvent('onSupabaseTokenRefreshed',{detail:${JSON.stringify(payload)}}));`,
        );
      }),
      onBridgeEvent("onAuthExpired", () => {
        inject(
          `try{if(window.CMDS_NATIVE&&typeof window.CMDS_NATIVE.onAuthExpired==='function')window.CMDS_NATIVE.onAuthExpired();}catch(e){}` +
            `window.dispatchEvent(new CustomEvent('onAuthExpired',{detail:{}}));`,
        );
      }),
    ];

    return () => unsubs.forEach((fn) => fn());
  }, []);

  // ── Native Kotlin GPS-service events → WebView ────────────────────────────
  // Subscribet op events van de native CmdsLocation module en stuurt ze als
  // CustomEvents naar de WebView. Dit is een aanvulling op de TS bridge-events
  // (lib/bridgeEvents.ts): de native module loopt altijd, ook als de JS
  // background task gestopt is.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const inject = (js: string) => {
      webViewRef.current?.injectJavaScript(js + "\ntrue;");
    };
    const subs = [
      CmdsLocation.addListener("onLocationPosted", (payload) => {
        inject(
          `window.dispatchEvent(new CustomEvent('onLocationPosted',{detail:${JSON.stringify(payload)}}));`,
        );
      }),
      CmdsLocation.addListener("onLocationPostError", (payload) => {
        inject(
          `window.dispatchEvent(new CustomEvent('onLocationPostError',{detail:${JSON.stringify(payload)}}));`,
        );
      }),
      CmdsLocation.addListener("onServiceStateChanged", (payload) => {
        inject(
          `window.dispatchEvent(new CustomEvent('onServiceStateChanged',{detail:${JSON.stringify(payload)}}));`,
        );
      }),
      CmdsLocation.addListener("onSupabaseTokenRefreshed", (payload) => {
        // Schrijf de verse tokens naar AsyncStorage zodat de JS GPS-laag
        // (backgroundLocation.ts) direct met het nieuwe token werkt.
        const p = payload as {
          accessToken?: string;
          refreshToken?: string;
          expiresAt?: number;
        };
        if (p.accessToken && p.refreshToken && p.expiresAt) {
          AsyncStorage.multiSet([
            ["cmds.supabase.access_token", p.accessToken],
            ["cmds.supabaseRefreshToken", p.refreshToken],
            ["cmds.supabaseTokenExpiresAt", String(p.expiresAt)],
          ]).catch(() => undefined);
        }
        // Injecteer setSession() in de WebView zodat de Supabase JS-client
        // het nieuwe token overneemt en NIET zelf opnieuw gaat refreshen —
        // dit is de fix voor de refresh-token race (reproductie #2).
        const safeAt = JSON.stringify(p.accessToken ?? "");
        const safeRt = JSON.stringify(p.refreshToken ?? "");
        const safeExp = Number(p.expiresAt ?? 0);
        inject(
          `(async function(){try{` +
            // 1. window.CMDS_NATIVE.onSupabaseTokenRefreshed — primaire hook
            //    die de webapp (src/lib/cmdsNative.ts) al heeft klaarstaan.
            //    Roept intern supabase.auth.setSession() aan en werkt de UI bij.
            `try{` +
            `  window.CMDS_NATIVE?.onSupabaseTokenRefreshed?.({` +
            `    accessToken:${safeAt},` +
            `    refreshToken:${safeRt},` +
            `    expiresAt:${safeExp},` +
            `    userId:null` +
            `  });` +
            `}catch(e){}` +
            // 2. Belt-and-suspenders: setSession rechtstreeks voor het geval
            //    de webapp de hook niet registreerde of anders heet.
            `var c=window.__supabase??window.supabase??null;` +
            `if(c&&c.auth&&typeof c.auth.setSession==='function'){` +
            `  try{await c.auth.setSession({access_token:${safeAt},refresh_token:${safeRt}});}catch(e){}` +
            `}` +
            `}catch(e){}` +
            // 3. cmds-native-session CustomEvent — webapp luistert hierop bij
            //    elke visibility/focus-change als push-mechanisme naast de pull
            //    via getStoredSession(). Beide dekken hetzelfde gebruik-geval:
            //    WebView Supabase-client synchroon houden met de native token.
            `window.dispatchEvent(new CustomEvent('cmds-native-session',{detail:{accessToken:${safeAt},refreshToken:${safeRt},expiresAt:${safeExp}}}));` +
            `window.dispatchEvent(new CustomEvent('onSupabaseTokenRefreshed',{detail:${JSON.stringify(payload)}}));` +
            `})();`,
        );
      }),
      CmdsLocation.addListener("onAuthExpired", () => {
        inject(
          `try{if(window.CMDS_NATIVE&&typeof window.CMDS_NATIVE.onAuthExpired==='function')window.CMDS_NATIVE.onAuthExpired();}catch(e){}` +
            `window.dispatchEvent(new CustomEvent('onAuthExpired',{detail:{}}));`,
        );
      }),
    ].filter(Boolean);
    return () => subs.forEach((sub) => sub?.remove());
  }, []);

  // De vroegere Alert.alert("Houd CMDS draaien", ...) is bewust verwijderd:
  // de hard-gate Modal hieronder vervangt hem volledig en kent geen "Later"
  // optie meer. recheckBatteryGate() (zie boven) opent de modal automatisch
  // wanneer permissions granted zijn en de battery-opt vrijstelling ontbreekt.

  // Foreground GPS watcher: continuously push fresh coordinates into the
  // WebView and throttle-POST to /ingest-location every ~10s.
  // The setInterval(10s) ticker has been removed — the watcher callback
  // drives both the WebView injection and the POST to avoid double-triggers.
  //
  // Privacy-gate: start pas als de gebruiker is ingelogd én een eenheid heeft
  // gekoppeld (bridgeUnitId). Zonder actieve eenheid geen locatiedata.
  useEffect(() => {
    if (permissionState !== "granted" || !appActive || Platform.OS === "web" || !bridgeUnitId)
      return;

    let cancelled = false;
    let subscription: Location.LocationSubscription | null = null;

    (async () => {
      try {
        subscription = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.High,
            timeInterval: 5_000,
            distanceInterval: 0,
          },
          (location) => {
            if (cancelled) return;

            // Keep the shared module-level cache fresh for the background task.
            updateLastKnownLocation(location);

            // Throttled POST (≈every 10s) — replaces the old setInterval tick.
            postForegroundLocation(location).catch((e) =>
              console.log(`[CMDS-GPS] foreground watcher POST error: ${e}`),
            );

            // Inject coordinates into the WebView so cmdsevent.nl can read them.
            const coords = {
              latitude: location.coords.latitude,
              longitude: location.coords.longitude,
              accuracy: location.coords.accuracy,
              altitude: location.coords.altitude,
              altitudeAccuracy: location.coords.altitudeAccuracy,
              speed: location.coords.speed,
              heading: location.coords.heading,
              timestamp: location.timestamp,
            };
            const js = `
              if (window.CMDS_NATIVE && window.CMDS_NATIVE._receiveLocation) {
                window.CMDS_NATIVE._receiveLocation(${JSON.stringify(coords)});
              }
              true;
            `;
            webViewRef.current?.injectJavaScript(js);
          },
        );
      } catch {
        // Ignore — the background task will still keep posting updates.
      }
    })();

    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [permissionState, appActive, bridgeUnitId]);

  const handleNavigationStateChange = useCallback(
    (navState: WebViewNavigation) => {
      setCanGoBack(navState.canGoBack);
    },
    [],
  );

  const handleShouldStartLoadWithRequest = useCallback(
    (request: { url: string }) => {
      const { url } = request;
      if (url.startsWith("about:") || url.startsWith("blob:")) {
        return true;
      }
      if (url.startsWith("http://") || url.startsWith("https://")) {
        try {
          const { hostname } = new URL(url);
          if (hostname === "app.cmdsevent.nl") return true;
        } catch {
          // Malformed URL — open externally
        }
      }
      Linking.openURL(url).catch(() => undefined);
      return false;
    },
    [],
  );

  const handleWebViewMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      const message = JSON.parse(event.nativeEvent.data);
      if (!message || typeof message !== "object") return;

      if (message.type === "unit_linked") {
        const unitId =
          typeof message.unitId === "string" && message.unitId.length > 0
            ? message.unitId
            : null;
        if (!unitId) return;
        void logIngest("bridge_event", {
          bridgeEvent: "onUnitLinked",
          unitId,
          source: message.callSign ?? null,
        });
        // Re-check battery optimalisatie bij elke unit-koppeling via de
        // native roundtrip — herbruikt de hard-gate logica zodat de modal
        // direct verschijnt als blijkt dat exemption inmiddels weg is.
        void recheckBatteryGate();
        const now = new Date().toISOString();
        const pairs: [string, string][] = [
          ["cmds_active_unit_id", unitId],
          ["cmds_unit_linked_at", now],
        ];
        if (typeof message.callSign === "string")
          pairs.push(["cmds_active_unit_call_sign", message.callSign]);
        if (typeof message.eventId === "string")
          pairs.push(["cmds_active_unit_event_id", message.eventId]);
        if (typeof message.organizationId === "string")
          pairs.push(["cmds_active_organization_id", message.organizationId]);
        // Synchrone state-updates: kunnen direct, blokkeren niets.
        invalidateLinkedUnitCache();
        setBridgeUnitId(unitId);
        setBridgeCallSign(
          typeof message.callSign === "string" ? message.callSign : null,
        );
        setUnitOrgId(
          typeof message.organizationId === "string"
            ? message.organizationId
            : null,
        );
        console.log(
          `[CMDS-BRIDGE] unit_linked → unitId=${unitId} callSign=${message.callSign ?? "-"} eventId=${message.eventId ?? "-"} orgId=${message.organizationId ?? "-"}`,
        );
        // KRITIEK: await de AsyncStorage-write vóór locatiediensten starten.
        // Zonder await kan de foreground GPS-watcher (5s) of het background
        // task een POST doen terwijl cmds_active_unit_id nog null is →
        // bridge path wordt gemist → whoami-unit fallback → "geen gekoppelde
        // eenheid" skip. Door te wachten garanderen we dat de allereerste POST
        // al via de bridge path gaat (direct POST met unit_id, geen whoami).
        ;(async () => {
          await AsyncStorage.multiSet(pairs);

          // Start locatiediensten PAS na de write — beide services lezen
          // cmds_active_unit_id uit AsyncStorage bij hun eerste POST.
          startBackgroundLocation(
            typeof message.callSign === "string" && message.callSign.length > 0
              ? message.callSign
              : undefined,
          ).catch(() => undefined);

          // Start de native Kotlin GPS-service die onafhankelijk van de
          // JS-runtime draait — primaire fix voor "stilte met scherm aan".
          const [[, accessToken], [, refreshToken], [, expiresAtRaw]] =
            await AsyncStorage.multiGet([
              "cmds.supabase.access_token",
              "cmds.supabaseRefreshToken",
              "cmds.supabaseTokenExpiresAt",
            ]);
          if (!accessToken || !refreshToken) return;
          await CmdsLocation.startService({
            callSign:
              typeof message.callSign === "string" && message.callSign.length > 0
                ? message.callSign
                : "Eenheid",
            unitId,
            eventId:
              typeof message.eventId === "string" ? message.eventId : null,
            organizationId:
              typeof message.organizationId === "string"
                ? message.organizationId
                : null,
            accessToken,
            refreshToken,
            expiresAt: expiresAtRaw ? Number(expiresAtRaw) : 0,
          });
        })().catch(() => undefined);
      } else if (message.type === "unit_unlinked") {
        void logIngest("bridge_event", { bridgeEvent: "onUnitUnlinked" });
        const now = new Date().toISOString();
        AsyncStorage.multiRemove([
          "cmds_active_unit_id",
          "cmds_active_unit_call_sign",
          "cmds_active_unit_event_id",
          "cmds_active_organization_id",
        ]).catch(() => undefined);
        AsyncStorage.setItem("cmds_unit_unlinked_at", now).catch(
          () => undefined,
        );
        setBridgeUnitId(null);
        setBridgeCallSign(null);
        setUnitOrgId(null);
        console.log("[CMDS-BRIDGE] unit_unlinked → GPS gestopt");
        stopBackgroundLocation().catch(() => undefined);
        CmdsLocation.stopService().catch(() => undefined);
      } else if (message.type === "auth_cleared") {
        void logIngest("bridge_event", { bridgeEvent: "onAuthCleared" });
        // Wis zowel tokens ALS unit-IDs. Zonder dit blijft cmds_active_unit_id
        // in AsyncStorage staan waardoor de autostart-recovery bij een app-resume
        // de Kotlin service en Expo background task opnieuw zou starten — ook voor
        // een bewust uitgelogde gebruiker.
        AsyncStorage.multiRemove([
          "cmds.supabase.access_token",
          "cmds.supabaseRefreshToken",
          "cmds.supabaseTokenExpiresAt",
          "cmds_supabase_user_id",
          "cmds_active_unit_id",
          "cmds_active_unit_call_sign",
          "cmds_active_unit_event_id",
          "cmds_active_organization_id",
        ]).catch(() => undefined);
        updateAccessToken(null);
        setBridgeUnitId(null);
        setBridgeCallSign(null);
        setUnitOrgId(null);
        stopBackgroundLocation().catch(() => undefined);
        CmdsLocation.stopService().catch(() => undefined);
        console.log("[CMDS-BRIDGE] auth_cleared → GPS gestopt + tokens + unit gewist");
      } else if (message.type === "start_gps") {
        startBackgroundLocation().catch(() => undefined);
      } else if (message.type === "stop_gps") {
        stopBackgroundLocation().catch(() => undefined);
      } else if (message.type === "supabase_token") {
        const token =
          typeof message.token === "string" && message.token.length > 0
            ? message.token
            : null;

        // token=null = web logout. Lovable has no onAuthCleared call, so we
        // must clean up native state here: stop GPS + clear unit/token keys.
        if (!token) {
          void logIngest("bridge_event", { bridgeEvent: "supabase_token_cleared" });
          AsyncStorage.multiRemove([
            "cmds_active_unit_id",
            "cmds_active_unit_call_sign",
            "cmds_active_unit_event_id",
            "cmds_active_organization_id",
            "cmds.supabase.access_token",
            "cmds.supabaseRefreshToken",
            "cmds.supabaseTokenExpiresAt",
            "cmds_supabase_user_id",
          ]).catch(() => undefined);
          updateAccessToken(null);
          setBridgeUnitId(null);
          setBridgeCallSign(null);
          setUnitOrgId(null);
          setTokenUserId(null);
          setTokenExpiresAt(null);
          stopBackgroundLocation().catch(() => undefined);
          CmdsLocation.stopService().catch(() => undefined);
          return;
        }

        // Token aanwezig → opslaan en linked-status herchecken zodat de
        // background task direct met het verse antwoord verder kan.
        setSupabaseAccessToken(token)
          .then(async () => {
            const status = await fetchLinkedUnitStatus(token);
            const patch = diagnosticsPatchFromLinkedStatus(status);
            const current = await getDiagnostics();
            setDiagnostics({ ...current, ...patch });
          })
          .catch(() => undefined);
      } else if (message.type === "token_refreshed") {
        // Fired by window.CMDS_NATIVE.onSupabaseTokenRefreshed() — Lovable
        // webapp pushes the fresh token the moment Supabase auto-refreshes,
        // so the native POST loop gets the new token without waiting for the
        // next syncToken polling tick.
        void logIngest("token_refresh", {
          bridgeEvent: "onSupabaseTokenRefreshed",
          tokenExpiresIn:
            (message.payload as { expiresAt?: number } | null)?.expiresAt !=
            null
              ? Math.round(
                  ((message.payload as { expiresAt: number }).expiresAt *
                    1000 -
                    Date.now()) /
                    1000,
                )
              : undefined,
        });
        const payload = message.payload as {
          accessToken?: string;
          refreshToken?: string | null;
          expiresAt?: number | null;
        } | null;
        const freshToken =
          typeof payload?.accessToken === "string" &&
          payload.accessToken.length > 0
            ? payload.accessToken
            : null;
        if (!freshToken) return;

        // Update in-memory cache immediately — no AsyncStorage round-trip
        // needed before the next POST tick.
        updateAccessToken(freshToken);
        // Sync naar native Kotlin token-manager zodat de GPS-service
        // niet op een verlopen token blijft draaien.
        if (
          typeof payload?.refreshToken === "string" &&
          payload.expiresAt != null
        ) {
          CmdsLocation.updateTokens(
            freshToken,
            payload.refreshToken,
            payload.expiresAt,
          ).catch(() => undefined);
        }

        // Persist everything to AsyncStorage in the background.
        (async () => {
          await setSupabaseAccessToken(freshToken);
          if (typeof payload?.refreshToken === "string") {
            await AsyncStorage.setItem(
              "cmds.supabaseRefreshToken",
              payload.refreshToken,
            );
          }
          if (payload?.expiresAt != null) {
            await AsyncStorage.setItem(
              "cmds.supabaseTokenExpiresAt",
              String(payload.expiresAt),
            );
          }
          if (typeof (payload as { userId?: string })?.userId === "string") {
            await AsyncStorage.setItem(
              "cmds_supabase_user_id",
              (payload as { userId: string }).userId,
            );
          }
          // Re-check linked unit so the new token is validated immediately.
          const status = await fetchLinkedUnitStatus(freshToken);
          const patch = diagnosticsPatchFromLinkedStatus(status);
          const current = await getDiagnostics();
          setDiagnostics({ ...current, ...patch });
        })().catch(() => undefined);
      } else if (message.type === "get_stored_session") {
        // WebView vraagt om de huidige native sessie (pull-mechanisme).
        // Wordt aangeroepen via window.CMDS_NATIVE.getStoredSession() bij elke
        // visibility/focus-change om de WebView Supabase-client synchroon te
        // houden met de native shell die het token beheert en ververst.
        const reqId =
          typeof message.reqId === "string" && message.reqId.length > 0
            ? message.reqId
            : null;
        if (reqId) {
          void (async () => {
            const [[, accessToken], [, refreshToken], [, expiresAtRaw]] =
              await AsyncStorage.multiGet([
                "cmds.supabase.access_token",
                "cmds.supabaseRefreshToken",
                "cmds.supabaseTokenExpiresAt",
              ]);
            const result = accessToken
              ? {
                  accessToken,
                  refreshToken: refreshToken ?? "",
                  expiresAt: expiresAtRaw ? Number(expiresAtRaw) : null,
                }
              : null;
            const safeResult = JSON.stringify(result);
            const safeEventName = JSON.stringify(
              "cmds-stored-session-" + reqId,
            );
            webViewRef.current?.injectJavaScript(
              `window.dispatchEvent(new CustomEvent(${safeEventName},{detail:${safeResult}}));true;`,
            );
          })();
        }
      } else if (message.type === "show_notification") {
        void (async () => {
          try {
            // Vraag rechten aan als die er nog niet zijn (Android 13+ vereist dit).
            // De Kotlin IncidentPoller toont de feitelijke notificatie; zonder
            // POST_NOTIFICATIONS permission (Android 13+) werkt dat ook niet.
            // Cast naar Record omdat expo-notifications v56 PermissionResponse.granted
            // niet via TypeScript exposed — runtime-waarde is wel aanwezig.
            const perms = (await Notifications.getPermissionsAsync()) as unknown as Record<string, unknown>;
            if (perms["granted"] !== true) {
              await Notifications.requestPermissionsAsync();
            }

            // Valideer geluidsnaam en sla op in Kotlin LocationStore zodat
            // IncidentPoller het juiste custom kanaal aanmaakt bij elke service-start.
            // De notificatie zelf wordt door de Kotlin poller getoond (niet hier),
            // om dubbele meldingen te voorkomen.
            const VALID_SOUNDS = [
              "cmds_alert",
              "cmds_siren",
              "cmds_chime",
              "cmds_radio",
              "cmds_pager",
            ] as const;

            const rawSound =
              typeof message.sound === "string"
                ? message.sound.replace(/\.wav$/i, "")
                : "cmds_alert";
            const soundId = (VALID_SOUNDS as readonly string[]).includes(rawSound)
              ? rawSound
              : "cmds_alert";

            await CmdsLocation.setNotificationSound(soundId);

            void logIngest("bridge_event", {
              bridgeEvent: "showNotification",
              source: typeof message.notifType === "string" ? message.notifType : "unit-coupled",
              unitId: typeof message.incidentId === "string" ? message.incidentId : null,
            });
          } catch {
            // Stilletjes negeren.
          }
        })();
      }
    } catch {
      // Ignore malformed messages.
    }
  }, []);

  // Notificatie tap-handler: bij tikken op een melding stuurt de native
  // shell een CustomEvent terug naar de WebView zodat de webapp kan
  // navigeren naar de juiste pagina.
  useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener(
      (response) => {
        const data = response.notification.request.content.data as {
          incidentId?: string;
          type?: string;
        } | null;
        const incidentId = data?.incidentId ?? "";
        const type = data?.type ?? "unit-coupled";
        const safeDetail = JSON.stringify({ incidentId, type });
        webViewRef.current?.injectJavaScript(
          `window.dispatchEvent(new CustomEvent('cmds-native-notification-tap',{detail:${safeDetail}}));true;`,
        );
      },
    );
    return () => subscription.remove();
  }, []);

  const openSettings = useCallback(() => {
    Linking.openSettings().catch(() => undefined);
  }, []);

  const runTestPing = useCallback(async () => {
    setTestRunning(true);
    setTestResult(null);
    try {
      const result = await sendTestPing();
      if (result.skipped) {
        setTestResult(
          `↷ Overgeslagen — ${result.error ?? result.skipReason ?? "onbekend"}`,
        );
      } else if (result.ok) {
        setTestResult(
          `✓ OK (HTTP ${result.status}) — eenheid: ${result.linkedCallSign ?? "?"}\n${result.body || ""}`,
        );
      } else {
        setTestResult(
          `✗ Mislukt — ${result.error ?? "onbekende fout"}\n${result.body || ""}`,
        );
      }
      await refreshDiagnostics();
    } finally {
      setTestRunning(false);
    }
  }, [refreshDiagnostics]);

  const handleClearDiagnostics = useCallback(async () => {
    await clearDiagnostics();
    setTestResult(null);
    await refreshDiagnostics();
  }, [refreshDiagnostics]);

  // Eén canonical handler voor het openen van het Android battery-opt
  // dialog/settings. Gebruikt door:
  //   1. de hard-gate Modal ("Open instellingen")
  //   2. de Diagnose-knop "Negeer batterijoptimalisatie"
  // Bron-van-waarheid voor de modal-state is recheckBatteryGate(), die
  // automatisch draait bij elke appActive transitie via PowerManager.
  const handleOpenBatterySettings = useCallback(async () => {
    await requestIgnoreBatteryOptimizations();
  }, []);

  const handleExitApp = useCallback(() => {
    if (Platform.OS === "android") {
      BackHandler.exitApp();
    }
  }, []);

  // OEM-modal acties (handleOpenOemSettings staat hogerop, vóór de
  // auto-open useEffect die hem als dependency gebruikt).
  const handleConfirmOemDone = useCallback(async () => {
    await markOemInstructionsDone();
    setOemOpenResult(null);
    setShowOemModal(false);
  }, []);

  const handleSkipOemModal = useCallback(async () => {
    // Expliciete "Sla over" — gebruiker maakt bewust de keuze om
    // niet door te zetten. Markeer als done zodat we niet doorblijven
    // pushen op een gebruiker die het echt niet wil.
    await markOemInstructionsDone();
    setOemOpenResult(null);
    setShowOemModal(false);
  }, []);

  const handleOpenAppSettings = useCallback(async () => {
    await openAppDetailsSettings();
  }, []);

  const showPinInstructions = useCallback(() => {
    Alert.alert(
      "CMDS vastpinnen",
      "Zo blijft CMDS draaien wanneer je 'alle apps sluiten' veegt:\n\n" +
        "1. Open je multitasking-overzicht (de knop met de drie streepjes / vierkant, of veeg vanaf onder en houd vast).\n" +
        "2. Tik op het CMDS-icoon bovenaan de kaart.\n" +
        "3. Kies 'Vastzetten' of 'Pin'.\n\n" +
        "Mocht je deze optie niet zien, sta hem dan eerst aan in:\n" +
        "Instellingen → Beveiliging → App vastzetten.",
      [{ text: "Begrepen" }],
    );
  }, []);

  // Geaggregeerde status voor de statusknop kleur.
  // BELANGRIJK: useMemo is een hook en moet VOOR alle vroege returns staan
  // (Rules of Hooks) — anders crasht React zodra permissionState verandert.
  // Rood (error):    service gestopt, geen token, geen unit, of achtergrond-GPS uit
  // Oranje (warning): batterij-optimalisatie actief (Android-only)
  // Groen (ok):      alle vijf condities gezond
  const statusLevel = useMemo<"ok" | "warning" | "error">(() => {
    const hasToken = !!diagnostics && diagnostics.lastTokenLength > 0;
    const hasUnit = !!bridgeCallSign;
    const bgGpsOk = bgPermStatus === "GRANTED";
    if (!serviceActive || !hasToken || !hasUnit || !bgGpsOk) return "error";
    if (Platform.OS === "android" && !batteryOptIgnored) return "warning";
    return "ok";
  }, [serviceActive, diagnostics, bridgeCallSign, batteryOptIgnored, bgPermStatus]);

  if (permissionState === "checking") {
    return (
      <View style={[styles.center, { paddingTop: insets.top }]}>
        <ActivityIndicator size="large" color="#3b82f6" />
        <Text style={styles.loadingText}>Locatietoegang voorbereiden...</Text>
      </View>
    );
  }

  if (permissionState === "denied" || permissionState === "background-denied") {
    return (
      <View
        style={[
          styles.center,
          { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 },
        ]}
      >
        <Text style={styles.title}>Locatietoegang vereist</Text>
        <Text style={styles.body}>
          {permissionState === "background-denied"
            ? 'Sta locatie "Altijd toestaan" toe zodat de app op de achtergrond GPS kan delen met cmdsevent.nl.'
            : "Deze app heeft locatietoegang nodig om correct te werken met cmdsevent.nl."}
        </Text>

        <TouchableOpacity
          style={styles.primaryButton}
          onPress={requestPermissions}
          activeOpacity={0.85}
        >
          <Text style={styles.primaryButtonText}>Opnieuw proberen</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.secondaryButton}
          onPress={openSettings}
          activeOpacity={0.85}
        >
          <Text style={styles.secondaryButtonText}>Open instellingen</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (Platform.OS === "web" || !WebView) {
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        {/* @ts-ignore iframe is web-only */}
        <iframe
          src={TARGET_URL}
          style={{
            flex: 1,
            border: "none",
            width: "100%",
            height: "100%",
            backgroundColor: "#ffffff",
          }}
          title="cmds.nl"
        />
      </View>
    );
  }

  const linkedLabel = linkedStatusLabel(diagnostics);

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <WebView
        ref={webViewRef}
        source={{ uri: TARGET_URL }}
        style={styles.webview}
        originWhitelist={["*"]}
        javaScriptEnabled
        domStorageEnabled
        thirdPartyCookiesEnabled
        sharedCookiesEnabled
        geolocationEnabled
        allowsBackForwardNavigationGestures
        pullToRefreshEnabled
        setSupportMultipleWindows={false}
        mediaPlaybackRequiresUserAction={false}
        injectedJavaScript={INJECTED_BRIDGE}
        injectedJavaScriptBeforeContentLoaded={INJECTED_BRIDGE}
        onMessage={handleWebViewMessage}
        onLoadEnd={() => setHasLoadedOnce(true)}
        onLoadProgress={({ nativeEvent }) => {
          if (nativeEvent.progress >= 0.7) setHasLoadedOnce(true);
        }}
        onNavigationStateChange={handleNavigationStateChange}
        onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
      />

      {!hasLoadedOnce && (
        <View style={styles.loadingOverlay} pointerEvents="none">
          <ActivityIndicator size="large" color="#3b82f6" />
        </View>
      )}

      {/* De legacy waarschuwingsbanner is verwijderd: de hard-gate Modal
          hieronder is nu de enige source-of-truth voor de battery-opt UX. */}

      {/* ── HARD GATE: blokkerende batterijoptimalisatie modal ─────── */}
      {/* Geen sluit-knop, geen "Later". Alleen "Open instellingen" of */}
      {/* "Sluit app". onRequestClose blokkeert ook de back-knop.       */}
      <Modal
        visible={showBatteryGate}
        animationType="fade"
        transparent={false}
        onRequestClose={() => {
          /* opzettelijk niets — back-knop mag de gate niet sluiten */
        }}
      >
        <View
          style={[
            styles.gateContainer,
            { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 },
          ]}
        >
          <View style={styles.gateContent}>
            <Text style={styles.gateIcon}>🚨</Text>
            <Text style={styles.gateTitle}>
              Batterijoptimalisatie blokkeert CMDS
            </Text>
            <Text style={styles.gateBody}>
              CMDS moet uitgesloten zijn van batterijoptimalisatie. Anders stopt
              Android de GPS-tracking zodra je scherm uit gaat — de meldkamer
              ziet jouw eenheid dan vastzitten op één plek.
            </Text>
            <Text style={styles.gateBody}>
              Tik op{" "}
              <Text style={styles.gateBold}>Open instellingen</Text> en kies bij
              de vraag <Text style={styles.gateBold}>Toestaan</Text>. CMDS
              controleert daarna automatisch of het gelukt is.
            </Text>
            <Text style={styles.gateBodySmall}>
              Lukt het niet? Sluit de app en probeer het opnieuw — je kunt CMDS
              pas gebruiken nadat de vrijstelling actief is.
            </Text>
          </View>
          <View style={styles.gateButtons}>
            <TouchableOpacity
              style={styles.gatePrimaryButton}
              onPress={handleOpenBatterySettings}
              activeOpacity={0.85}
            >
              <Text style={styles.gatePrimaryText}>Open instellingen</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.gateSecondaryButton}
              onPress={handleExitApp}
              activeOpacity={0.85}
            >
              <Text style={styles.gateSecondaryText}>Sluit app</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ── OEM-vervolgstap modal (Samsung/Xiaomi/Huawei/etc) ──────── */}
      <Modal
        visible={showOemModal}
        animationType="slide"
        transparent={false}
        onRequestClose={handleSkipOemModal}
      >
        <View
          style={[
            styles.gateContainer,
            { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 },
          ]}
        >
          <View style={styles.gateContent}>
            <Text style={styles.gateIcon}>⚙️</Text>
            <Text style={styles.gateTitle}>
              {oemInfo?.displayName ?? "OEM"} extra stap
            </Text>
            {oemOpenResult === null ? (
              // Nog niet geprobeerd / auto-open loopt
              <>
                <Text style={styles.gateBody}>
                  Op {oemInfo?.displayName ?? "dit toestel"} is
                  batterijoptimalisatie uitschakelen NIET genoeg. We openen het
                  juiste scherm automatisch voor je…
                </Text>
                <Text style={styles.gateBodySmall}>
                  Lukt dat niet? Tik op de knop hieronder om het handmatig te
                  openen. Kom je er niet uit, sla het dan over.
                </Text>
              </>
            ) : oemOpenResult === "samsung" ? (
              // Samsung "Nooit sluimerende apps"-scherm of equivalent direct geopend
              <>
                <Text style={styles.gateBody}>
                  Het juiste scherm is geopend — volg de instructie hieronder:
                </Text>
                <Text style={styles.gateBodyInstructions}>
                  {oemInfo?.instructions ?? ""}
                </Text>
                <Text style={styles.gateBodySmall}>
                  Zie je het scherm niet? Tik op de knop hieronder om het
                  opnieuw te openen.
                </Text>
              </>
            ) : oemInfo?.displayName === "Samsung" ? (
              // Samsung maar alleen generieke fallback geopend → handmatig pad tonen
              <>
                <Text style={styles.gateBody}>
                  Het Samsung-scherm kon niet automatisch worden geopend. Volg
                  dit pad handmatig:
                </Text>
                <Text style={styles.gateBodyInstructions}>
                  Instellingen {"→"} Apparaatonderhoud {"→"} Batterij {"→"}{" "}
                  App-energiebeheer {"→"} Nooit sluimerend {"→"} + {"→"} CMDS
                </Text>
                <Text style={styles.gateBodySmall}>
                  Staat CMDS niet in de lijst? Dan is de app al beschermd via
                  stap 2 — tik dan op {'"'}Ik heb het toegevoegd{'"'}.
                </Text>
              </>
            ) : oemOpenResult === "fallback" ? (
              // Andere OEM: hun eigen instellingen-scherm is geopend
              <>
                <Text style={styles.gateBody}>
                  Het juiste scherm is geopend — volg de instructie hieronder:
                </Text>
                <Text style={styles.gateBodyInstructions}>
                  {oemInfo?.instructions ?? ""}
                </Text>
                <Text style={styles.gateBodySmall}>
                  Zie je het scherm niet? Tik op de knop hieronder om het
                  opnieuw te openen.
                </Text>
              </>
            ) : (
              // Andere OEM: alleen generieke fallback geopend
              <>
                <Text style={styles.gateBody}>
                  We hebben een instellingen-scherm geopend — volg de instructie
                  hieronder of navigeer handmatig:
                </Text>
                <Text style={styles.gateBodyInstructions}>
                  {oemInfo?.instructions ?? ""}
                </Text>
                <Text style={styles.gateBodySmall}>
                  Kom je er niet uit? Sla het dan over en pas het later
                  handmatig aan.
                </Text>
              </>
            )}
          </View>
          <View style={styles.gateButtons}>
            <TouchableOpacity
              style={styles.gatePrimaryButton}
              onPress={handleOpenOemSettings}
              activeOpacity={0.85}
            >
              <Text style={styles.gatePrimaryText}>
                Open {oemInfo?.displayName ?? "OEM"}-instellingen
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.gateConfirmButton}
              onPress={handleConfirmOemDone}
              activeOpacity={0.85}
            >
              <Text style={styles.gateConfirmText}>Ik heb het toegevoegd</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.gateSecondaryButton}
              onPress={handleSkipOemModal}
              activeOpacity={0.85}
            >
              <Text style={styles.gateSecondaryText}>Sla over</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ── Productie-statusknop ─────────────────────────────────────── */}
      <TouchableOpacity
        style={[
          styles.statusButton,
          {
            bottom: insets.bottom + 16,
            backgroundColor:
              statusLevel === "ok"
                ? "#16a34a"
                : statusLevel === "warning"
                  ? "#d97706"
                  : "#dc2626",
          },
        ]}
        onPress={() => {
          void refreshDiagnostics();
          void isBatteryOptIgnoredNative().then((ok) =>
            setBatteryOptIgnored(ok),
          );
          void Location.getBackgroundPermissionsAsync().then((p) =>
            setBgPermStatus(p.status === "granted" ? "GRANTED" : "DENIED"),
          );
          setShowStatusModal(true);
        }}
        activeOpacity={0.75}
      >
        <Text style={styles.statusButtonDot}>●</Text>
      </TouchableOpacity>

      {/* ── Productie status modal ───────────────────────────────────── */}
      <Modal
        visible={showStatusModal}
        animationType="slide"
        transparent={true}
        onRequestClose={() => setShowStatusModal(false)}
      >
        <View style={styles.statusModalOverlay}>
          <View
            style={[
              styles.statusModalCard,
              { paddingBottom: insets.bottom + 20 },
            ]}
          >
            <View style={styles.statusModalHeader}>
              <Text style={styles.statusModalTitle}>Status CMDS</Text>
              <TouchableOpacity
                onPress={() => setShowStatusModal(false)}
                style={styles.statusModalClose}
                activeOpacity={0.75}
              >
                <Text style={styles.statusModalCloseText}>✕</Text>
              </TouchableOpacity>
            </View>

            <StatusRow
              label="GPS-service"
              value={serviceActive ? "Actief" : "Gestopt"}
              level={serviceActive ? "ok" : "error"}
            />
            <StatusRow
              label="Aanmelden"
              value={
                diagnostics && diagnostics.lastTokenLength > 0
                  ? "Ingelogd"
                  : "Niet ingelogd"
              }
              level={
                diagnostics && diagnostics.lastTokenLength > 0 ? "ok" : "error"
              }
            />
            <StatusRow
              label="Eenheid"
              value={
                bridgeCallSign
                  ? bridgeCallSign
                  : "Geen eenheid gekoppeld"
              }
              level={bridgeCallSign ? "ok" : "warning"}
            />
            <StatusRow
              label="Achtergrond-GPS"
              value={bgPermStatus === "GRANTED" ? "Ingeschakeld" : "Uitgeschakeld"}
              level={bgPermStatus === "GRANTED" ? "ok" : "error"}
            />
            <StatusRow
              label="Batterij-optimalisatie"
              value={
                Platform.OS !== "android"
                  ? "Niet van toepassing"
                  : batteryOptIgnored
                    ? "Uitgeschakeld \u2713"
                    : "Actief \u2014 CMDS kan stoppen"
              }
              level={
                Platform.OS !== "android"
                  ? "ok"
                  : batteryOptIgnored
                    ? "ok"
                    : "error"
              }
            />
            <StatusRow
              label="Native module"
              value={
                isNativeModuleLoaded()
                  ? "Geladen \u2713"
                  : `FOUT: ${getNativeModuleLoadError() ?? "onbekend"}`
              }
              level={isNativeModuleLoaded() ? "ok" : "error"}
            />

            {/* Build fingerprint — verifieer welke APK-versie geïnstalleerd is */}
            <Text style={styles.statusBuildTag}>build: {BUILD_FINGERPRINT}</Text>
          </View>
        </View>
      </Modal>

      {/* ── Ingest Diagnose modal ───────────────────────────────────── */}
      <Modal
        visible={showIngestDiag}
        animationType="slide"
        onRequestClose={() => setShowIngestDiag(false)}
      >
        <View
          style={[
            styles.modalContainer,
            { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 },
          ]}
        >
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>Ingest Diagnose</Text>
            <TouchableOpacity
              onPress={() => setShowIngestDiag(false)}
              style={styles.modalClose}
            >
              <Text style={styles.modalCloseText}>Sluiten</Text>
            </TouchableOpacity>
          </View>

          {/* Build fingerprint — bewijst welke code er in de APK zit */}
          <Text style={styles.ingestBuildTag}>build: {BUILD_FINGERPRINT}</Text>

          {/* Status summary */}
          <View style={styles.ingestStatusBar}>
            <Text style={styles.ingestStatusText}>
              Unit: {bridgeUnitId ? `${bridgeUnitId.slice(0, 8)}…` : "—"}
            </Text>
            <Text style={styles.ingestStatusText}>
              Token:{" "}
              {tokenExpiresAt
                ? `${Math.max(0, Math.round((tokenExpiresAt * 1000 - Date.now()) / 1000))}s`
                : "ontbreekt"}
            </Text>
            <Text style={styles.ingestStatusText}>
              Service: {serviceActive ? "running ✓" : "stopped ✗"}
            </Text>
          </View>

          {/* Actie-knoppen */}
          <View style={styles.ingestButtonRow}>
            <TouchableOpacity
              style={styles.ingestActionButton}
              onPress={() => void refreshIngestLog()}
            >
              <Text style={styles.ingestActionText}>Refresh</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.ingestActionButton}
              onPress={() => void clearIngestLogCb()}
            >
              <Text style={styles.ingestActionText}>Wis log</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.ingestActionButton}
              onPress={() => void copyIngestLog()}
            >
              <Text style={styles.ingestActionText}>Kopieer</Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.ingestCount}>
            {ingestLogEntries.length} entries (nieuwste eerst)
          </Text>

          <ScrollView>
            {[...ingestLogEntries].reverse().map((entry, i) => {
              const isSuccess =
                entry.phase === "post_response" &&
                entry.detail.httpStatus != null &&
                entry.detail.httpStatus < 400;
              const isError =
                entry.phase === "post_response" &&
                (entry.detail.error != null ||
                  (entry.detail.httpStatus != null &&
                    entry.detail.httpStatus >= 400));
              const isSkip = entry.phase === "skip";
              const textColor = isSuccess
                ? "#22c55e"
                : isError
                  ? "#ef4444"
                  : isSkip
                    ? "#eab308"
                    : "#64748b";
              const lines: string[] = [
                `[${entry.ts.slice(11, 23)}] ${entry.phase.toUpperCase()}` +
                  (entry.detail.httpStatus != null
                    ? ` HTTP ${entry.detail.httpStatus}`
                    : "") +
                  (entry.detail.skipReason
                    ? ` — ${entry.detail.skipReason}`
                    : "") +
                  (entry.detail.bridgeEvent
                    ? ` — ${entry.detail.bridgeEvent}`
                    : "") +
                  (entry.detail.error ? ` ERR: ${entry.detail.error}` : "") +
                  (entry.detail.serviceRunning != null
                    ? ` running=${entry.detail.serviceRunning}`
                    : "") +
                  (entry.detail.unitId !== undefined
                    ? ` uid=${entry.detail.unitId ? entry.detail.unitId.slice(0, 8) : "null"}`
                    : "") +
                  (entry.detail.source ? ` src=${entry.detail.source}` : ""),
              ];
              if (entry.detail.responseBody) {
                lines.push(entry.detail.responseBody.slice(0, 120));
              }
              // Toon de Doze/battery/OEM diagnose-velden als 2e regel,
              // maar alleen als er minstens één van aanwezig is. Zo zie je
              // per service_state event direct of het toestel toen in Doze
              // stond, of de battery-opt vrijstelling miste, etc.
              const d = entry.detail;
              const hasDiag =
                d.dozeMode != null ||
                d.batteryOptIgnored != null ||
                d.standbyBucket != null ||
                d.standbyBucketLabel != null ||
                d.manufacturer != null ||
                d.model != null ||
                d.sdkInt != null;
              if (hasDiag) {
                const parts: string[] = [];
                if (d.dozeMode != null) parts.push(`doze=${d.dozeMode}`);
                if (d.batteryOptIgnored != null)
                  parts.push(`battOpt=${d.batteryOptIgnored ? "ok" : "BLOCK"}`);
                if (d.standbyBucketLabel)
                  parts.push(`bucket=${d.standbyBucketLabel}`);
                else if (d.standbyBucket != null)
                  parts.push(`bucket=${d.standbyBucket}`);
                if (d.manufacturer || d.model)
                  parts.push(
                    `dev=${d.manufacturer ?? "?"}/${d.model ?? "?"}`,
                  );
                if (d.sdkInt != null) parts.push(`sdk=${d.sdkInt}`);
                lines.push(`  └─ ${parts.join(" ")}`);
              }
              return (
                <View key={i} style={styles.ingestEntry}>
                  <Text style={[styles.ingestEntryText, { color: textColor }]}>
                    {lines.join("\n")}
                  </Text>
                </View>
              );
            })}
          </ScrollView>
        </View>
      </Modal>

      {/* ── Unit linking diagnose modal ─────────────────────────────── */}
      <Modal
        visible={showUnitDiag}
        animationType="slide"
        onRequestClose={() => setShowUnitDiag(false)}
      >
        <View
          style={[
            styles.modalContainer,
            { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 },
          ]}
        >
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>Unit koppeling</Text>
            <TouchableOpacity
              onPress={() => setShowUnitDiag(false)}
              style={styles.modalClose}
            >
              <Text style={styles.modalCloseText}>Sluiten</Text>
            </TouchableOpacity>
          </View>

          <ScrollView contentContainerStyle={styles.modalScroll}>
            {/* Bridge status */}
            <Text style={styles.diagSectionHeader}>Bridge status</Text>
            <DiagRow
              label="WebView geladen"
              value={hasLoadedOnce ? "Ja" : "Nee"}
              good={hasLoadedOnce}
            />
            <DiagRow
              label="CMDSNative bridge actief"
              value="Ja"
              good={true}
            />
            <DiagRow
              label="onUnitLinked ontvangen"
              value={unitLinkedAt ? formatTimeAgo(unitLinkedAt) : "Nooit"}
              good={!!unitLinkedAt}
            />
            <DiagRow
              label="onUnitUnlinked ontvangen"
              value={formatTimeAgo(unitUnlinkedAt)}
            />

            {/* Actieve koppeling */}
            <Text style={styles.diagSectionHeader}>Actieve koppeling</Text>
            <DiagRow
              label="cmds_active_unit_id"
              value={
                bridgeUnitId
                  ? `${bridgeUnitId.slice(0, 8)}…${bridgeUnitId.slice(-4)}`
                  : "leeg"
              }
              good={!!bridgeUnitId}
            />
            <DiagRow
              label="cmds_active_call_sign"
              value={bridgeCallSign ?? "leeg"}
              good={!!bridgeCallSign}
            />
            <DiagRow
              label="cmds_active_event_id"
              value={unitEventId ? `${unitEventId.slice(0, 8)}…` : "leeg"}
            />
            <DiagRow
              label="cmds_active_organization_id"
              value={unitOrgId ? `${unitOrgId.slice(0, 8)}…` : "leeg"}
            />
            <DiagRow
              label="Laatste onUnitLinked"
              value={unitLinkedAt ?? "leeg"}
            />
            <DiagRow
              label="Laatste onUnitUnlinked"
              value={unitUnlinkedAt ?? "leeg"}
            />

            {/* Auth status */}
            <Text style={styles.diagSectionHeader}>Auth status</Text>
            <DiagRow
              label="access_token aanwezig"
              value={
                diagnostics && diagnostics.lastTokenLength > 0
                  ? `Ja (${diagnostics.lastTokenLength} tekens)`
                  : "Nee — log in op de website"
              }
              good={!!diagnostics && diagnostics.lastTokenLength > 0}
            />
            <DiagRow
              label="token verloopt over"
              value={
                tokenExpiresAt != null
                  ? (() => {
                      const min = Math.round(
                        (tokenExpiresAt * 1000 - Date.now()) / 60_000,
                      );
                      return min > 0 ? `${min} minuten` : "verlopen";
                    })()
                  : "onbekend"
              }
              good={
                tokenExpiresAt != null
                  ? tokenExpiresAt * 1000 > Date.now()
                  : null
              }
            />
            <DiagRow
              label="user_id"
              value={
                tokenUserId
                  ? `${tokenUserId.slice(0, 8)}…${tokenUserId.slice(-4)}`
                  : "leeg"
              }
            />

            {/* Server sectie */}
            <Text style={styles.diagSectionHeader}>Server (whoami-unit)</Text>
            <DiagRow
              label="Server status"
              value={
                !cachedLinkedStatus
                  ? "Nog niet gecontroleerd"
                  : cachedLinkedStatus.tokenInvalid
                    ? "Token verlopen"
                    : cachedLinkedStatus.linked
                      ? `Gekoppeld — ${cachedLinkedStatus.unit?.call_sign ?? "?"}`
                      : `Niet gekoppeld${cachedLinkedStatus.error ? ` (${cachedLinkedStatus.error.slice(0, 60)})` : ""}`
              }
              good={
                !cachedLinkedStatus
                  ? null
                  : cachedLinkedStatus.linked
                    ? true
                    : false
              }
            />
            <DiagRow
              label="Gecontroleerd"
              value={formatTimeAgo(cachedLinkedStatus?.checkedAt ?? null)}
            />
            <DiagRow
              label="HTTP status"
              value={
                cachedLinkedStatus?.httpStatus
                  ? `${cachedLinkedStatus.httpStatus}`
                  : "—"
              }
              good={
                cachedLinkedStatus?.httpStatus
                  ? cachedLinkedStatus.httpStatus >= 200 &&
                    cachedLinkedStatus.httpStatus < 300
                  : null
              }
            />

            {/* Foreground service */}
            <Text style={styles.diagSectionHeader}>Foreground service</Text>
            <DiagRow
              label="Service draait"
              value={serviceActive ? "Ja ✓" : "Nee ✗"}
              good={serviceActive}
            />
            <DiagRow
              label="Locatie permissie"
              value={locationPermStatus}
              good={locationPermStatus === "GRANTED"}
            />
            <DiagRow
              label="Background permissie"
              value={bgPermStatus}
              good={bgPermStatus === "GRANTED"}
            />

            {/* Knoppen */}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.primaryButton}
                onPress={forcePushGps}
                disabled={unitDiagRunning}
                activeOpacity={0.8}
              >
                {unitDiagRunning ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.primaryButtonText}>
                    Forceer GPS Push nu
                  </Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={runWhoamiTest}
                disabled={unitDiagRunning}
                activeOpacity={0.8}
              >
                <Text style={styles.secondaryButtonText}>
                  Test whoami-unit
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={refreshUnitDiag}
                activeOpacity={0.8}
              >
                <Text style={styles.secondaryButtonText}>Vernieuwen</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={copyDiagToClipboard}
                activeOpacity={0.8}
              >
                <Text style={styles.secondaryButtonText}>
                  Kopieer naar klembord
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={requestWebViewResync}
                activeOpacity={0.8}
              >
                <Text style={styles.secondaryButtonText}>
                  Vraag webview om re-sync
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.secondaryButton, { borderColor: "#ef4444" }]}
                onPress={clearBridgeUnit}
                activeOpacity={0.8}
              >
                <Text style={[styles.secondaryButtonText, { color: "#ef4444" }]}>
                  Wis lokale unit-link
                </Text>
              </TouchableOpacity>
            </View>

            {unitDiagResult != null && (
              <View style={styles.testResultBox}>
                <Text style={styles.testResultText}>{unitDiagResult}</Text>
              </View>
            )}
          </ScrollView>
        </View>
      </Modal>

      {/* ── GPS diagnose modal ───────────────────────────────────────── */}
      <Modal
        visible={showDiagnostics}
        animationType="slide"
        onRequestClose={() => setShowDiagnostics(false)}
      >
        <View
          style={[
            styles.modalContainer,
            { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 },
          ]}
        >
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>GPS diagnose</Text>
            <TouchableOpacity
              onPress={() => setShowDiagnostics(false)}
              style={styles.modalClose}
            >
              <Text style={styles.modalCloseText}>Sluiten</Text>
            </TouchableOpacity>
          </View>

          <ScrollView contentContainerStyle={styles.modalScroll}>
            <DiagRow
              label="Service draait"
              value={serviceActive ? "Ja ✓" : "Nee ✗"}
              good={serviceActive}
            />
            <DiagRow
              label="Token aanwezig"
              value={
                diagnostics && diagnostics.lastTokenLength > 0
                  ? `Ja (${diagnostics.lastTokenLength} tekens)`
                  : "Nee — log in op de website"
              }
              good={
                !!diagnostics && diagnostics.lastTokenLength > 0
              }
            />
            <DiagRow
              label="Token laatst gezien"
              value={formatTimeAgo(diagnostics?.lastTokenSeenAt ?? null)}
            />
            <DiagRow
              label="Bridge eenheid (app)"
              value={
                bridgeUnitId
                  ? `${bridgeCallSign ?? "?"} — ${bridgeUnitId.slice(0, 8)}…`
                  : "Niet ingesteld — open CMDS en kies een eenheid"
              }
              good={!!bridgeUnitId}
            />
            <DiagRow
              label="Eenheid gekoppeld (server)"
              value={linkedLabel.text}
              good={linkedLabel.good}
            />
            <DiagRow
              label="Eenheid laatst gecontroleerd"
              value={formatTimeAgo(diagnostics?.lastLinkedCheckAt ?? null)}
            />
            <DiagRow
              label="Laatste GPS fix"
              value={formatTimeAgo(
                diagnostics?.lastBackgroundFixAt ?? null,
              )}
            />
            {diagnostics?.lastBackgroundLat != null &&
              diagnostics?.lastBackgroundLng != null && (
                <DiagRow
                  label="Laatste coördinaten"
                  value={`${diagnostics.lastBackgroundLat.toFixed(5)}, ${diagnostics.lastBackgroundLng.toFixed(5)}`}
                />
              )}
            <DiagRow
              label="Laatste POST"
              value={formatTimeAgo(diagnostics?.lastPostAt ?? null)}
            />
            <DiagRow
              label="Laatste status"
              value={
                diagnostics?.lastPostStatus
                  ? `HTTP ${diagnostics.lastPostStatus}`
                  : diagnostics?.lastPostError ?? "—"
              }
              good={
                diagnostics?.lastPostStatus
                  ? diagnostics.lastPostStatus >= 200 &&
                    diagnostics.lastPostStatus < 300
                  : null
              }
            />
            <DiagRow
              label="POSTs OK / fout / overgeslagen"
              value={`${diagnostics?.postSuccessCount ?? 0} / ${diagnostics?.postFailureCount ?? 0} / ${diagnostics?.postSkippedCount ?? 0}`}
            />
            {diagnostics?.lastSkipReason && (
              <DiagRow
                label="Reden laatste skip"
                value={diagnostics.lastSkipReason}
                multiline
              />
            )}
            {diagnostics?.lastPostError && (
              <DiagRow
                label="Laatste fout"
                value={diagnostics.lastPostError}
                good={false}
                multiline
              />
            )}
            {diagnostics?.lastPostBody && (
              <DiagRow
                label="Server antwoord"
                value={diagnostics.lastPostBody}
                multiline
              />
            )}

            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.primaryButton}
                onPress={runTestPing}
                disabled={testRunning}
                activeOpacity={0.8}
              >
                {testRunning ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.primaryButtonText}>
                    Test nu een POST
                  </Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={refreshDiagnostics}
                activeOpacity={0.8}
              >
                <Text style={styles.secondaryButtonText}>Vernieuwen</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={handleClearDiagnostics}
                activeOpacity={0.8}
              >
                <Text style={styles.secondaryButtonText}>
                  Diagnose wissen
                </Text>
              </TouchableOpacity>
            </View>

            {Platform.OS === "android" && (
              <View style={styles.section}>
                <Text style={styles.sectionTitle}>App actief houden</Text>
                <Text style={styles.sectionBody}>
                  Android sluit de app standaard na een tijdje om batterij te
                  besparen. Schakel onderstaande opties in zodat CMDS blijft
                  draaien zolang jij hem niet zelf afsluit.
                </Text>

                <TouchableOpacity
                  style={styles.primaryButton}
                  onPress={handleOpenBatterySettings}
                  activeOpacity={0.8}
                >
                  <Text style={styles.primaryButtonText}>
                    Negeer batterij­optimalisatie
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={handleOpenAppSettings}
                  activeOpacity={0.8}
                >
                  <Text style={styles.secondaryButtonText}>
                    Open app-instellingen
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={showPinInstructions}
                  activeOpacity={0.8}
                >
                  <Text style={styles.secondaryButtonText}>
                    Hoe pin ik de app vast?
                  </Text>
                </TouchableOpacity>

                <Text style={styles.sectionHint}>
                  Tip: gebruik "App vastpinnen" als je voorkomt dat per ongeluk
                  swipen op "alle apps sluiten" CMDS afsluit.
                </Text>
              </View>
            )}

            {testResult != null && (
              <View style={styles.testResultBox}>
                <Text style={styles.testResultText}>{testResult}</Text>
              </View>
            )}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

function DiagRow({
  label,
  value,
  good,
  multiline,
}: {
  label: string;
  value: string;
  good?: boolean | null;
  multiline?: boolean;
}) {
  const valueColor =
    good === true ? "#22c55e" : good === false ? "#ef4444" : "#e5e7eb";
  return (
    <View style={styles.diagRow}>
      <Text style={styles.diagLabel}>{label}</Text>
      <Text
        style={[
          multiline ? styles.diagValueMulti : styles.diagValue,
          { color: valueColor },
        ]}
      >
        {value}
      </Text>
    </View>
  );
}

function StatusRow({
  label,
  value,
  level,
}: {
  label: string;
  value: string;
  level: "ok" | "warning" | "error";
}) {
  const dotColor =
    level === "ok" ? "#22c55e" : level === "warning" ? "#f59e0b" : "#ef4444";
  return (
    <View style={styles.statusRow}>
      <Text style={[styles.statusRowDot, { color: dotColor }]}>●</Text>
      <View style={styles.statusRowText}>
        <Text style={styles.statusRowLabel}>{label}</Text>
        <Text style={[styles.statusRowValue, { color: dotColor }]}>{value}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#0b1d3a",
  },
  webview: {
    flex: 1,
    backgroundColor: "#ffffff",
  },
  loadingOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255, 255, 255, 0.85)",
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
    backgroundColor: "#0b1d3a",
  },
  loadingText: {
    marginTop: 16,
    fontSize: 15,
    color: "#cbd5f5",
  },
  title: {
    fontSize: 22,
    fontWeight: "700",
    color: "#ffffff",
    marginBottom: 12,
    textAlign: "center",
  },
  body: {
    fontSize: 15,
    lineHeight: 22,
    color: "#cbd5f5",
    textAlign: "center",
    marginBottom: 28,
  },
  primaryButton: {
    backgroundColor: "#3b82f6",
    paddingHorizontal: 28,
    paddingVertical: 14,
    borderRadius: 12,
    minWidth: 220,
    alignItems: "center",
  },
  primaryButtonText: {
    color: "#ffffff",
    fontSize: 16,
    fontWeight: "600",
  },
  secondaryButton: {
    marginTop: 12,
    paddingHorizontal: 28,
    paddingVertical: 12,
    borderRadius: 12,
    minWidth: 220,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#334e8a",
  },
  secondaryButtonText: {
    color: "#cbd5f5",
    fontSize: 15,
    fontWeight: "500",
  },
  diagButton: {
    position: "absolute",
    right: 12,
    backgroundColor: "rgba(11, 29, 58, 0.85)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "#3b82f6",
  },
  diagButtonText: {
    color: "#ffffff",
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 1,
  },
  statusButton: {
    position: "absolute",
    right: 16,
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.35,
    shadowRadius: 4,
    elevation: 6,
  },
  statusButtonDot: {
    color: "#ffffff",
    fontSize: 14,
    lineHeight: 16,
  },
  statusModalOverlay: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0, 0, 0, 0.55)",
  },
  statusModalCard: {
    backgroundColor: "#0f1f3d",
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingTop: 20,
    paddingHorizontal: 24,
    borderTopWidth: 1,
    borderTopColor: "#1e3a6e",
  },
  statusModalHeader: {
    flexDirection: "row" as const,
    justifyContent: "space-between" as const,
    alignItems: "center" as const,
    marginBottom: 20,
  },
  statusModalTitle: {
    color: "#ffffff",
    fontSize: 18,
    fontWeight: "700",
  },
  statusModalClose: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "#1e3a6e",
    alignItems: "center",
    justifyContent: "center",
  },
  statusModalCloseText: {
    color: "#cbd5f5",
    fontSize: 15,
    fontWeight: "600",
  },
  statusRow: {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#1e3a6e",
    gap: 14,
  },
  statusRowDot: {
    fontSize: 18,
    width: 22,
    textAlign: "center" as const,
  },
  statusRowText: {
    flex: 1,
  },
  statusRowLabel: {
    color: "#94a3b8",
    fontSize: 12,
    textTransform: "uppercase" as const,
    letterSpacing: 0.5,
    marginBottom: 2,
  },
  statusRowValue: {
    fontSize: 15,
    fontWeight: "600",
  },
  modalContainer: {
    flex: 1,
    backgroundColor: "#0b1d3a",
    paddingHorizontal: 20,
  },
  modalHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 12,
  },
  modalTitle: {
    color: "#ffffff",
    fontSize: 20,
    fontWeight: "700",
  },
  modalClose: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#334e8a",
  },
  modalCloseText: {
    color: "#cbd5f5",
    fontSize: 14,
    fontWeight: "500",
  },
  modalScroll: {
    paddingBottom: 24,
  },
  diagRow: {
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#1e3a6e",
  },
  diagLabel: {
    color: "#94a3b8",
    fontSize: 12,
    textTransform: "uppercase",
    marginBottom: 4,
    letterSpacing: 0.5,
  },
  diagValue: {
    color: "#e5e7eb",
    fontSize: 15,
    fontWeight: "500",
  },
  diagValueMulti: {
    color: "#e5e7eb",
    fontSize: 13,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  modalActions: {
    marginTop: 24,
    alignItems: "center",
  },
  section: {
    marginTop: 32,
    paddingTop: 20,
    borderTopWidth: 1,
    borderTopColor: "#1e3a6e",
    alignItems: "center",
  },
  sectionTitle: {
    color: "#ffffff",
    fontSize: 17,
    fontWeight: "700",
    marginBottom: 8,
  },
  sectionBody: {
    color: "#cbd5f5",
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
    marginBottom: 16,
  },
  sectionHint: {
    marginTop: 14,
    color: "#94a3b8",
    fontSize: 12,
    fontStyle: "italic",
    textAlign: "center",
    lineHeight: 18,
  },
  testResultBox: {
    marginTop: 20,
    padding: 14,
    backgroundColor: "#082043",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#1e3a6e",
  },
  testResultText: {
    color: "#e5e7eb",
    fontSize: 13,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  diagSectionHeader: {
    color: "#3b82f6",
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 1,
    marginTop: 20,
    marginBottom: 4,
    paddingBottom: 6,
    borderBottomWidth: 1,
    borderBottomColor: "#1e3a6e",
  },
  ingestBuildTag: {
    color: "#334155",
    fontSize: 10,
    fontFamily: "monospace",
    paddingHorizontal: 12,
    paddingVertical: 4,
    backgroundColor: "#0f172a",
    borderBottomWidth: 1,
    borderBottomColor: "#1e293b",
  },
  statusBuildTag: {
    color: "#64748b",
    fontSize: 10,
    fontFamily: "monospace",
    textAlign: "center",
    marginTop: 16,
    paddingVertical: 4,
  },
  ingestStatusBar: {
    backgroundColor: "#0f172a",
    padding: 12,
    flexDirection: "row" as const,
    justifyContent: "space-between" as const,
    flexWrap: "wrap" as const,
    marginBottom: 2,
    borderBottomWidth: 1,
    borderBottomColor: "#1e3a6e",
  },
  ingestStatusText: {
    color: "#94a3b8",
    fontSize: 11,
  },
  ingestButtonRow: {
    flexDirection: "row" as const,
    padding: 8,
    gap: 6,
    borderBottomWidth: 1,
    borderBottomColor: "#1e3a6e",
  },
  ingestActionButton: {
    flex: 1,
    backgroundColor: "#1e293b",
    padding: 8,
    borderRadius: 6,
    alignItems: "center" as const,
  },
  ingestActionText: {
    color: "#e2e8f0",
    fontSize: 12,
  },
  ingestCount: {
    color: "#64748b",
    fontSize: 11,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  ingestEntry: {
    padding: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#1e293b",
  },
  ingestEntryText: {
    fontSize: 10,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  gateContainer: {
    flex: 1,
    backgroundColor: "#0b1d3a",
    paddingHorizontal: 24,
    justifyContent: "space-between",
  },
  gateContent: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  gateIcon: {
    fontSize: 64,
    marginBottom: 16,
  },
  gateTitle: {
    color: "#f8fafc",
    fontSize: 22,
    fontWeight: "700",
    textAlign: "center",
    marginBottom: 16,
  },
  gateBody: {
    color: "#cbd5e1",
    fontSize: 15,
    lineHeight: 22,
    textAlign: "center",
    marginBottom: 14,
  },
  gateBodyInstructions: {
    color: "#fef3c7",
    fontSize: 14,
    lineHeight: 21,
    textAlign: "left",
    marginBottom: 14,
    paddingHorizontal: 8,
    paddingVertical: 12,
    backgroundColor: "#1e293b",
    borderRadius: 8,
    borderLeftColor: "#f59e0b",
    borderLeftWidth: 3,
  },
  gateBodySmall: {
    color: "#94a3b8",
    fontSize: 12,
    lineHeight: 18,
    textAlign: "center",
    fontStyle: "italic",
  },
  gateBold: {
    color: "#fef3c7",
    fontWeight: "700",
  },
  gateButtons: {
    gap: 12,
  },
  gatePrimaryButton: {
    backgroundColor: "#2563eb",
    paddingVertical: 16,
    borderRadius: 10,
    alignItems: "center",
  },
  gatePrimaryText: {
    color: "#ffffff",
    fontSize: 16,
    fontWeight: "700",
  },
  gateSecondaryButton: {
    backgroundColor: "transparent",
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#475569",
  },
  gateSecondaryText: {
    color: "#cbd5e1",
    fontSize: 15,
    fontWeight: "500",
  },
  gateConfirmButton: {
    backgroundColor: "#16a34a",
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: "center",
  },
  gateConfirmText: {
    color: "#ffffff",
    fontSize: 15,
    fontWeight: "700",
  },
});
