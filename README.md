# FieldNote Hybrid

Offline-first field inspection and compliance triage workbench built for **#BuildHybridAI 2026** using **Firebase AI Logic Hybrid Inference** (`firebase/ai`), **Firebase App Check**, **Firebase Remote Config**, and **Cloud Firestore**.

## Problem & Value Proposition

Field technicians inspecting boiler rooms, underground storage tank (UST) vaults, mechanical closets, and rural fuel sites routinely work in cellular dead zones while handling tenant and operator PII (phone numbers, email addresses, SSNs). Cloud-only AI tools stall underground and expose unredacted PII on external networks; on-device-only tools choke on multi-page municipal and air-district compliance dockets.

**FieldNote Hybrid** solves both constraints in a single browser workbench:
- **Zero-connectivity local triage (`ONLY_ON_DEVICE` / `PREFER_ON_DEVICE`, Chrome Gemini Nano 4):** Classifies hazards, runs deterministic local PII redaction, and generates fast on-device action plans with zero cloud token cost.
- **Automatic cloud escalation (`PREFER_IN_CLOUD`, Gemini 2.5 Flash via `GoogleAIBackend`):** Escalates multi-page compliance dockets exceeding the Firebase Remote Config token budget (`600` tokens by default) or browsers without Gemini Nano 4, only after local PII scrubbing completes.
- **Offline-first audit queue:** Buffers inspections locally when underground and flushes sanitized records to Cloud Firestore once connectivity returns.

## Runtime Firebase Architecture

| Firebase Product | Runtime Module | How It Runs |
| :--- | :--- | :--- |
| **Firebase AI Logic (`firebase/ai`)** | `src/kernel/firebase_bootstrap.mjs`, `src/features/hybrid_router/index.mjs` | Imports `getAI`, `getGenerativeModel`, `GoogleAIBackend`, `InferenceMode`, and `InferenceSource`; builds `HybridParams` (`mode`, `inCloudParams`, `onDeviceParams`) and invokes `model.generateContent(prompt)` at runtime. |
| **Firebase App Check (`firebase/app-check`)** | `src/kernel/firebase_bootstrap.mjs` | Enforces App Check before initializing AI Logic using `ReCaptchaEnterpriseProvider` and `FIREBASE_APPCHECK_DEBUG_TOKEN` support for local evaluation. |
| **Firebase Remote Config (`firebase/remote-config`)** | `src/kernel/firebase_bootstrap.mjs` | Calls `fetchAndActivate`, `getNumber`, `getBoolean`, and `getString` to dynamically tune `hybrid_token_threshold`, `prefer_on_device_enabled`, `cloud_model_name`, and `on_device_temperature`. |
| **Cloud Firestore (`firebase/firestore`)** | `src/kernel/firebase_bootstrap.mjs`, `src/features/field_triage/index.mjs` | Persists sanitized triage logs via `collection`, `addDoc`, and `serverTimestamp`, backed by `OfflineSyncQueue` for basement dead zones. |

## Project Structure (Vertical Slices)

- `src/kernel/firebase_bootstrap.mjs` — Firebase App, App Check, AI Logic (`GoogleAIBackend`), Remote Config, and Firestore runtime bootstrap.
- `src/features/hybrid_router/index.mjs` — Deterministic hybrid routing policy (`ONLY_ON_DEVICE`, `PREFER_ON_DEVICE`, `PREFER_IN_CLOUD`), prompt builder, and `runHybridInference()` telemetry wrapper.
- `src/features/field_triage/index.mjs` — Mandatory local PII redaction (SSN, email, phone), hazard SLA classification, offline fallback guidance, and `OfflineSyncQueue`.
- `web/index.html` & `web/app.mjs` — Responsive Warm Editorial Chrome workbench with keyboard shortcuts (`1`, `2`, `3`, `Ctrl+Enter`), field presets, live token budget meter, and optional live Firebase project connection drawer.
- `scripts/serve.mjs` — Zero-dependency local HTTP server (`npm start`).
- `tests/hybrid_ai.test.mjs` — Node test suite validating real `firebase@13.4+` SDK exports, App Check enforcement, `HybridParams`, PII redaction, Remote Config, Firestore queue flush, and vertical-slice boundaries.

## Quickstart & Verification

Requires Node.js 20+ and Google Chrome (Desktop with Gemini Nano / Prompt API enabled for local on-device Web AI).

```bash
npm install
npm test
npm start
```

Open `http://127.0.0.1:4173/` in Google Chrome:
1. Choose a **Field inspection preset** or type an observation containing phone/email/SSN strings.
2. Press `1` to toggle **Network: Online / Basement Offline**, `2` to toggle **Gemini Nano 4: Ready / Unavailable**, and `3` to toggle **Strict Local Only**.
3. Click **Run hybrid triage** (or press `Ctrl+Enter`) to inspect local PII redaction, token budget routing, triage plan output, and the Firestore sync queue.
4. Expand **Connect live Firebase AI Logic project (optional)** to enter your Firebase project credentials and run live hybrid calls with App Check debug token or reCAPTCHA Enterprise. No API keys or secrets are stored in this repository.

## License

Licensed under the **Apache License, Version 2.0**. See [LICENSE](./LICENSE).
