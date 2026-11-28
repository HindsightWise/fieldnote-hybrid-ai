import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  bootstrapFirebaseHybrid,
  InferenceMode,
  InferenceSource,
  loadHybridRemoteConfig,
  persistTriageRecord,
} from "../src/kernel/firebase_bootstrap.mjs";
import {
  buildFieldTriagePrompt,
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function createStubSdk() {
  const calls = [];
  const storedDocs = [];
  return {
    calls,
    storedDocs,
    initializeApp: (cfg) => ({ name: "fieldnote-app", projectId: cfg.projectId }),
    initializeAppCheck: (_app, opts) => ({ verified: true, opts }),
    ReCaptchaEnterpriseProvider: class {
      constructor(key) {
        this.key = key;
      }
    },
    GoogleAIBackend: class {},
    getAI: (_app, opts) => ({ backend: opts.backend }),
    getRemoteConfig: () => ({ defaultConfig: {} }),
    fetchAndActivate: async () => true,
    getNumber: (_rc, key) => (key === "hybrid_token_threshold" ? 450 : 0.15),
    getBoolean: (_rc, _key) => true,
    getString: (_rc, _key) => "gemini-2.5-flash",
    getFirestore: () => ({ persistence: "offline-enabled" }),
    collection: (_db, name) => ({ name }),
    addDoc: async (colRef, doc) => {
      storedDocs.push({ col: colRef.name, doc });
      return { id: `doc_${storedDocs.length}` };
    },
    serverTimestamp: () => "SERVER_TS",
    InferenceMode,
    InferenceSource,
    getGenerativeModel: (_ai, params) => {
      calls.push(params);
      return {
        generateContent: async (prompt) => ({
          response: {
            inferenceSource:
              params.mode === InferenceMode.PREFER_IN_CLOUD
                ? InferenceSource.IN_CLOUD
                : InferenceSource.ON_DEVICE,
            text: () => `TRIAGED(${params.mode}): ${prompt.slice(0, 48)}`,
          },
        }),
      };
    },
  };
}

test("bootstrapFirebaseHybrid enforces App Check, sets debug token, and wires Firebase AI Logic HybridParams", async () => {
  await assert.rejects(
    () => bootstrapFirebaseHybrid({ firebaseConfig: { projectId: "demo-hybrid" }, sdkAdapter: createStubSdk() }),
    /App Check/,
  );

  delete globalThis.FIREBASE_APPCHECK_DEBUG_TOKEN;
  const sdk = createStubSdk();
  const runtime = await bootstrapFirebaseHybrid({
    firebaseConfig: { projectId: "fieldnote-hybrid-2026" },
    debugToken: true,
    sdkAdapter: sdk,
  });
  assert.equal(runtime.app.projectId, "fieldnote-hybrid-2026");
  assert.equal(runtime.appCheck.verified, true);
  assert.equal(globalThis.FIREBASE_APPCHECK_DEBUG_TOKEN, true);
  assert.ok(runtime.appCheck.opts.provider instanceof sdk.ReCaptchaEnterpriseProvider);

  const res = await runHybridInference(runtime, {
    promptText: buildFieldTriagePrompt("Basement manifold shows corroded shutoff valve at boiler line 2.", {
      siteId: "BOILER-02",
      severity: "HIGH",
    }),
    isOnline: true,
    onDeviceAvailable: true,
  });
  assert.equal(res.mode, InferenceMode.PREFER_ON_DEVICE);
  assert.equal(res.inferenceSource, InferenceSource.ON_DEVICE);
  assert.equal(sdk.calls.length, 1);
  assert.equal(sdk.calls[0].mode, InferenceMode.PREFER_ON_DEVICE);
  assert.equal("model" in sdk.calls[0], false, "HybridParams passes model inside inCloudParams, not at top level");
  assert.equal(sdk.calls[0].inCloudParams.model, "gemini-2.5-flash");
});

test("selectInferenceMode routes offline to ONLY_ON_DEVICE and long dockets to PREFER_IN_CLOUD", () => {
  const offline = selectInferenceMode({ promptText: "Short note", isOnline: false, onDeviceAvailable: true });
  assert.equal(offline.mode, InferenceMode.ONLY_ON_DEVICE);

  const longDoc = "inspection ".repeat(700);
  const cloud = selectInferenceMode({ promptText: longDoc, isOnline: true, onDeviceAvailable: true });
  assert.equal(cloud.mode, InferenceMode.PREFER_IN_CLOUD);
  assert.equal(cloud.reason, "long_docket_exceeds_on_device_budget");

  const fallback = selectInferenceMode({ promptText: "Short note", isOnline: true, onDeviceAvailable: false });
  assert.equal(fallback.mode, InferenceMode.PREFER_IN_CLOUD);
});

test("field_triage redacts PII locally before cloud escalation, classifies hazards, and flushes offline queue", async () => {
  const raw = "Exposed live wire near panel B; tenant phone 555-867-5309, email ops@example.org, SSN 123-45-6789.";
  const { cleanText, redactedCount } = redactLocalPii(raw);
  assert.equal(redactedCount, 3);
  assert.ok(!cleanText.includes("555-867-5309"));
  assert.ok(!cleanText.includes("ops@example.org"));
  assert.ok(!cleanText.includes("123-45-6789"));

  const payload = prepareTriagePayload(raw, { siteId: "BASEMENT-04", isOnline: false });
  assert.equal(payload.hazard.severity, "CRITICAL");
  assert.equal(payload.hazard.requiresStopWork, true);
  assert.equal(payload.syncStatus, "QUEUED_OFFLINE");
  assert.ok(buildDeterministicGuidance(payload).includes("Immediate Stop-Work"));
  assert.equal(classifyFieldHazard("Routine filter swap").severity, "ROUTINE");

  const sdk = createStubSdk();
  const runtime = await bootstrapFirebaseHybrid({
    firebaseConfig: { projectId: "fieldnote-hybrid-2026" },
    appCheckSiteKey: "site-key-enterprise",
    sdkAdapter: sdk,
  });
  const liveConfig = await loadHybridRemoteConfig(runtime);
  assert.equal(liveConfig.hybridTokenThreshold, 450);
  assert.equal(liveConfig.source, "remote_config_live");

  const queue = new OfflineSyncQueue([payload]);
  assert.equal(queue.pendingCount(), 1);
  const flushResult = await queue.flush((rec) => persistTriageRecord(runtime, rec));
  assert.equal(flushResult.flushed, 1);
  assert.equal(flushResult.remaining, 0);
  assert.equal(sdk.storedDocs.length, 1);
  assert.equal(sdk.storedDocs[0].col, "field_inspections");
});

test("real Firebase JS SDK v13+ modules export Firebase AI Logic hybrid inference symbols", async () => {
  const [appMod, appCheckMod, aiMod, rcMod, fsMod] = await Promise.all([
    import("firebase/app"),
    import("firebase/app-check"),
    import("firebase/ai"),
    import("firebase/remote-config"),
    import("firebase/firestore"),
  ]);
  assert.equal(typeof appMod.initializeApp, "function");
  assert.equal(typeof appCheckMod.initializeAppCheck, "function");
  assert.equal(typeof appCheckMod.ReCaptchaEnterpriseProvider, "function");
  assert.equal(typeof aiMod.getAI, "function");
  assert.equal(typeof aiMod.getGenerativeModel, "function");
  assert.equal(typeof aiMod.GoogleAIBackend, "function");
  assert.equal(aiMod.InferenceMode.PREFER_ON_DEVICE, "prefer_on_device");
  assert.equal(aiMod.InferenceMode.ONLY_ON_DEVICE, "only_on_device");
  assert.equal(aiMod.InferenceMode.PREFER_IN_CLOUD, "prefer_in_cloud");
  assert.equal(aiMod.InferenceSource.ON_DEVICE, "on_device");
  assert.equal(aiMod.InferenceSource.IN_CLOUD, "in_cloud");
  assert.equal(typeof rcMod.getRemoteConfig, "function");
  assert.equal(typeof rcMod.fetchAndActivate, "function");
  assert.equal(typeof fsMod.getFirestore, "function");
  assert.equal(typeof fsMod.collection, "function");
  assert.equal(typeof fsMod.addDoc, "function");
});

test("vertical-slice architecture has zero cross-feature sibling imports", () => {
  const featuresRoot = path.join(PROJECT_ROOT, "src", "features");
  const bricks = fs.readdirSync(featuresRoot).filter((n) => fs.statSync(path.join(featuresRoot, n)).isDirectory());
  assert.ok(bricks.length >= 2);
  for (const brick of bricks) {
    const src = fs.readFileSync(path.join(featuresRoot, brick, "index.mjs"), "utf-8");
    for (const sibling of bricks) {
      if (sibling !== brick) {
        assert.ok(!src.includes(`features/${sibling}`), `${brick} must not import sibling ${sibling}`);
      }
    }
  }
});

test("open-source Apache-2.0 LICENSE and public release files pass hygiene checks", () => {
  const licenseText = fs.readFileSync(path.join(PROJECT_ROOT, "LICENSE"), "utf-8");
  assert.ok(licenseText.includes("Apache License"), "LICENSE must start with Apache License header");
  assert.ok(licenseText.includes("9. Accepting Warranty or Additional Liability."), "LICENSE must contain full Sections 1-9 for GitHub detection");
  assert.ok(licenseText.length >= 10000, "Full Apache-2.0 LICENSE text must exceed 10 KB");

  const html = fs.readFileSync(path.join(PROJECT_ROOT, "web", "index.html"), "utf-8");
  assert.equal(html.includes("innerHTML"), false, "web/index.html must never use innerHTML");

  const readme = fs.readFileSync(path.join(PROJECT_ROOT, "README.md"), "utf-8");
  const localHomePrefix = ["", "Users", ""].join("/");
  assert.equal(readme.includes(localHomePrefix), false, "README.md must not leak machine-local filesystem paths");
});
