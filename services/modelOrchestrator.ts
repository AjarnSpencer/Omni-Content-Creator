/**
 * Self-Healing Client Model Orchestration Layer
 *
 * Hydrates live model tiers from the server's scheduled ModelRegistryService (/api/models/registry),
 * automatically skips quarantined (403/404) models, ranks highest-quality verified models first,
 * and triggers an automatic on-error live refresh + retry pass if all cached models fail.
 */

import type { ModelTier, RegistrySnapshot } from '../types';

export const IMAGE_GENERATION_TIER: readonly string[] = [
  'gemini-3.1-flash-lite-image',
  'gemini-3-pro-image',
  'gemini-nano-banana-3',
];

export const TTS_AUDIO_TIER: readonly string[] = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
];

export const TEXT_GENERATION_TIER: readonly string[] = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-4-carbon',
];

const STATIC_FALLBACKS: Record<ModelTier, readonly string[]> = {
  text: TEXT_GENERATION_TIER,
  image: IMAGE_GENERATION_TIER,
  tts: TTS_AUDIO_TIER,
};

let cachedSnapshot: RegistrySnapshot | null = null;
const registryListeners = new Set<(snapshot: RegistrySnapshot) => void>();

export function subscribeToModelRegistry(listener: (snapshot: RegistrySnapshot) => void): () => void {
  registryListeners.add(listener);
  if (cachedSnapshot) {
    listener(cachedSnapshot);
  }
  return () => {
    registryListeners.delete(listener);
  };
}

export function getCachedModelRegistry(): RegistrySnapshot | null {
  return cachedSnapshot;
}

export function hydrateModelRegistry(snapshot: RegistrySnapshot): void {
  cachedSnapshot = snapshot;
  registryListeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export async function fetchModelRegistry(): Promise<RegistrySnapshot> {
  const response = await fetch('/api/models/registry', {
    method: 'GET',
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`Failed to load model registry (HTTP ${response.status})`);
  }
  const snapshot: RegistrySnapshot = await response.json();
  hydrateModelRegistry(snapshot);
  return snapshot;
}

export async function triggerModelRegistryRefresh(): Promise<RegistrySnapshot> {
  const response = await fetch('/api/models/refresh', {
    method: 'POST',
    cache: 'no-store',
  });
  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(errData.error || `Model refresh failed (HTTP ${response.status})`);
  }
  const snapshot: RegistrySnapshot = await response.json();
  hydrateModelRegistry(snapshot);
  return snapshot;
}

/**
 * Returns the live quality-first, verified-first candidate list for a tier,
 * automatically excluding models quarantined by live permission probes.
 */
export function getLiveTierModels(tier: ModelTier): string[] {
  if (!cachedSnapshot) {
    return [...STATIC_FALLBACKS[tier]];
  }
  const entries = cachedSnapshot.tiers[tier] || [];
  const active = entries.filter((e) => e.status !== 'quarantined').map((e) => e.id);
  if (active.length > 0) {
    return active;
  }
  // If every entry is currently quarantined, still return the discovered/baseline list
  // so an explicit user retry or auto-heal pass can test recovery.
  const all = entries.map((e) => e.id);
  return all.length > 0 ? all : [...STATIC_FALLBACKS[tier]];
}

export function isModelQuarantined(tier: ModelTier, modelId: string): boolean {
  if (!cachedSnapshot || !modelId || modelId === 'auto') return false;
  const entry = (cachedSnapshot.tiers[tier] || []).find((e) => e.id === modelId);
  return entry?.status === 'quarantined';
}

export interface TierExecutionResult<T> {
  result: T;
  modelUsed: string;
}

export const isInvalidApiKeyError = (error: any): boolean => {
  if (!error) return false;
  const msg = (error.message || '').toLowerCase();
  return (
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('invalid api key')
  );
};

/**
 * Checks if an error is a candidate for model failover (e.g. model deprecated, sunset, unsupported, or permission-blocked).
 */
export const isFailoverCandidateError = (error: any): boolean => {
  if (!error || isInvalidApiKeyError(error)) return false;
  const status = error.status || error.statusCode;
  const msg = (error.message || '').toLowerCase();

  return (
    status === 404 ||
    status === 400 ||
    status === 403 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    msg.includes('not found') ||
    msg.includes('deprecated') ||
    msg.includes('unsupported') ||
    msg.includes('forbidden') ||
    msg.includes('permission denied') ||
    msg.includes('permission_denied') ||
    msg.includes('access forbidden') ||
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('unavailable')
  );
};

function isPermissionOrNotFoundError(error: any): boolean {
  if (isInvalidApiKeyError(error)) return false;
  const status = error?.status || error?.statusCode;
  const msg = (error?.message || '').toLowerCase();
  return (
    status === 403 ||
    status === 404 ||
    msg.includes('permission denied') ||
    msg.includes('permission_denied') ||
    msg.includes('forbidden') ||
    msg.includes('not found')
  );
}

function buildOrderedCandidates(
  tierKey: ModelTier | null,
  baseModels: readonly string[],
  preferredModel?: string
): string[] {
  const liveList = tierKey ? getLiveTierModels(tierKey) : [...baseModels];
  const normalizedPref = preferredModel && preferredModel !== 'auto' ? preferredModel.trim() : '';

  if (!normalizedPref) {
    return liveList;
  }

  // If the user's preferred model is already quarantined in the live registry,
  // automatically skip it and use the live verified pool so generation doesn't stall.
  if (tierKey && isModelQuarantined(tierKey, normalizedPref) && liveList.some((m) => m !== normalizedPref)) {
    console.info(
      `[ModelOrchestrator] Skipping quarantined model "${normalizedPref}" in ${tierKey} tier; routing via live verified models.`
    );
    return liveList.filter((m) => m !== normalizedPref);
  }

  return [normalizedPref, ...liveList.filter((m) => m !== normalizedPref)];
}

export function isDailyQuotaError(error: any): boolean {
  const msg = String(error?.message || error || '').toLowerCase();
  return (
    msg.includes('per day') ||
    msg.includes('perday') ||
    msg.includes('requests per day') ||
    msg.includes('free_tier_requests') ||
    msg.includes('limit: 0') ||
    (msg.includes('exceeded your current quota') && msg.includes('limit:'))
  );
}

/**
 * Executes a call across a live, auto-updated tier of models.
 * Automatically skips quarantined models, cascades on failure, and performs a single
 * live server-side auto-heal refresh if all initially cached models fail with 403/404.
 */
export async function executeTierWithFailover<T>(
  tierName: string,
  tierOrModels: ModelTier | readonly string[],
  fn: (model: string) => Promise<T>,
  preferredModel?: string
): Promise<TierExecutionResult<T>> {
  const tierKey: ModelTier | null =
    typeof tierOrModels === 'string' ? tierOrModels : null;

  // Ensure registry is hydrated on first call if available
  if (tierKey && !cachedSnapshot) {
    try {
      await fetchModelRegistry();
    } catch {
      // Non-fatal; continue with curated baselines
    }
  }

  const baseModels: readonly string[] =
    typeof tierOrModels === 'string' ? getLiveTierModels(tierOrModels) : tierOrModels;
  const orderedModels = buildOrderedCandidates(tierKey, baseModels, preferredModel);

  const errors: { model: string; error: string; status?: number }[] = [];
  const attempted = new Set<string>();

  const runCandidates = async (candidates: string[]): Promise<TierExecutionResult<T> | null> => {
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      if (attempted.has(model)) continue;
      attempted.add(model);

      try {
        console.log(`[ModelOrchestrator] Trying ${tierName} model (${attempted.size}): ${model}`);
        const result = await fn(model);
        return { result, modelUsed: model };
      } catch (err: any) {
        if (isInvalidApiKeyError(err)) {
          const keyErr: any = new Error(
            'The server GEMINI_API_KEY was rejected as invalid or revoked (API_KEY_INVALID). Open Settings > Secrets and set a valid Gemini API key, then retry.'
          );
          keyErr.status = 400;
          throw keyErr;
        }
        console.warn(`[ModelOrchestrator] Model ${model} in ${tierName} failed:`, err.message || err);
        errors.push({
          model,
          error: err.message || String(err),
          status: err.status || err.statusCode,
        });

        if (i < candidates.length - 1 && isFailoverCandidateError(err)) {
          console.info(`[ModelOrchestrator] Cascading to next ${tierName} candidate: ${candidates[i + 1]}`);
        }
      }
    }
    return null;
  };

  const firstPass = await runCandidates(orderedModels);
  if (firstPass) return firstPass;

  // Auto-heal pass: if every candidate failed with 403/404, refresh live Google catalog + probes
  // and immediately try any newly discovered working model(s).
  const hitPermissionOrNotFound = errors.some((e) =>
    isPermissionOrNotFoundError({ status: e.status, message: e.error })
  );

  if (tierKey && hitPermissionOrNotFound) {
    try {
      console.info(`[ModelOrchestrator] All cached ${tierName} candidates failed. Triggering live auto-heal refresh...`);
      const freshSnapshot = await triggerModelRegistryRefresh();
      const healedCandidates = (freshSnapshot.tiers[tierKey] || [])
        .filter((m) => m.status !== 'quarantined' && !attempted.has(m.id))
        .map((m) => m.id);

      if (healedCandidates.length > 0) {
        console.info(`[ModelOrchestrator] Auto-heal discovered ${healedCandidates.length} unattempted ${tierName} model(s):`, healedCandidates);
        const healedPass = await runCandidates(healedCandidates);
        if (healedPass) return healedPass;
      }
    } catch (healErr: any) {
      console.warn('[ModelOrchestrator] Live auto-heal refresh failed:', healErr?.message || healErr);
    }
  }

  const allPermissionDenied =
    errors.length > 0 &&
    errors.every((e) => {
      const msg = (e.error || '').toLowerCase();
      return e.status === 403 || msg.includes('permission denied') || msg.includes('forbidden');
    });

  const allDailyQuota =
    errors.length > 0 &&
    errors.every((e) => isDailyQuotaError(e.error));

  const errorSummary = errors.map((e) => `[${e.model}: ${e.error}]`).join(', ');
  if (allDailyQuota) {
    const quotaErr: any = new Error(
      `Free-Tier Daily Quota Limit reached for ${tierName} (${errors.map(e => e.model).join(', ')} — Google Free Tier caps TTS at 10 requests/day per model). Any already-generated slides are still saved.`
    );
    quotaErr.status = 429;
    quotaErr.isDailyQuota = true;
    throw quotaErr;
  }

  if (allPermissionDenied) {
    throw new Error(
      `All available models in ${tierName} were denied by the Gemini API (403 Permission Denied). Your deployed environment's GEMINI_API_KEY in Settings > Secrets appears restricted or lacks Generative Language API / billing access. Details: ${errorSummary}`
    );
  }

  throw new Error(`All models in ${tierName} tier failed. Details: ${errorSummary}`);
}
