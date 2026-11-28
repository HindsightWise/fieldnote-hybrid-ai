/**
 * Firebase AI Logic Hybrid Inference + App Check + Remote Config + Firestore runtime bootstrap.
 * Imports Firebase JS SDK v12.5+/v13+ modular entrypoints at runtime and supports an injected
 * sdkAdapter for deterministic offline unit tests or browser CDN loading.
 */

export const InferenceMode = Object.freeze({
  PREFER_ON_DEVICE: "prefer_on_device",
  ONLY_ON_DEVICE: "only_on_device",
  PREFER_IN_CLOUD: "prefer_in_cloud",
  ONLY_IN_CLOUD: "only_in_cloud",
});

export const InferenceSource = Object.freeze({
  ON_DEVICE: "on_device",
  IN_CLOUD: "in_cloud",
});

export const DEFAULT_REMOTE_CONFIG = Object.freeze({
  hybridTokenThreshold: 600,
  preferOnDeviceEnabled: true,
  cloudModelName: "gemini-2.5-flash",
  onDeviceTemperature: 0.2,
});

/**
 * Load the official modular Firebase JS SDK packages at runtime.
 */
async function loadDefaultFirebaseSdk() {
  const [appMod, appCheckMod, aiMod, rcMod, fsMod] = await Promise.all([
    import("firebase/app"),
    import("firebase/app-check"),
    import("firebase/ai"),
    import("firebase/remote-config"),
    import("firebase/firestore"),
  ]);
  return {
    initializeApp: appMod.initializeApp,
    initializeAppCheck: appCheckMod.initializeAppCheck,
    ReCaptchaEnterpriseProvider: appCheckMod.ReCaptchaEnterpriseProvider,
    getAI: aiMod.getAI,
    getGenerativeModel: aiMod.getGenerativeModel,
    GoogleAIBackend: aiMod.GoogleAIBackend,
    InferenceMode: aiMod.InferenceMode || InferenceMode,
    InferenceSource: aiMod.InferenceSource || InferenceSource,
    getRemoteConfig: rcMod.getRemoteConfig,
    fetchAndActivate: rcMod.fetchAndActivate,
    getNumber: rcMod.getNumber,
    getBoolean: rcMod.getBoolean,
    getString: rcMod.getString,
    getFirestore: fsMod.getFirestore,
    collection: fsMod.collection,
    addDoc: fsMod.addDoc,
    serverTimestamp: fsMod.serverTimestamp,
  };
}

/**
 * Initialize Firebase App, App Check (required by Firebase AI Logic), Remote Config,
 * Cloud Firestore, and Firebase AI Logic GoogleAIBackend.
 */
export async function bootstrapFirebaseHybrid({
  firebaseConfig,
  appCheckSiteKey = null,
  debugToken = false,
  sdkAdapter = null,
} = {}) {
  if (!firebaseConfig || !firebaseConfig.projectId) {
    throw new Error("firebaseConfig.projectId is required for Firebase AI Logic bootstrap");
  }
  if (!appCheckSiteKey && !debugToken) {
    throw new Error("Firebase App Check requires appCheckSiteKey or debugToken=true");
  }

  const sdk = sdkAdapter || (await loadDefaultFirebaseSdk());
  const app = sdk.initializeApp(firebaseConfig);

  if (debugToken && typeof globalThis !== "undefined") {
    globalThis.FIREBASE_APPCHECK_DEBUG_TOKEN = typeof debugToken === "string" ? debugToken : true;
  }

  const providerKey = appCheckSiteKey || "debug-token-local-site-key";
  const appCheckProvider =
    typeof sdk.ReCaptchaEnterpriseProvider === "function"
      ? new sdk.ReCaptchaEnterpriseProvider(providerKey)
      : { debugToken: Boolean(debugToken) };

  const appCheck = sdk.initializeAppCheck(app, {
    provider: appCheckProvider,
    isTokenAutoRefreshEnabled: true,
  });

  const ai = sdk.getAI(app, { backend: new sdk.GoogleAIBackend() });
  const remoteConfig = sdk.getRemoteConfig(app);
  if (remoteConfig && typeof remoteConfig === "object") {
    remoteConfig.defaultConfig = {
      hybrid_token_threshold: DEFAULT_REMOTE_CONFIG.hybridTokenThreshold,
      prefer_on_device_enabled: DEFAULT_REMOTE_CONFIG.preferOnDeviceEnabled,
      cloud_model_name: DEFAULT_REMOTE_CONFIG.cloudModelName,
      on_device_temperature: DEFAULT_REMOTE_CONFIG.onDeviceTemperature,
    };
  }
  const firestore = sdk.getFirestore(app);

  return Object.freeze({
    app,
    appCheck,
    ai,
    remoteConfig,
    firestore,
    sdk,
    getGenerativeModel: (params) => sdk.getGenerativeModel(ai, params),
    InferenceMode: sdk.InferenceMode || InferenceMode,
    InferenceSource: sdk.InferenceSource || InferenceSource,
  });
}

/**
 * Fetch and activate Firebase Remote Config hybrid routing thresholds with deterministic fallback.
 */
export async function loadHybridRemoteConfig(runtime) {
  if (!runtime || !runtime.remoteConfig || !runtime.sdk) {
    return { ...DEFAULT_REMOTE_CONFIG, source: "default_local" };
  }
  const { sdk, remoteConfig } = runtime;
  if (typeof sdk.fetchAndActivate !== "function") {
    return { ...DEFAULT_REMOTE_CONFIG, source: "default_local" };
  }
  try {
    await sdk.fetchAndActivate(remoteConfig);
    const threshold = Number(sdk.getNumber?.(remoteConfig, "hybrid_token_threshold")) || DEFAULT_REMOTE_CONFIG.hybridTokenThreshold;
    const preferOnDevice =
      typeof sdk.getBoolean === "function"
        ? Boolean(sdk.getBoolean(remoteConfig, "prefer_on_device_enabled"))
        : DEFAULT_REMOTE_CONFIG.preferOnDeviceEnabled;
    const cloudModel = String(sdk.getString?.(remoteConfig, "cloud_model_name") || DEFAULT_REMOTE_CONFIG.cloudModelName).trim();
    const temperature = Number(sdk.getNumber?.(remoteConfig, "on_device_temperature"));
    return {
      hybridTokenThreshold: threshold > 0 ? threshold : DEFAULT_REMOTE_CONFIG.hybridTokenThreshold,
      preferOnDeviceEnabled: preferOnDevice,
      cloudModelName: cloudModel || DEFAULT_REMOTE_CONFIG.cloudModelName,
      onDeviceTemperature: Number.isFinite(temperature) && temperature >= 0 ? temperature : DEFAULT_REMOTE_CONFIG.onDeviceTemperature,
      source: "remote_config_live",
    };
  } catch {
    return { ...DEFAULT_REMOTE_CONFIG, source: "default_fallback" };
  }
}

/**
 * Persist a sanitized field inspection triage record to Cloud Firestore when online.
 */
export async function persistTriageRecord(runtime, record, { collectionName = "field_inspections" } = {}) {
  if (!runtime || !runtime.firestore || !runtime.sdk?.collection || !runtime.sdk?.addDoc) {
    return { persisted: false, status: "QUEUED_OFFLINE", docId: null };
  }
  const colRef = runtime.sdk.collection(runtime.firestore, collectionName);
  const stamp = typeof runtime.sdk.serverTimestamp === "function" ? runtime.sdk.serverTimestamp() : new Date().toISOString();
  const docRef = await runtime.sdk.addDoc(colRef, {
    ...record,
    syncedAt: stamp,
  });
  return {
    persisted: true,
    status: "SYNCED_FIRESTORE",
    docId: docRef?.id || "synced",
  };
}
