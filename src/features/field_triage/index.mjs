/**
 * Field inspection triage, mandatory local PII redaction before cloud escalation,
 * deterministic offline fallback guidance, and offline-first Firestore sync queue.
 */

const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const CRITICAL_TERMS = [
  "gas leak",
  "exposed live wire",
  "structural crack",
  "carbon monoxide",
  "backflow failure",
  "arc flash",
  "vapor leak",
  "overfill alarm",
];
const HIGH_TERMS = [
  "corroded shutoff",
  "missing gfci",
  "pressure drop",
  "grease trap overflow",
  "ungrounded panel",
  "spill bucket",
  "secondary containment",
];

export function redactLocalPii(rawText) {
  let redactedCount = 0;
  const replaceCount = (text, regex, tag) =>
    text.replace(regex, () => {
      redactedCount += 1;
      return tag;
    });

  let clean = String(rawText || "");
  clean = replaceCount(clean, SSN_RE, "[REDACTED_SSN]");
  clean = replaceCount(clean, EMAIL_RE, "[REDACTED_EMAIL]");
  clean = replaceCount(clean, PHONE_RE, "[REDACTED_PHONE]");
  return { cleanText: clean, redactedCount };
}

export function classifyFieldHazard(noteText) {
  const lower = String(noteText || "").toLowerCase();
  const matchedCritical = CRITICAL_TERMS.filter((term) => lower.includes(term));
  if (matchedCritical.length > 0) {
    return { severity: "CRITICAL", slaHours: 2, requiresStopWork: true, matchedTerms: matchedCritical };
  }
  const matchedHigh = HIGH_TERMS.filter((term) => lower.includes(term));
  if (matchedHigh.length > 0) {
    return { severity: "HIGH", slaHours: 24, requiresStopWork: false, matchedTerms: matchedHigh };
  }
  return { severity: "ROUTINE", slaHours: 72, requiresStopWork: false, matchedTerms: [] };
}

export function buildDeterministicGuidance(payload) {
  const { siteId, hazard } = payload;
  if (hazard.severity === "CRITICAL") {
    return [
      `1. Immediate Stop-Work at ${siteId}: Isolate power, fuel, or gas feed and clear non-essential personnel (${hazard.matchedTerms.join(", ")}).`,
      "2. Compliance Check: Log lockout-tagout photo, notify AHJ/site manager, and verify zero leak or live voltage before re-energizing.",
      `3. Dispatch SLA: Resolve and verify within ${hazard.slaHours} hours; retain signed clearance in Firestore audit log.`,
    ].join("\n");
  }
  if (hazard.severity === "HIGH") {
    return [
      `1. Priority Containment at ${siteId}: Tag affected hardware (${hazard.matchedTerms.join(", ")}) and schedule licensed repair.`,
      "2. Compliance Check: Document pressure/continuity readings and check secondary containment or GFCI test trip.",
      `3. Dispatch SLA: Complete corrective work within ${hazard.slaHours} hours before next shift audit.`,
    ].join("\n");
  }
  return [
    `1. Routine Maintenance at ${siteId}: No immediate hazard trigger detected; log standard preventive inspection.`,
    "2. Compliance Check: Confirm gauge calibration seal, filter date stamp, and dry containment sumps.",
    `3. Dispatch SLA: Archive report within ${hazard.slaHours} hours during normal sync window.`,
  ].join("\n");
}

export function prepareTriagePayload(rawNote, { siteId = "SITE-001", isOnline = true } = {}) {
  const { cleanText, redactedCount } = redactLocalPii(rawNote);
  const hazard = classifyFieldHazard(cleanText);
  return {
    siteId: String(siteId || "SITE-001").trim(),
    sanitizedNote: cleanText,
    redactedPiiCount: redactedCount,
    hazard,
    syncStatus: isOnline ? "SYNCED_FIRESTORE" : "QUEUED_OFFLINE",
    createdAtIso: new Date().toISOString(),
  };
}

/**
 * Offline-first sync queue that buffers inspection payloads in basements/dead zones
 * and flushes them into Cloud Firestore once connectivity returns.
 */
export class OfflineSyncQueue {
  constructor(initialItems = []) {
    this.items = Array.isArray(initialItems) ? [...initialItems] : [];
  }

  enqueue(record) {
    this.items.unshift({ ...record });
    return this.items.length;
  }

  pendingCount() {
    return this.items.filter((item) => item.syncStatus === "QUEUED_OFFLINE").length;
  }

  async flush(persistFn) {
    if (typeof persistFn !== "function") {
      throw new Error("persistFn callback is required to flush OfflineSyncQueue");
    }
    let flushed = 0;
    for (const item of this.items) {
      if (item.syncStatus !== "QUEUED_OFFLINE") continue;
      const res = await persistFn(item);
      if (res && res.persisted) {
        item.syncStatus = "SYNCED_FIRESTORE";
        item.firestoreDocId = res.docId || null;
        flushed += 1;
      }
    }
    return { flushed, remaining: this.pendingCount() };
  }
}
