/**
 * Hybrid inference router choosing between on-device Gemini Nano 4 and cloud Gemini 2.5 Flash
 * through Firebase AI Logic (InferenceMode & HybridParams).
 */

import { DEFAULT_REMOTE_CONFIG, InferenceMode, InferenceSource } from "../../kernel/firebase_bootstrap.mjs";

export function estimateTokenCount(text) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return 0;
  return Math.ceil(cleaned.split(/\s+/).length * 1.35);
}

/**
 * Deterministic policy selecting Firebase AI Logic InferenceMode.
 */
export function selectInferenceMode({
  promptText,
  isOnline = true,
  strictPrivacy = false,
  onDeviceAvailable = true,
  remoteConfig = DEFAULT_REMOTE_CONFIG,
} = {}) {
  const tokens = estimateTokenCount(promptText);
  const threshold = Number(remoteConfig.hybridTokenThreshold ?? DEFAULT_REMOTE_CONFIG.hybridTokenThreshold);
  const preferOnDevice = Boolean(remoteConfig.preferOnDeviceEnabled ?? true);

  if (!isOnline || strictPrivacy) {
    return {
      mode: InferenceMode.ONLY_ON_DEVICE,
      reason: !isOnline ? "offline_field_site" : "strict_local_privacy_lock",
      estimatedTokens: tokens,
      tokenThreshold: threshold,
    };
  }
  if (!onDeviceAvailable || !preferOnDevice || tokens > threshold) {
    return {
      mode: InferenceMode.PREFER_IN_CLOUD,
      reason: !onDeviceAvailable
        ? "gemini_nano_unavailable"
        : tokens > threshold
          ? "long_docket_exceeds_on_device_budget"
          : "remote_config_cloud_preference",
      estimatedTokens: tokens,
      tokenThreshold: threshold,
    };
  }
  return {
    mode: InferenceMode.PREFER_ON_DEVICE,
    reason: "fast_private_on_device_default",
    estimatedTokens: tokens,
    tokenThreshold: threshold,
  };
}

/**
 * Format a compact field inspection triage prompt for Gemini Nano 4 or Gemini 2.5 Flash.
 */
export function buildFieldTriagePrompt(sanitizedNote, { siteId = "SITE-001", severity = "ROUTINE" } = {}) {
  return [
    `Site: ${String(siteId || "SITE-001").trim()}`,
    `Local pre-screen severity: ${severity}`,
    "Task: Output a concise 3-line field triage action plan: (1) Immediate safety action, (2) Applicable inspection check, (3) Follow-up SLA.",
    `Observation: ${String(sanitizedNote || "").trim()}`,
  ].join("\n");
}

/**
 * Execute a prompt through Firebase AI Logic getGenerativeModel(ai, HybridParams).
 */
export async function runHybridInference(
  runtime,
  {
    promptText,
    isOnline = true,
    strictPrivacy = false,
    onDeviceAvailable = true,
    remoteConfig = DEFAULT_REMOTE_CONFIG,
  },
) {
  if (!runtime || typeof runtime.getGenerativeModel !== "function") {
    throw new Error("Initialized Firebase AI Logic runtime is required");
  }
  const decision = selectInferenceMode({
    promptText,
    isOnline,
    strictPrivacy,
    onDeviceAvailable,
    remoteConfig,
  });

  const cloudModel = remoteConfig.cloudModelName || DEFAULT_REMOTE_CONFIG.cloudModelName;
  const temperature = Number(remoteConfig.onDeviceTemperature ?? DEFAULT_REMOTE_CONFIG.onDeviceTemperature);

  const model = runtime.getGenerativeModel({
    mode: decision.mode,
    inCloudParams: { model: cloudModel },
    onDeviceParams: {
      createOptions: { temperature },
    },
  });

  const startedAt = Date.now();
  const result = await model.generateContent(promptText);
  const latencyMs = Math.max(1, Date.now() - startedAt);
  const text =
    typeof result?.response?.text === "function"
      ? result.response.text()
      : String(result?.text || "");
  const rawSource = result?.response?.inferenceSource ?? result?.inferenceSource;
  const source =
    rawSource ||
    (decision.mode === InferenceMode.PREFER_IN_CLOUD || decision.mode === InferenceMode.ONLY_IN_CLOUD
      ? InferenceSource.IN_CLOUD
      : InferenceSource.ON_DEVICE);

  return {
    mode: decision.mode,
    reason: decision.reason,
    estimatedTokens: decision.estimatedTokens,
    tokenThreshold: decision.tokenThreshold,
    inferenceSource: source,
    latencyMs,
    outputText: text,
  };
}
