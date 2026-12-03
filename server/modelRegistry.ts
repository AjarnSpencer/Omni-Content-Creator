/**
 * Self-Healing Gemini Model Registry & 6-Hour Auto-Updater
 *
 * - Runs automatically on server startup and every 6 hours (with overlap guard).
 * - Discovers live models from Google via ai.models.list() and merges with curated active baselines.
 * - Filters out strictly deprecated legacy models and non-applicable modalities.
 * - Ranks candidates quality-first (best flagship writer/image/voice down to fast resilient fallbacks).
 * - Executes lightweight live permission probes so 403/404-blocked models on any deployment key are
 *   quarantined and automatically skipped.
 * - Supports instant runtime quarantine & debounced auto-heal whenever a live request hits 403/404.
 */

import { GoogleGenAI } from '@google/genai';
import type { ModelEntry, ModelHealthStatus, ModelTier, RegistrySnapshot } from '../types';

export const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const AUTO_HEAL_COOLDOWN_MS = 60 * 1000; // 60 seconds between automatic error-triggered sweeps
const MAX_PROBES_PER_TIER = {
  text: 8,
  image: 4,
  tts: 4,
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
  baseRank: number;
}

const CURATED_BASELINES: BaselineSpec[] = [
  // Text & Logic Tier (Quality-first with fast/free fallbacks)
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    description: 'Flagship Pro prose author with sharp editorial style.',
    tier: 'text',
    baseRank: 1000,
  },
  {
    id: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    description: 'High-precision reasoning for intricate scholarly planning.',
    tier: 'text',
    baseRank: 950,
  },
  {
    id: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    description: 'Deep reasoning for philosophical & architectural design.',
    tier: 'text',
    baseRank: 930,
  },
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    description: 'Fast, resilient Gemini 4 Flash for crisp infographics & narratives.',
    tier: 'text',
    baseRank: 890,
  },
  {
    id: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash Lite',
    description: 'High-availability fast fallback for broad API key compatibility.',
    tier: 'text',
    baseRank: 760,
  },

  // Image Generation Tier
  {
    id: 'gemini-3-pro-image',
    displayName: 'Gemini 3 Pro Image',
    description: 'High-detail museum-grade visual art generation.',
    tier: 'image',
    baseRank: 980,
  },
  {
    id: 'gemini-nano-banana-2.1',
    displayName: 'Nano Banana 2.1',
    description: 'High-resolution 1K–4K art & illustration synthesis.',
    tier: 'image',
    baseRank: 950,
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    displayName: 'Gemini 3.1 Flash Lite Image',
    description: 'Fast, reliable visual background generation.',
    tier: 'image',
    baseRank: 860,
  },

  // Speech / TTS Tier
  {
    id: 'gemini-3.8-flash-tts',
    displayName: 'Gemini 3.8 Flash TTS',
    description: 'Flagship expressive voice design & narrative pacing.',
    tier: 'tts',
    baseRank: 960,
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    displayName: 'Gemini 3.8 Flash Lite TTS',
    description: 'Low-latency, high-efficiency cloud speech synthesis.',
    tier: 'tts',
    baseRank: 940,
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
  // General text/multimodal generation models
  return 'text';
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
 * Computes a quality-first priority score so newer generations and higher-capability
 * variants rank ahead of lighter fallbacks within each tier.
 */
function computeQualityRank(modelId: string, tier: ModelTier): number {
  const baseline = CURATED_BASELINES.find((b) => b.id === modelId);
  if (baseline) return baseline.baseRank;

  const lower = modelId.toLowerCase();
  let versionScore = 500;
  const verMatch = lower.match(/gemini-(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = parseInt(verMatch[1], 10);
    const minor = verMatch[2] ? parseInt(verMatch[2], 10) : 0;
    versionScore = major * 200 + minor * 15;
  }

  let familyBonus = 40;
  if (tier === 'text') {
    if (lower.includes('neon')) familyBonus = 180;
    else if (lower.includes('argon')) familyBonus = 150;
    else if (lower.includes('carbon')) familyBonus = 140;
    else if (lower.includes('pro')) familyBonus = 120;
    else if (lower.includes('hydrogen')) familyBonus = 95;
    else if (lower.includes('flash-lite')) familyBonus = 30;
    else if (lower.includes('flash')) familyBonus = 75;
  } else if (tier === 'image') {
    if (lower.includes('pro')) familyBonus = 150;
    else if (lower.includes('nano-banana')) familyBonus = 135;
    else if (lower.includes('flash-lite')) familyBonus = 60;
    else if (lower.includes('flash')) familyBonus = 90;
  } else if (tier === 'tts') {
    if (lower.includes('pro')) familyBonus = 150;
    else if (lower.includes('flash-lite')) familyBonus = 100;
    else if (lower.includes('flash')) familyBonus = 120;
  }

  // Prefer stable aliases over dated/exp snapshots slightly when version & family match
  const previewPenalty = lower.includes('-exp') ? -15 : lower.includes('-preview') ? -5 : 0;
  return versionScore + familyBonus + previewPenalty;
}

function sortEntries(entries: ModelEntry[]): ModelEntry[] {
  return [...entries].sort((a, b) => {
    const statusDiff = STATUS_PRIORITY[b.status] - STATUS_PRIORITY[a.status];
    if (statusDiff !== 0) return statusDiff;
    return b.qualityRank - a.qualityRank;
  });
}

function classifyErrorStatus(status: number, message: string): ModelHealthStatus {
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

export class ModelRegistryService {
  private entries = new Map<string, ModelEntry>();
  private isRefreshing = false;
  private activeRefreshPromise: Promise<RegistrySnapshot> | null = null;
  private lastUpdatedAt: string | null = null;
  private nextScheduledRefreshAt: string | null = null;
  private catalogDiscoveryOk = false;
  private catalogDiscoveryError: string | undefined;
  private discoveredCount = 0;
  private lastAutoHealTriggeredAt = 0;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;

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
          status: 'unverified',
          source: 'baseline',
          qualityRank: spec.baseRank,
          lastCheckedAt: null,
        });
      }
    }
  }

  public startScheduler(): void {
    if (this.schedulerTimer) return;

    this.nextScheduledRefreshAt = new Date(Date.now() + REFRESH_INTERVAL_MS).toISOString();

    // Non-blocking boot discovery + permission probe
    setTimeout(() => {
      this.refresh('boot').catch((err) => {
        console.warn('[ModelRegistry] Boot refresh failed:', err?.message || err);
      });
    }, 300);

    // 6-hour recurring auto-updater
    this.schedulerTimer = setInterval(() => {
      this.nextScheduledRefreshAt = new Date(Date.now() + REFRESH_INTERVAL_MS).toISOString();
      this.refresh('scheduled-6h').catch((err) => {
        console.warn('[ModelRegistry] Scheduled 6h refresh failed:', err?.message || err);
      });
    }, REFRESH_INTERVAL_MS);

    if (typeof this.schedulerTimer.unref === 'function') {
      this.schedulerTimer.unref();
    }
  }

  public getSnapshot(): RegistrySnapshot {
    const { hasApiKey } = this.createClient();
    const allEntries = Array.from(this.entries.values());

    const text = sortEntries(allEntries.filter((e) => e.tier === 'text'));
    const image = sortEntries(allEntries.filter((e) => e.tier === 'image'));
    const tts = sortEntries(allEntries.filter((e) => e.tier === 'tts'));

    const pickActive = (list: ModelEntry[]): string | null => {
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

    // Trigger debounced background auto-heal whenever a model gets quarantined at runtime
    if (nextHealth === 'quarantined') {
      const elapsed = Date.now() - this.lastAutoHealTriggeredAt;
      if (!this.isRefreshing && elapsed >= AUTO_HEAL_COOLDOWN_MS) {
        this.lastAutoHealTriggeredAt = Date.now();
        console.warn(`[ModelRegistry] Quarantined ${id} (${status}). Triggering background auto-heal...`);
        this.refresh(`auto-heal:${id}`).catch((err) => {
          console.warn('[ModelRegistry] Auto-heal refresh error:', err?.message || err);
        });
      }
    }
  }

  public async refresh(reason: string = 'manual'): Promise<RegistrySnapshot> {
    if (this.activeRefreshPromise) {
      return this.activeRefreshPromise;
    }

    this.isRefreshing = true;
    this.activeRefreshPromise = this.runRefreshCycle(reason).finally(() => {
      this.isRefreshing = false;
      this.activeRefreshPromise = null;
    });

    return this.activeRefreshPromise;
  }

  private async runRefreshCycle(reason: string): Promise<RegistrySnapshot> {
    console.log(`[ModelRegistry] Starting refresh cycle (${reason})...`);
    this.seedBaselines();

    const { ai, hasApiKey } = this.createClient();
    const now = new Date().toISOString();

    if (!ai || !hasApiKey) {
      this.catalogDiscoveryOk = false;
      this.catalogDiscoveryError = 'GEMINI_API_KEY is missing in this server environment (Settings > Secrets).';
      this.lastUpdatedAt = now;
      this.nextScheduledRefreshAt = new Date(Date.now() + REFRESH_INTERVAL_MS).toISOString();
      return this.getSnapshot();
    }

    // 1. Live Catalog Discovery via ai.models.list()
    await this.discoverLiveModels(ai);

    // 2. Lightweight Live Permission Probing across Text, TTS, and Image tiers
    await this.probeTier(ai, 'text');
    await this.probeTier(ai, 'tts');
    await this.probeTier(ai, 'image');

    this.lastUpdatedAt = new Date().toISOString();
    this.nextScheduledRefreshAt = new Date(Date.now() + REFRESH_INTERVAL_MS).toISOString();

    const snap = this.getSnapshot();
    console.log(
      `[ModelRegistry] Refresh (${reason}) complete. Active defaults -> text: ${snap.activeDefaults.text}, image: ${snap.activeDefaults.image}, tts: ${snap.activeDefaults.tts}`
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

  private async probeTier(ai: GoogleGenAI, tier: ModelTier): Promise<void> {
    // Always re-evaluate top quality-ranked candidates fresh on each refresh cycle
    const candidates = Array.from(this.entries.values())
      .filter((e) => e.tier === tier)
      .sort((a, b) => b.qualityRank - a.qualityRank)
      .slice(0, MAX_PROBES_PER_TIER[tier]);

    let verifiedCount = 0;

    for (const candidate of candidates) {
      // Stop probing once we have confirmed enough top-ranked working models for this tier
      if (verifiedCount >= TARGET_VERIFIED_PER_TIER[tier]) {
        break;
      }

      const checkedAt = new Date().toISOString();
      try {
        if (tier === 'text') {
          const response = await ai.models.generateContent({
            model: candidate.id,
            contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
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
              parts: [{ text: 'Single minimal gold circle on dark matte obsidian background. No text.' }],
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
        verifiedCount++;
      } catch (err: any) {
        const { status, message } = this.extractError(err);
        candidate.status = classifyErrorStatus(status, message);
        candidate.lastCheckedAt = checkedAt;
        candidate.lastStatus = status;
        candidate.lastError = message;
      }
    }
  }
}
