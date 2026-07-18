import { Platform } from "react-native";

export type ServiceConfig = {
  callSign: string;
  unitId: string;
  eventId?: string | null;
  organizationId?: string | null;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

type Subscription = { remove: () => void };
type Listener = (event: Record<string, unknown>) => void;

export type DiagnosticsSnapshot = {
  dozeMode?: boolean;
  batteryOptIgnored?: boolean;
  standbyBucket?: number;
  standbyBucketLabel?: string;
  manufacturer?: string;
  model?: string;
  sdkInt?: number;
};

export type OemInfo = {
  manufacturer: string;
  isRecognized: boolean;
  displayName: string;
  instructions: string;
};

type NativeMod = {
  startService(config: ServiceConfig): Promise<void>;
  stopService(): Promise<void>;
  isServiceRunning(): Promise<boolean>;
  updateTokens(
    accessToken: string,
    refreshToken: string,
    expiresAt: number
  ): Promise<void>;
  getQueueSize(): Promise<number>;
  getAccessToken(): Promise<string | null>;
  requestBatteryOptimizationExemption(): Promise<void>;
  pushCurrentTokenToWebView(): Promise<void>;
  getDiagnosticsSnapshot(): Promise<DiagnosticsSnapshot>;
  isBatteryOptimizationIgnored(): Promise<boolean>;
  openOemBatterySettings(): Promise<"samsung" | "battery_settings" | "app_details" | "fallback" | null>;
  getOemInfo(): Promise<OemInfo>;
  setNotificationSound(sound: string): Promise<void>;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
};

type Emitter = { addListener(name: string, listener: Listener): Subscription };

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-member-access */
let _nativeLoadError: string | null = null;
const _mod: NativeMod | null = (() => {
  if (Platform.OS !== "android") return null;
  try {
    return (
      require("expo-modules-core") as {
        requireNativeModule: (name: string) => NativeMod;
      }
    ).requireNativeModule("CmdsLocation");
  } catch (e) {
    _nativeLoadError = e instanceof Error ? e.message : String(e);
    console.log(`[CMDS-NATIVE] requireNativeModule("CmdsLocation") faalde: ${_nativeLoadError}`);
    return null;
  }
})();

const _emitter: Emitter | null = (() => {
  if (!_mod) return null;
  try {
    const core = require("expo-modules-core") as {
      EventEmitter: new (mod: NativeMod) => Emitter;
    };
    return new core.EventEmitter(_mod);
  } catch {
    return null;
  }
})();
/* eslint-enable */

/**
 * Diagnostiek: is de Kotlin-native module succesvol geladen?
 * Gebruik dit in de "Status CMDS" modal om te verifiëren of de build
 * de native code daadwerkelijk bevat.
 */
export function isNativeModuleLoaded(): boolean {
  return _mod !== null;
}
export function getNativeModuleLoadError(): string | null {
  return _nativeLoadError;
}

export const CmdsLocation = {
  startService: (config: ServiceConfig): Promise<void> =>
    _mod?.startService(config) ?? Promise.resolve(),

  stopService: (): Promise<void> => _mod?.stopService() ?? Promise.resolve(),

  isServiceRunning: (): Promise<boolean> =>
    _mod?.isServiceRunning() ?? Promise.resolve(false),

  updateTokens: (
    accessToken: string,
    refreshToken: string,
    expiresAt: number
  ): Promise<void> =>
    _mod?.updateTokens(accessToken, refreshToken, expiresAt) ??
    Promise.resolve(),

  getQueueSize: (): Promise<number> =>
    _mod?.getQueueSize() ?? Promise.resolve(0),

  getAccessToken: (): Promise<string | null> =>
    _mod?.getAccessToken() ?? Promise.resolve(null),

  requestBatteryOptimizationExemption: (): Promise<void> =>
    _mod?.requestBatteryOptimizationExemption() ?? Promise.resolve(),

  pushCurrentTokenToWebView: (): Promise<void> =>
    _mod?.pushCurrentTokenToWebView() ?? Promise.resolve(),

  getDiagnosticsSnapshot: (): Promise<DiagnosticsSnapshot> =>
    _mod?.getDiagnosticsSnapshot() ?? Promise.resolve({}),

  isBatteryOptimizationIgnored: (): Promise<boolean> =>
    _mod?.isBatteryOptimizationIgnored() ?? Promise.resolve(true),

  openOemBatterySettings: (): Promise<"samsung" | "battery_settings" | "app_details" | "fallback" | null> =>
    (_mod?.openOemBatterySettings() ?? Promise.resolve(null)) as Promise<"samsung" | "battery_settings" | "app_details" | "fallback" | null>,

  getOemInfo: (): Promise<OemInfo> =>
    _mod?.getOemInfo() ??
    Promise.resolve({
      manufacturer: "",
      isRecognized: false,
      displayName: "",
      instructions: "",
    }),

  setNotificationSound: (sound: string): Promise<void> =>
    _mod?.setNotificationSound(sound) ?? Promise.resolve(),

  addListener: (
    eventName: string,
    listener: Listener
  ): Subscription | null =>
    _emitter?.addListener(eventName, listener) ?? null,
};
