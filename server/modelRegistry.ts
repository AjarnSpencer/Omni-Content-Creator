/**
 * Free-Tier-First Gemini Model Registry (Zero Idle Spend)
 *
 * - Ranks free-tier Gemini models first (gemini-4-hydrogen, gemini-3.1-flash-lite,
 *   gemini-3.8-flash-lite-tts, gemini-3.8-flash-tts) while keeping paid Pro & AI Image
 *   models strictly opt-in.
 * - Zero idle background API probing: no boot-time generation probes and no 6-hour
 *   background billing timers. Users can run manual verification on demand, and runtime
 *   errors still quarantine blocked models and fail over automatically.
 */

import { GoogleGenAI } from '@google/genai';
import type { ModelEntry, ModelHealthStatus, ModelTier, RegistrySnapshot } from '../types';

export const REFRESH_INTERVAL_MS = 0; // Disabled by default for zero idle API spend
const AUTO_HEAL_COOLDOWN_MS = 60 * 1000;
const MAX_PROBES_PER_TIER = {
  text: 3,
  image: 2,
  tts: 2,
} as const;
const TARGET_VERIFIED_PER_TIER = {
  text: 2,
  image: 1,
  tts: 1,
} as const;

interface BaselineSpec {
  id: string;
  displayName: string;
  description: string;
  tier: ModelTier;
  freeTier: boolean;
  baseRank: number;
}

const CURATED_BASELINES: BaselineSpec[] = [
  // Text & Logic Tier (Free-Tier First; Paid Pro Models Opt-In)
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    description: 'Free-tier fast & resilient Gemini 4 Flash for infographics & narratives.',
    tier: 'text',
    freeTier: true,
    baseRank: 1000,
  },
  {
    id: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash Lite',
    description: 'Free-tier high-availability fallback for broad API key compatibility.',
    tier: 'text',
    freeTier: true,
    baseRank: 960,
  },
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    description: 'Paid Pro tier — flagship editorial writer (opt-in).',
    tier: 'text',
    freeTier: false,
    baseRank: 860,
  },
  {
    id: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    description: 'Paid Pro tier — intricate scholarly reasoning (opt-in).',
    tier: 'text',
    freeTier: false,
    baseRank: 840,
  },
  {
    id: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    description: 'Paid Pro tier — deep architectural reasoning (opt-in).',
    tier: 'text',
    freeTier: false,
    baseRank: 820,
  },

  // Speech / TTS Tier (Free-Tier First)
  {
    id: 'gemini-3.8-flash-lite-tts',
    displayName: 'Gemini 3.8 Flash Lite TTS',
    description: 'Free-tier low-latency, high-efficiency cloud speech synthesis.',
    tier: 'tts',
    freeTier: true,
    baseRank: 1000,
  },
  {
    id: 'gemini-3.8-flash-tts',
    displayName: 'Gemini 3.8 Flash TTS',
    description: 'Free-tier expressive voice design & narrative pacing.',
    tier: 'tts',
    freeTier: true,
    baseRank: 960,
  },

  // Image Generation Tier (Strictly Opt-In Paid Tier — Procedural Canvas Used by Default)
  {
    id: 'gemini-3.1-flash-lite-image',
    displayName: 'Gemini 3.1 Flash Lite Image',
    description: 'Paid tier opt-in — fast visual background generation.',
    tier: 'image',
    freeTier: false,
    baseRank: 900,
  },
  {
    id: 'gemini-3-pro-image',
    displayName: 'Gemini 3 Pro Image',
    description: 'Paid tier opt-in — high-detail visual art generation.',
    tier: 'image',
    freeTier: false,
    baseRank: 880,
  },
  {
    id: 'gemini-nano-banana-3',
    displayName: 'Nano Banana 3',
    description: 'Paid tier opt-in — high-resolution art & illustration synthesis.',
    tier: 'image',
    freeTier: false,
    baseRank: 860,
  },
];

// Strictly prohibited legacy/deprecated models & non-applicable families
const DEPRECATED_OR_EXCLUDED_PATTERNS: RegExp[] = [
  /^gemini-1(\.|$|-)/i,
  /^gemini-pro($|-)/i,
  /^gemini-2\.0($|-)/i,
  /^gemini-ultra/i,
  /embedding/i,
  /^aqa$/i,
  /bison/i,
  /gecko/i,
  /learnlm/i,
  /gemma/i,
  /imagen/i,
  /veo/i,
  /lyria/i,
  /genie/i,
  /omni/i,
  /decision/i,
  /transcribe/i,
  /translate/i,
  /live/i,
  /robotics/i,
  /computer-use/i,
  /deep-research/i,
  /native-audio/i,
  /dialog/i,
];

const STATUS_PRIORITY: Record<ModelHealthStatus, number> = {
  verified: 4,
  unverified: 3,
  rate_limited: 2,
  quarantined: 1,
};

function normalizeModelId(rawName: string): string {
  return rawName.replace(/^models\//i, '').trim();
}

function isDeprecatedOrExcluded(modelId: string): boolean {
  if (!modelId) return true;
  if (!modelId.toLowerCase().startsWith('gemini-')) return true;
  return DEPRECATED_OR_EXCLUDED_PATTERNS.some((re) => re.test(modelId));
}

function classifyTier(modelId: string): ModelTier | null {
  const lower = modelId.toLowerCase();
  if (lower.includes('-tts')) return 'tts';
  if (lower.includes('-image') || lower.includes('nano-banana')) return 'image';
  return 'text';
}

function inferFreeTier(modelId: string, tier: ModelTier): boolean {
  const baseline = CURATED_BASELINES.find((b) => b.id === modelId);
  if (baseline) return baseline.freeTier;
  if (tier === 'image') return false;
  const lower = modelId.toLowerCase();
  if (lower.includes('neon') || lower.includes('argon') || lower.includes('carbon') || lower.includes('-pro')) {
    return false;
  }
  return lower.includes('hydrogen') || lower.includes('flash');
}

function formatFriendlyName(modelId: string, apiDisplayName?: string): string {
  if (apiDisplayName && apiDisplayName.trim().length > 0 && apiDisplayName.trim().length <= 42) {
    return apiDisplayName.trim();
  }
  return modelId
    .split('-')
    .map((part) => {
      if (part.toLowerCase() === 'tts') return 'TTS';
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/**
 * Computes a free-tier-first priority score so free-tier eligible models rank ahead
 * of paid Pro models by default, preventing surprise billing on standard API keys.
 */
function computeQualityRank(modelId: string, tier: ModelTier): number {
  const baseline = CURATED_BASELINES.find((b) => b.id === modelId);
  if (baseline) return baseline.baseRank;

  const lower = modelId.toLowerCase();
  const isFree = inferFreeTier(modelId, tier);
  let versionScore = 400;
  const verMatch = lower.match(/gemini-(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = parseInt(verMatch[1], 10);
    const minor = verMatch[2] ? parseInt(verMatch[2], 10) : 0;
    versionScore = major * 120 + minor * 10;
  }

  let familyBonus = 40;
  if (tier === 'text') {
    if (lower.includes('hydrogen')) familyBonus = 220;
    else if (lower.includes('flash-lite')) familyBonus = 190;
    else if (lower.includes('flash')) familyBonus = 175;
    else if (lower.includes('neon')) familyBonus = 110;
    else if (lower.includes('argon')) familyBonus = 95;
    else if (lower.includes('carbon')) familyBonus = 85;
    else if (lower.includes('pro')) familyBonus = 80;
  } else if (tier === 'image') {
    if (lower.includes('flash-lite')) familyBonus = 140;
    else if (lower.includes('flash')) familyBonus = 120;
    else if (lower.includes('pro')) familyBonus = 110;
    else if (lower.includes('nano-banana')) familyBonus = 100;
  } else if (tier === 'tts') {
    if (lower.includes('flash-lite')) familyBonus = 200;
    else if (lower.includes('flash')) familyBonus = 180;
    else if (lower.includes('pro')) familyBonus = 90;
  }

  const freeTierBonus = isFree ? 200 : 0;
  const previewPenalty = lower.includes('-exp') ? -15 : lower.includes('-preview') ? -5 : 0;
  return versionScore + familyBonus + freeTierBonus + previewPenalty;
}

function sortEntries(entries: ModelEntry[]): ModelEntry[] {
  return [...entries].sort((a, b) => {
    const statusDiff = STATUS_PRIORITY[b.status] - STATUS_PRIORITY[a.status];
    if (statusDiff !== 0) return statusDiff;
    return b.qualityRank - a.qualityRank;
  });
}

function isInvalidApiKeyMessage(message: string): boolean {
  const lower = (message || '').toLowerCase();
  return (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key')
  );
}

function classifyErrorStatus(status: number, message: string): ModelHealthStatus {
  if (isInvalidApiKeyMessage(message)) {
    return 'unverified';
  }
  const lower = (message || '').toLowerCase();
  if (
    status === 403 ||
    status === 404 ||
    status === 400 ||
    lower.includes('permission denied') ||
    lower.includes('permission_denied') ||
    lower.includes('forbidden') ||
    lower.includes('not found') ||
    lower.includes('deprecated') ||
    lower.includes('not supported') ||
    lower.includes('unsupported')
  ) {
    return 'quarantined';
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota') || lower.includes('rate limit')) {
    return 'rate_limited';
  }
  return 'unverified';
}

export interface GeminiClientFactory {
  (): { ai: GoogleGenAI | null; hasApiKey: boolean };
}

export interface UpstreamErrorExtractor {
  (error: any): { status: number; message: string };
}

export interface RefreshOptions {
  probeText?: boolean;
  probeTts?: boolean;
  probeImage?: boolean;
}

export class ModelRegistryService {
  private entries = new Map<string, ModelEntry>();
  private isRefreshing = false;
  private activeRefreshPromise: Promise<RegistrySnapshot> | null = null;
  private lastUpdatedAt: string | null = null;
  private nextScheduledRefreshAt: string | null = null;
  private catalogDiscoveryOk = false;
  private catalogDiscoveryError: string | undefined;
  private invalidApiKeyDetected = false;
  private discoveredCount = 0;
  private lastAutoHealTriggeredAt = 0;

  constructor(
    private readonly createClient: GeminiClientFactory,
    private readonly extractError: UpstreamErrorExtractor
  ) {
    this.seedBaselines();
  }

  private seedBaselines(): void {
    for (const spec of CURATED_BASELINES) {
      if (!this.entries.has(spec.id)) {
        this.entries.set(spec.id, {
          id: spec.id,
          displayName: spec.displayName,
          description: spec.description,
          tier: spec.tier,
          freeTier: spec.freeTier,
          status: 'unverified',
          source: 'baseline',
          qualityRank: spec.baseRank,
          lastCheckedAt: null,
        });
      }
    }
  }

  /**
   * Zero-idle-spend mode: intentionally does NOT launch background timers or boot-time
   * paid probes. Catalog discovery & verification run only when explicitly requested
   * by the user or reactively when a live generation request fails.
   */
  public startScheduler(): void {
    this.nextScheduledRefreshAt = null;
    console.log('[ModelRegistry] Initialized in Free-Tier-First / Zero-Idle-Spend mode (automatic background probing disabled).');
  }

  public getSnapshot(): RegistrySnapshot {
    const { hasApiKey } = this.createClient();
    const allEntries = Array.from(this.entries.values());

    const text = sortEntries(allEntries.filter((e) => e.tier === 'text'));
    const image = sortEntries(allEntries.filter((e) => e.tier === 'image'));
    const tts = sortEntries(allEntries.filter((e) => e.tier === 'tts'));

    const pickActive = (list: ModelEntry[]): string | null => {
      const verifiedFree = list.find((m) => m.status === 'verified' && m.freeTier);
      if (verifiedFree) return verifiedFree.id;
      const unblockedFree = list.find((m) => m.status !== 'quarantined' && m.freeTier);
      if (unblockedFree) return unblockedFree.id;
      const verified = list.find((m) => m.status === 'verified');
      if (verified) return verified.id;
      const nonQuarantined = list.find((m) => m.status !== 'quarantined');
      return nonQuarantined ? nonQuarantined.id : null;
    };

    const isAllBlocked = (list: ModelEntry[]): boolean =>
      list.length > 0 && list.every((m) => m.status === 'quarantined');

    const allTextBlocked = isAllBlocked(text);
    const allImageBlocked = isAllBlocked(image);
    const allTtsBlocked = isAllBlocked(tts);

    let diagnosticCode: RegistrySnapshot['diagnosticCode'] = null;
    if (!hasApiKey) {
      diagnosticCode = 'MISSING_API_KEY';
    } else if (this.invalidApiKeyDetected) {
      diagnosticCode = 'INVALID_API_KEY';
    } else if (allTextBlocked) {
      const hasAccessDenied = text.some((m) => {
        const err = (m.lastError || '').toLowerCase();
        return (
          m.lastStatus === 403 ||
          err.includes('access_denied') ||
          err.includes('permission denied on the service') ||
          err.includes('auth key') ||
          err.includes('service account')
        );
      });
      diagnosticCode = hasAccessDenied ? 'GCP_AUTH_KEY_RESTRICTION_CONFLICT' : 'ALL_MODELS_QUARANTINED';
    }

    return {
      environment: process.env.NODE_ENV || 'development',
      hasApiKey,
      isRefreshing: this.isRefreshing,
      lastUpdatedAt: this.lastUpdatedAt,
      nextScheduledRefreshAt: this.nextScheduledRefreshAt,
      refreshIntervalMs: REFRESH_INTERVAL_MS,
      idleProbingDisabled: true,
      catalogDiscoveryOk: this.catalogDiscoveryOk,
      catalogDiscoveryError: this.catalogDiscoveryError,
      discoveredCount: this.discoveredCount,
      tiers: { text, image, tts },
      activeDefaults: {
        text: pickActive(text),
        image: pickActive(image),
        tts: pickActive(tts),
      },
      allTextBlocked,
      allImageBlocked,
      allTtsBlocked,
      diagnosticCode,
    };
  }

  public reportModelSuccess(rawModelId: string): void {
    this.invalidApiKeyDetected = false;
    const id = normalizeModelId(rawModelId);
    if (!id || isDeprecatedOrExcluded(id)) return;
    const existing = this.entries.get(id);
    const now = new Date().toISOString();
    if (existing) {
      existing.status = 'verified';
      existing.lastCheckedAt = now;
      existing.lastError = undefined;
      existing.lastStatus = 200;
    } else {
      const tier = classifyTier(id);
      if (tier) {
        this.entries.set(id, {
          id,
          displayName: formatFriendlyName(id),
          tier,
          freeTier: inferFreeTier(id, tier),
          status: 'verified',
          source: 'discovered',
          qualityRank: computeQualityRank(id, tier),
          lastCheckedAt: now,
          lastStatus: 200,
        });
      }
    }
  }

  public reportModelError(rawModelId: string, status: number, message: string): void {
    if (isInvalidApiKeyMessage(message)) {
      this.invalidApiKeyDetected = true;
      this.catalogDiscoveryError = message;
      return;
    }
    const id = normalizeModelId(rawModelId);
    if (!id) return;
    const nextHealth = classifyErrorStatus(status, message);
    const now = new Date().toISOString();

    let entry = this.entries.get(id);
    if (!entry) {
      const tier = classifyTier(id);
      if (!tier) return;
      entry = {
        id,
        displayName: formatFriendlyName(id),
        tier,
        freeTier: inferFreeTier(id, tier),
        status: nextHealth,
        source: 'discovered',
        qualityRank: computeQualityRank(id, tier),
        lastCheckedAt: now,
        lastError: message,
        lastStatus: status,
      };
      this.entries.set(id, entry);
    } else {
      entry.status = nextHealth;
      entry.lastCheckedAt = now;
      entry.lastError = message;
      entry.lastStatus = status;
    }

    // Reactive catalog-only discovery when a model gets quarantined at runtime (zero paid probe spend)
    if (nextHealth === 'quarantined') {
      const elapsed = Date.now() - this.lastAutoHealTriggeredAt;
      if (!this.isRefreshing && elapsed >= AUTO_HEAL_COOLDOWN_MS) {
        this.lastAutoHealTriggeredAt = Date.now();
        console.warn(`[ModelRegistry] Quarantined ${id} (${status}). Refreshing live model list (zero paid probes)...`);
        this.refresh(`auto-heal:${id}`, { probeText: false, probeTts: false, probeImage: false }).catch((err) => {
          console.warn('[ModelRegistry] Auto-heal refresh error:', err?.message || err);
        });
      }
    }
  }

  public async refresh(reason: string = 'manual', options?: RefreshOptions): Promise<RegistrySnapshot> {
    if (this.activeRefreshPromise) {
      return this.activeRefreshPromise;
    }

    const effectiveOptions: RefreshOptions = {
      probeText: options?.probeText ?? (reason === 'manual'),
      probeTts: options?.probeTts ?? false,
      probeImage: options?.probeImage ?? false,
    };

    this.isRefreshing = true;
    this.activeRefreshPromise = this.runRefreshCycle(reason, effectiveOptions).finally(() => {
      this.isRefreshing = false;
      this.activeRefreshPromise = null;
    });

    return this.activeRefreshPromise;
  }

  private async runRefreshCycle(reason: string, options: RefreshOptions): Promise<RegistrySnapshot> {
    console.log(`[ModelRegistry] Starting refresh cycle (${reason})...`);
    this.seedBaselines();

    const { ai, hasApiKey } = this.createClient();
    const now = new Date().toISOString();

    if (!ai || !hasApiKey) {
      this.catalogDiscoveryOk = false;
      this.catalogDiscoveryError = 'GEMINI_API_KEY is missing in this server environment (Settings > Secrets).';
      this.lastUpdatedAt = now;
      return this.getSnapshot();
    }

    // 1. Free Catalog Discovery via ai.models.list() (zero token spend)
    await this.discoverLiveModels(ai);

    // 2. Lightweight Free-Tier Text Probe only when explicitly requested (never probes paid image/TTS automatically)
    if (options.probeText) {
      await this.probeTier(ai, 'text', true);
    }
    if (options.probeTts) {
      await this.probeTier(ai, 'tts', true);
    }
    if (options.probeImage) {
      await this.probeTier(ai, 'image', false);
    }

    this.lastUpdatedAt = new Date().toISOString();

    const snap = this.getSnapshot();
    console.log(
      `[ModelRegistry] Refresh (${reason}) complete. Active defaults -> text: ${snap.activeDefaults.text}, tts: ${snap.activeDefaults.tts} (AI image opt-in)`
    );
    return snap;
  }

  private async discoverLiveModels(ai: GoogleGenAI): Promise<void> {
    let found = 0;
    try {
      const pager = await ai.models.list({ config: { pageSize: 100 } });
      for await (const model of pager) {
        const rawName = (model as any)?.name;
        if (!rawName || typeof rawName !== 'string') continue;

        const id = normalizeModelId(rawName);
        if (isDeprecatedOrExcluded(id)) continue;

        const actions: string[] = Array.isArray((model as any)?.supportedActions)
          ? (model as any).supportedActions
          : [];
        if (actions.length > 0 && !actions.some((a) => String(a).toLowerCase().includes('generatecontent'))) {
          continue;
        }

        const tier = classifyTier(id);
        if (!tier) continue;

        found++;
        const existing = this.entries.get(id);
        const displayName = formatFriendlyName(id, (model as any)?.displayName);
        const description =
          typeof (model as any)?.description === 'string' && (model as any).description.trim()
            ? (model as any).description.trim().slice(0, 140)
            : existing?.description;

        if (existing) {
          existing.source = existing.source === 'baseline' ? 'both' : existing.source;
          existing.displayName = existing.displayName || displayName;
          if (!existing.description && description) {
            existing.description = description;
          }
        } else {
          this.entries.set(id, {
            id,
            displayName,
            description,
            tier,
            freeTier: inferFreeTier(id, tier),
            status: 'unverified',
            source: 'discovered',
            qualityRank: computeQualityRank(id, tier),
            lastCheckedAt: null,
          });
        }
      }

      this.catalogDiscoveryOk = true;
      this.catalogDiscoveryError = undefined;
      this.discoveredCount = found;
    } catch (err: any) {
      const { status, message } = this.extractError(err);
      this.catalogDiscoveryOk = false;
      this.catalogDiscoveryError = `Catalog listing unavailable (${status}): ${message}`;
      console.warn(`[ModelRegistry] models.list() unavailable (${status}), falling back to curated baselines:`, message);
    }
  }

  private async probeTier(ai: GoogleGenAI, tier: ModelTier, freeTierOnly: boolean): Promise<void> {
    const candidates = Array.from(this.entries.values())
      .filter((e) => e.tier === tier && (!freeTierOnly || e.freeTier))
      .sort((a, b) => b.qualityRank - a.qualityRank)
      .slice(0, MAX_PROBES_PER_TIER[tier]);

    let verifiedCount = 0;

    for (const candidate of candidates) {
      if (verifiedCount >= TARGET_VERIFIED_PER_TIER[tier]) {
        break;
      }

      const checkedAt = new Date().toISOString();
      try {
        if (tier === 'text') {
          const response = await ai.models.generateContent({
            model: candidate.id,
            contents: [{ role: 'user', parts: [{ text: 'OK' }] }],
          });
          const hasText = Boolean(
            response.text ||
              response.candidates?.[0]?.content?.parts?.some((p: any) => typeof p.text === 'string' && p.text.length > 0)
          );
          if (!hasText) {
            throw new Error('Model returned empty text response.');
          }
        } else if (tier === 'tts') {
          const response = await ai.models.generateContent({
            model: candidate.id,
            contents: [{ role: 'user', parts: [{ text: 'Ready.' }] }],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Charon' },
                },
              },
            },
          });
          const hasAudio = Boolean(
            response.candidates?.[0]?.content?.parts?.some((p: any) => p.inlineData?.data)
          );
          if (!hasAudio) {
            throw new Error('Model responded without audio bytes.');
          }
        } else if (tier === 'image') {
          const response = await ai.models.generateContent({
            model: candidate.id,
            contents: {
              parts: [{ text: 'Minimal gold circle on matte obsidian background. No text.' }],
            },
            config: {
              imageConfig: {
                aspectRatio: '1:1',
              },
            },
          });
          const hasImage = Boolean(
            response.candidates?.[0]?.content?.parts?.some((p: any) => p.inlineData?.data)
          );
          if (!hasImage) {
            throw new Error('Model responded without image bytes.');
          }
        }

        candidate.status = 'verified';
        candidate.lastCheckedAt = checkedAt;
        candidate.lastStatus = 200;
        candidate.lastError = undefined;
        this.invalidApiKeyDetected = false;
        verifiedCount++;
      } catch (err: any) {
        const { status, message } = this.extractError(err);
        if (isInvalidApiKeyMessage(message)) {
          this.invalidApiKeyDetected = true;
          this.catalogDiscoveryError = message;
          break;
        }
        candidate.status = classifyErrorStatus(status, message);
        candidate.lastCheckedAt = checkedAt;
        candidate.lastStatus = status;
        candidate.lastError = message;
      }
    }
  }
}
