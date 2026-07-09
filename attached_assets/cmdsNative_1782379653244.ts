/**
 * Bridge-contract tussen de CMDS-webapp en elke native shell
 * (huidige Expo-test-wrapper én de toekomstige eigen Android/iOS-build).
 *
 * De native shell injecteert vóór page load `window.CMDS_NATIVE` met de
 * onderstaande interface. De webapp gebruikt deze bridge als primaire GPS-
 * bron en raakt navigator.geolocation niet aan zolang er een native shell
 * aanwezig is.
 *
 * Native → web: dispatch een CustomEvent op `window` met name
 *   `cmds-native-location` en detail = NativeLocation.
 * Web → native: roep `window.CMDS_NATIVE.startBackgroundGPS()` /
 *   `stopBackgroundGPS()` / `syncSupabaseToken()`.
 *
 * Background-uploads doet de native shell zelf rechtstreeks naar de
 * `ingest-location` edge function met het Supabase access_token uit
 * localStorage[`sb-<projectref>-auth-token`].
 */

export interface NativeLocation {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  altitude?: number | null;
  altitudeAccuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
  /** Milliseconden sinds epoch */
  timestamp: number;
}

export interface CmdsNativeBridge {
  isNativeApp: true;
  platform?: 'android' | 'ios';
  appVersion?: string;

  /** Vraag de shell om background-GPS te starten/stoppen. */
  startBackgroundGPS: () => void;
  stopBackgroundGPS: () => void;

  /**
   * Seintje van web → native dat de Supabase-sessie veranderd is
   * (login/refresh/logout). De shell leest direct het nieuwe token
   * uit AsyncStorage. Dient als fallback voor oudere native builds
   * die `onSupabaseTokenRefreshed` nog niet kennen.
   */
  syncSupabaseToken?: () => void;

  /**
   * Push-bevestiging vanuit de webapp dat Supabase het access token
   * zojuist heeft ververst (of dat een nieuwe sessie actief is).
   * De webapp levert het verse token direct mee, zodat de native shell
   * niet afhankelijk is van AsyncStorage-timing of WebView-pause-state.
   *
   * `expiresAt` is in Unix-epoch seconden (zoals Supabase teruggeeft).
   * Bij SIGNED_OUT levert de webapp `accessToken: ''` en `expiresAt: null`.
   */
  onSupabaseTokenRefreshed?: (payload: {
    accessToken: string;
    refreshToken: string | null;
    expiresAt: number | null;
    userId: string | null;
  }) => void;

  /**
   * Web → native: signaal dat de webview-gebruiker zojuist een eenheid
   * heeft gekoppeld (of een bestaande koppeling heeft hervat). De native
   * shell bewaart `unitId` in AsyncStorage en stuurt dit mee als `unit_id`
   * in elke `ingest-location` POST en als `?unit_id=` in `whoami-unit`.
   *
   * Hierdoor gebruiken foreground (webview) en background-GPS (native
   * shell) gegarandeerd dezelfde eenheid in CMDS — ook als de native
   * shell als een ander Supabase-account is ingelogd dan de webview.
   */
  onUnitLinked?: (payload: {
    unitId: string;
    callSign: string;
    eventId: string;
    organizationId?: string | null;
  }) => void;

  /**
   * Web → native: de webview heeft de eenheid losgekoppeld. De native
   * shell wist `unitId` uit AsyncStorage en stopt background-GPS.
   */
  onUnitUnlinked?: () => void;

  /** Laatst bekende positie, door native bijgehouden. */
  lastLocation?: NativeLocation;

  /**
   * Web → native: vraag de native shell om zijn laatst bekende
   * Supabase-sessie (uit AsyncStorage). De webapp gebruikt dit bij
   * resume/visibility-change om zijn eigen (mogelijk verouderde)
   * sessie te vervangen door het verse token dat de native shell
   * intussen heeft ververst. Voorkomt "refresh_token_already_used".
   */
  getStoredSession?: () => NativeStoredSession | null | Promise<NativeStoredSession | null>;

  /**
   * Web → native: toon een systeemnotificatie op het meldingenscherm van de
   * telefoon, met geluid. Bedoeld voor het scenario waarin de webview op de
   * achtergrond staat en de gekoppelde eenheid een nieuw incident toegewezen
   * krijgt. De native shell maakt zelf het notification-channel aan (Android)
   * en kiest het bestand uit /res/raw/ resp. de iOS bundle als `sound`.
   *
   * Bij een tap op de notificatie moet de native shell de webview naar voren
   * brengen en een CustomEvent `cmds-native-notification-tap` op `window`
   * dispatchen met `detail = { incidentId }`. De webapp navigeert dan zelf
   * naar /eenheid (de unit-view).
   */
  showNotification?: (payload: {
    title: string;
    body: string;
    /** Bestandsnaam zonder pad, bv. "cmds_alert.wav". Optioneel. */
    sound?: string;
    /** Voor deeplink/tap-handling. */
    incidentId?: string;
    /** Onderscheid type alerts (bv. 'unit-coupled'). */
    type?: 'unit-coupled' | string;
  }) => void;
}

export interface NativeStoredSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
}

declare global {
  interface Window {
    CMDS_NATIVE?: CmdsNativeBridge;
  }

  interface WindowEventMap {
    'cmds-native-location': CustomEvent<NativeLocation>;
    /** Native → web: nieuwe sessie beschikbaar (na token refresh in native). */
    'cmds-native-session': CustomEvent<NativeStoredSession>;
    /** Native → web: gebruiker tikte op een systeemnotificatie. */
    'cmds-native-notification-tap': CustomEvent<{ incidentId?: string; type?: string }>;
  }
}

export function isNativeShell(): boolean {
  return typeof window !== 'undefined' && window.CMDS_NATIVE?.isNativeApp === true;
}

export function getLatestNativeLocation(): NativeLocation | null {
  return window.CMDS_NATIVE?.lastLocation ?? null;
}

export interface NativeWatchHandle {
  kind: 'native-shell';
  remove: () => void;
}

/**
 * Abonneer op locatie-events vanuit de native shell. De shell pusht in
 * foreground elke ~5s een event; in background blijft hij rechtstreeks
 * naar de edge function POSTen (geen JS-callbacks dan).
 */
export function watchNativeLocation(
  onPosition: (loc: NativeLocation) => void,
  onError?: (err: { code: number; message: string }) => void,
): NativeWatchHandle {
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<NativeLocation>).detail;
    if (!detail || typeof detail.latitude !== 'number' || typeof detail.longitude !== 'number') {
      onError?.({ code: 0, message: 'Ongeldige native locatie' });
      return;
    }
    onPosition(detail);
  };
  window.addEventListener('cmds-native-location', handler as EventListener);
  return {
    kind: 'native-shell',
    remove: () => window.removeEventListener('cmds-native-location', handler as EventListener),
  };
}

/** Notify de native shell dat de Supabase-sessie gewijzigd is. */
export function notifyNativeAuthChanged(): void {
  try {
    window.CMDS_NATIVE?.syncSupabaseToken?.();
  } catch {
    /* native shell mag throwen — negeren */
  }
}

/**
 * Push-bevestiging naar de native shell direct na een Supabase token-refresh
 * of nieuwe sessie. Stuurt het verse token + expiry mee zodat de native
 * shell zijn in-memory cache kan updaten zonder AsyncStorage te herlezen.
 *
 * Backwards compatible: oudere native builds zonder
 * `onSupabaseTokenRefreshed` vallen automatisch terug op `syncSupabaseToken`.
 */
export function notifyNativeTokenRefreshed(payload: {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  userId: string | null;
}): void {
  const bridge = window.CMDS_NATIVE;
  if (!bridge) return;
  try {
    if (typeof bridge.onSupabaseTokenRefreshed === 'function') {
      bridge.onSupabaseTokenRefreshed(payload);
      return;
    }
    // Fallback voor oudere native shells.
    bridge.syncSupabaseToken?.();
  } catch {
    /* native shell mag throwen — negeren */
  }
}

/**
 * Vertel de native shell welke eenheid de webview-gebruiker heeft
 * gekoppeld. De native shell gebruikt dit `unitId` voortaan in al zijn
 * background GPS-POSTs zodat foreground en background gegarandeerd
 * dezelfde unit raken.
 */
export function notifyNativeUnitLinked(payload: {
  unitId: string;
  callSign: string;
  eventId: string;
  organizationId?: string | null;
}): void {
  const bridge = window.CMDS_NATIVE;
  // Diagnostische logging — verschijnt in Replit/native console
  // zodat we kunnen verifiëren of de bridge-call doorkomt.
  // eslint-disable-next-line no-console
  console.log('[CMDS bridge] notifyNativeUnitLinked called', {
    hasBridge: !!bridge,
    isNativeApp: bridge?.isNativeApp === true,
    hasOnUnitLinked: typeof bridge?.onUnitLinked === 'function',
    payload,
  });
  if (!bridge) return;
  try {
    if (typeof bridge.onUnitLinked === 'function') {
      bridge.onUnitLinked(payload);
      // eslint-disable-next-line no-console
      console.log('[CMDS bridge] onUnitLinked dispatched OK');
    } else {
      // eslint-disable-next-line no-console
      console.warn('[CMDS bridge] onUnitLinked NOT implemented door native shell');
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[CMDS bridge] onUnitLinked threw', err);
  }
}

/**
 * Vertel de native shell dat de eenheid is losgekoppeld. De shell
 * stopt background-GPS en wist `unitId` uit AsyncStorage.
 */
export function notifyNativeUnitUnlinked(): void {
  const bridge = window.CMDS_NATIVE;
  // eslint-disable-next-line no-console
  console.log('[CMDS bridge] notifyNativeUnitUnlinked called', {
    hasBridge: !!bridge,
    hasOnUnitUnlinked: typeof bridge?.onUnitUnlinked === 'function',
  });
  if (!bridge) return;
  try {
    bridge.onUnitUnlinked?.();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[CMDS bridge] onUnitUnlinked threw', err);
  }
}

/**
 * Web → native: vraag de native shell om een systeemnotificatie (met geluid)
 * te tonen op het meldingenscherm van de telefoon. Wordt gebruikt wanneer de
 * webview op de achtergrond staat en de eenheid een nieuw incident krijgt
 * toegewezen.
 *
 * Returnt `true` wanneer de native shell de notificatie heeft geaccepteerd
 * (bridge aanwezig en `showNotification` geïmplementeerd). Bij `false` moet
 * de caller een fallback gebruiken (bv. @capacitor/local-notifications).
 */
export function notifyNativeIncidentAlert(payload: {
  title: string;
  body: string;
  sound?: string;
  incidentId?: string;
  type?: 'unit-coupled' | string;
}): boolean {
  const bridge = window.CMDS_NATIVE;
  // eslint-disable-next-line no-console
  console.log('[CMDS bridge] notifyNativeIncidentAlert called', {
    hasBridge: !!bridge,
    hasShowNotification: typeof bridge?.showNotification === 'function',
    payload,
  });
  if (!bridge || typeof bridge.showNotification !== 'function') return false;
  try {
    bridge.showNotification(payload);
    return true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[CMDS bridge] showNotification threw', err);
    return false;
  }
}
