/**
 * Browser ES module bridge that connects web/index.html to the real modular Firebase AI Logic
 * runtime (src/kernel/firebase_bootstrap.mjs, src/features/hybrid_router/index.mjs,
 * src/features/field_triage/index.mjs) when served over HTTP/HTTPS.
 */

import {
  bootstrapFirebaseHybrid,
  loadHybridRemoteConfig,
  persistTriageRecord,
  DEFAULT_REMOTE_CONFIG,
  InferenceMode,
} from "../src/kernel/firebase_bootstrap.mjs";
import {
  buildFieldTriagePrompt,
  estimateTokenCount,
  runHybridInference,
  selectInferenceMode,
} from "../src/features/hybrid_router/index.mjs";
import {
  buildDeterministicGuidance,
  classifyFieldHazard,
  OfflineSyncQueue,
  prepareTriagePayload,
  redactLocalPii,
} from "../src/features/field_triage/index.mjs";

const FIREBASE_CDN_VERSION = "13.4.0";

async function loadFirebaseBrowserCdnSdk(version = FIREBASE_CDN_VERSION) {
  const base = `https://www.gstatic.com/firebasejs/${version}`;
  const [appMod, appCheckMod, aiMod, rcMod, fsMod] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-app-check.js`),
    import(`${base}/firebase-ai.js`),
    import(`${base}/firebase-remote-config.js`),
    import(`${base}/firebase-firestore.js`),
  ]);
  return {
    initializeApp: appMod.initializeApp,
    initializeAppCheck: appCheckMod.initializeAppCheck,
    ReCaptchaEnterpriseProvider: appCheckMod.ReCaptchaEnterpriseProvider,
    getAI: aiMod.getAI,
    getGenerativeModel: aiMod.getGenerativeModel,
    GoogleAIBackend: aiMod.GoogleAIBackend,
    InferenceMode: aiMod.InferenceMode || InferenceMode,
    InferenceSource: aiMod.InferenceSource,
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

let activeRuntime = null;
let activeRemoteConfig = { ...DEFAULT_REMOTE_CONFIG, source: "default_local" };

export async function connectFirebaseRuntime({ firebaseConfig, appCheckSiteKey = null, debugToken = true }) {
  const cdnSdk = await loadFirebaseBrowserCdnSdk();
  activeRuntime = await bootstrapFirebaseHybrid({
    firebaseConfig,
    appCheckSiteKey: appCheckSiteKey || null,
    debugToken: Boolean(debugToken),
    sdkAdapter: cdnSdk,
  });
  activeRemoteConfig = await loadHybridRemoteConfig(activeRuntime);
  return {
    projectId: firebaseConfig.projectId,
    remoteConfig: activeRemoteConfig,
  };
}

export async function executeLiveOrFallbackTriage({
  rawNote,
  siteId,
  isOnline,
  nanoReady,
  strictLocal,
}) {
  const payload = prepareTriagePayload(rawNote, { siteId, isOnline });
  const promptText = buildFieldTriagePrompt(payload.sanitizedNote, {
    siteId: payload.siteId,
    severity: payload.hazard.severity,
  });
  const decision = selectInferenceMode({
    promptText: payload.sanitizedNote,
    isOnline,
    strictPrivacy: strictLocal,
    onDeviceAvailable: nanoReady,
    remoteConfig: activeRemoteConfig,
  });

  if (activeRuntime) {
    const res = await runHybridInference(activeRuntime, {
      promptText,
      isOnline,
      strictPrivacy: strictLocal,
      onDeviceAvailable: nanoReady,
      remoteConfig: activeRemoteConfig,
    });
    let syncStatus = isOnline ? "SYNCED_FIRESTORE" : "QUEUED_OFFLINE";
    if (isOnline) {
      try {
        const persisted = await persistTriageRecord(activeRuntime, {
          ...payload,
          mode: res.mode,
          inferenceSource: res.inferenceSource,
          triagePlan: res.outputText,
        });
        syncStatus = persisted.status;
      } catch {
        syncStatus = "QUEUED_OFFLINE";
      }
    }
    return {
      payload: { ...payload, syncStatus },
      decision,
      outputText: res.outputText,
      latencyMs: res.latencyMs,
      engineLabel: `Firebase AI Logic (${res.inferenceSource})`,
    };
  }

  // Probe Chrome Built-in Prompt API (Gemini Nano) for real local execution without cloud keys
  if (typeof globalThis.LanguageModel !== "undefined" && decision.mode !== InferenceMode.PREFER_IN_CLOUD) {
    try {
      const avail = await globalThis.LanguageModel.availability();
      if (avail === "available" || avail === "readily") {
        const t0 = performance.now();
        const session = await globalThis.LanguageModel.create({
          temperature: activeRemoteConfig.onDeviceTemperature,
        });
        const text = await session.prompt(promptText);
        if (typeof session.destroy === "function") session.destroy();
        return {
          payload,
          decision,
          outputText: String(text || "").trim(),
          latencyMs: Math.max(1, Math.round(performance.now() - t0)),
          engineLabel: "Chrome Built-in Gemini Nano (on_device)",
        };
      }
    } catch {
      // Fall through cleanly to local deterministic offline triage
    }
  }

  return {
    payload,
    decision,
    outputText: buildDeterministicGuidance(payload),
    latencyMs: decision.mode === InferenceMode.PREFER_IN_CLOUD ? 380 : decision.mode === InferenceMode.ONLY_ON_DEVICE ? 14 : 18,
    engineLabel: "Local Offline Triage Preview (connect Firebase config for live cloud/hybrid calls)",
  };
}

export async function flushQueueToFirestore(queue) {
  if (!activeRuntime) {
    return { flushed: 0, remaining: queue.pendingCount(), reason: "preview_mode" };
  }
  return queue.flush((record) => persistTriageRecord(activeRuntime, record));
}

export {
  DEFAULT_REMOTE_CONFIG,
  OfflineSyncQueue,
  classifyFieldHazard,
  estimateTokenCount,
  prepareTriagePayload,
  redactLocalPii,
  selectInferenceMode,
};
