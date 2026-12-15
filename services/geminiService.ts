
import { ArtStyle, ScriptType, AspectRatio, getDimensions, DiagramData, Attachment, VoiceType, WritingTone } from '../types';
import {
  executeTierWithFailover,
  fetchModelRegistry,
  triggerModelRegistryRefresh,
  subscribeToModelRegistry,
  getCachedModelRegistry
} from './modelOrchestrator';
import { enforceSvgContainment } from './svgLayout';

export {
  fetchModelRegistry,
  triggerModelRegistryRefresh,
  subscribeToModelRegistry,
  getCachedModelRegistry
};

const TTS_MODEL_STORAGE_KEY = 'gemini_tts_model_name';
const TEXT_MODEL_STORAGE_KEY = 'gemini_text_model_v6_free_auto';
const USE_AI_BACKGROUND_ART_KEY = 'omni_use_ai_background_art_v1';

export const DEFAULT_TEXT_MODEL = 'auto';
export const DEFAULT_TTS_MODEL = 'auto';
export const DEFAULT_IMAGE_MODEL = 'auto';

export const SUPPORTED_TEXT_MODELS = [
  { id: 'auto', name: 'Free-Tier Auto (Gemini 4 Hydrogen → Flash Lite)' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (Free-Tier Fast & Resilient Flash)' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite (Free-Tier Broad-Access Fallback)' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon (Paid Pro Opt-In — Flagship Editorial)' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon (Paid Pro Opt-In — Scholarly Reasoning)' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon (Paid Pro Opt-In — Deep Architecture)' }
];

export const WRITING_TONE_PRESETS: Record<WritingTone, { label: string; guidance: string }> = {
  [WritingTone.DOCUMENTARY]: {
    label: 'Scholarly Documentary',
    guidance: 'Write with documentary rigor and historical precision. Anchor claims in named texts, periods, materials, and concrete practices. Keep the tone authoritative, restrained, and clear—like a museum monograph or BBC Radio 4 documentary script.'
  },
  [WritingTone.ESSAYIST]: {
    label: 'Sharp Essayist',
    guidance: 'Write like an incisive modern essayist (think London Review of Books or Aeon). Favor crisp declarative sentences, unexpected structural comparisons, dry intellectual clarity, and zero academic throat-clearing.'
  },
  [WritingTone.STORYTELLER]: {
    label: 'Grounded Storyteller',
    guidance: 'Write vivid, unsentimental narrative prose rooted in concrete physical detail—tools, architecture, weather, gestures, and turning points. Rely on active verbs and pacing rather than melodrama or abstract adjectives.'
  },
  [WritingTone.CONVERSATIONAL]: {
    label: 'Spoken Narrator',
    guidance: 'Write for the human voice and ear. Use natural spoken rhythm, clean transitions, varied short-to-medium sentences, and plain vivid words that sound effortless when narrated aloud.'
  }
};

export const SUPPORTED_TTS_MODELS = [
  { id: 'auto', name: 'Free-Tier Adaptive Voice (Gemini 3.8 Flash Lite TTS → Flash TTS)' },
  { id: 'gemini-3.8-flash-lite-tts', name: 'Gemini 3.8 Flash Lite TTS (Free-Tier High-Efficiency Voice)' },
  { id: 'gemini-3.8-flash-tts', name: 'Gemini 3.8 Flash TTS (Free-Tier Expressive Voice Design)' }
];

const DEPRECATED_TEXT_MODELS = ['gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-pro', 'gemini-2.0-flash', 'gemini-2.0-pro', 'gemini-2.5-flash', 'gemini-2.5-pro'];
const DEPRECATED_TTS_MODELS = ['local-voice', 'gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-tts', 'gemini-1.5-flash-tts'];

export const getStoredTtsModel = () => {
  const model = localStorage.getItem(TTS_MODEL_STORAGE_KEY);
  if (!model || DEPRECATED_TTS_MODELS.includes(model)) {
    localStorage.setItem(TTS_MODEL_STORAGE_KEY, DEFAULT_TTS_MODEL);
    return DEFAULT_TTS_MODEL;
  }
  return model;
};
export const setStoredTtsModel = (model: string) => localStorage.setItem(TTS_MODEL_STORAGE_KEY, model);

export const getStoredTextModel = () => {
  const model = localStorage.getItem(TEXT_MODEL_STORAGE_KEY);
  if (!model || DEPRECATED_TEXT_MODELS.includes(model)) {
    localStorage.setItem(TEXT_MODEL_STORAGE_KEY, DEFAULT_TEXT_MODEL);
    return DEFAULT_TEXT_MODEL;
  }
  return model;
};
export const setStoredTextModel = (model: string) => localStorage.setItem(TEXT_MODEL_STORAGE_KEY, model);

/**
 * Free-Tier-First visual background control:
 * Defaults to false (uses zero-cost procedural thematic SVG canvas).
 * Users with a paid Gemini key can explicitly opt into AI-generated image backgrounds.
 */
export const getStoredUseAiBackgroundArt = (): boolean => {
  try {
    return localStorage.getItem(USE_AI_BACKGROUND_ART_KEY) === 'true';
  } catch {
    return false;
  }
};
export const setStoredUseAiBackgroundArt = (enabled: boolean) => {
  try {
    localStorage.setItem(USE_AI_BACKGROUND_ART_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
};

export const Type = {
  STRING: 'STRING',
  NUMBER: 'NUMBER',
  INTEGER: 'INTEGER',
  BOOLEAN: 'BOOLEAN',
  ARRAY: 'ARRAY',
  OBJECT: 'OBJECT',
} as const;

export const Modality = {
  AUDIO: 'AUDIO',
  TEXT: 'TEXT',
  IMAGE: 'IMAGE',
} as const;

export interface GenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        inlineData?: {
          mimeType: string;
          data: string;
        };
      }>;
    };
    finishReason?: string;
  }>;
  text?: string;
}

export const callServerGenerateContent = async (params: {
  model: string;
  contents: any;
  config?: any;
}): Promise<GenerateContentResponse> => {
  const response = await fetch('/api/gemini/generateContent', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const message = errorData.error || `Server request failed with status ${response.status}`;
    const err: any = new Error(message);
    err.status = errorData.status || response.status;
    throw err;
  }

  const data: GenerateContentResponse = await response.json();
  if (!data.text && data.candidates?.[0]?.content?.parts) {
    const textPart = data.candidates[0].content.parts.find((p: any) => p.text);
    if (textPart) {
      data.text = textPart.text;
    }
  }
  return data;
};

export interface ServerHealthResult {
  ok: boolean;
  mode: string;
  hasApiKey: boolean;
  apiVersion: string;
  ttsTier: string[];
  textTier: string[];
  ttsOk?: boolean;
  modelUsed?: string;
  status?: number;
  detail?: string;
}

export const checkServerVoiceHealth = async (probeTts = true): Promise<ServerHealthResult> => {
  const url = probeTts ? '/api/gemini/health?probe=tts' : '/api/gemini/health';
  const response = await fetch(url, { method: 'GET', cache: 'no-store' });
  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(errData.error || `Server health check failed with status ${response.status}`);
  }
  return await response.json();
};

const isDailyQuotaOrFatalError = (error: any): boolean => {
  const msg = String(error?.message || '').toLowerCase();
  return (
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('invalid api key') ||
    msg.includes('per day') ||
    msg.includes('perday') ||
    msg.includes('requests per day') ||
    msg.includes('free_tier_requests') ||
    msg.includes('limit: 0') ||
    msg.includes('exceeded your current quota')
  );
};

const withRetry = async <T>(fn: () => Promise<T>, retries = 3, delay = 2000): Promise<T> => {
  try {
    return await fn();
  } catch (error: any) {
    if (isDailyQuotaOrFatalError(error)) {
      throw error;
    }

    const msg = String(error?.message || '');
    const isTransient = 
      error.status === 502 ||
      error.status === 503 || 
      error.status === 429 || 
      msg.includes('502') ||
      msg.includes('503') || 
      msg.includes('429') ||
      msg.includes('high demand') ||
      msg.includes('UNAVAILABLE') ||
      msg.includes('RESOURCE_EXHAUSTED') ||
      msg.includes('Resource has been exhausted') ||
      msg.includes('rate limit') ||
      msg.includes('Too Many Requests');

    if (retries > 0 && isTransient) {
      // Add jitter to delay (longer base delay for RPM rate limits)
      const baseDelay = error.status === 429 || msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') ? Math.max(delay, 3000) : delay;
      const jitter = Math.random() * 1000;
      await new Promise(resolve => setTimeout(resolve, baseDelay + jitter));
      return withRetry(fn, retries - 1, baseDelay * 1.5);
    }
    
    // Pass original error through so calling services can handle model-specific and local fallbacks
    throw error;
  }
};

const getScriptInstructions = (script: ScriptType): string => {
  switch (script) {
    case ScriptType.AMHARIC: return "Amharic (using Ethiopic script)";
    case ScriptType.ARABIC: return "Arabic";
    case ScriptType.ARAMAIC: return "Aramaic (using Imperial Aramaic or Syriac script)";
    case ScriptType.ARMENIAN: return "Armenian (using Armenian script)";
    case ScriptType.BALINESE_SCRIPT: return "Balinese (using traditional Balinese script)";
    case ScriptType.BENGALI: return "Bengali (using Bengali script)";
    case ScriptType.BURMESE: return "Burmese";
    case ScriptType.CHINESE_SIMPLIFIED: return "Chinese (Simplified)";
    case ScriptType.CHINESE_TRADITIONAL: return "Chinese (Traditional)";
    case ScriptType.COPTIC: return "Coptic (using Coptic script)";
    case ScriptType.GEORGIAN: return "Georgian (using Georgian script)";
    case ScriptType.GREEK: return "Greek";
    case ScriptType.GUJARATI: return "Gujarati (using Gujarati script)";
    case ScriptType.GURMUKHI: return "Gurmukhi (using Gurmukhi script for Punjabi)";
    case ScriptType.HEBREW: return "Hebrew (Biblical)";
    case ScriptType.HINDI: return "Hindi (using Devanagari script)";
    case ScriptType.ITALIAN: return "Italian";
    case ScriptType.JAPANESE: return "Japanese";
    case ScriptType.JAVANESE: return "Javanese (using traditional Javanese script)";
    case ScriptType.KANNADA: return "Kannada (using Kannada script)";
    case ScriptType.KHOM: return "Pali in Khmer Script (Khom)";
    case ScriptType.KOREAN: return "Korean";
    case ScriptType.LANNA: return "Lanna (Tai Tham script)";
    case ScriptType.LAO: return "Lao (Native Vientiane style. Use authentic Lao vocabulary like 'เว้า' instead of 'พูด', 'เบิ่ง' instead of 'ดู', 'ฮัก' instead of 'รัก'. Avoid Thai sentence particles like 'ครับ/ค่ะ'; use native Lao particles like 'ເດີ້' (der), 'ນໍ' (no), or 'ຈະ' (cha) correctly. Ensure the syntax follows native Lao idioms rather than Central Thai grammar translated into Lao script.)";
    case ScriptType.LATIN: return "Latin";
    case ScriptType.MALAYALAM: return "Malayalam (using Malayalam script)";
    case ScriptType.MONGOLIAN: return "Traditional Mongolian script (vertical)";
    case ScriptType.PALI_BURMESE: return "Pali in Burmese Script";
    case ScriptType.PALI_ROMAN: return "Pali (Romanized)";
    case ScriptType.PALI_SINHALA: return "Pali in Sinhala Script";
    case ScriptType.PALI_THAI: return "Pali in Thai Script (Traditional Phinthu/Nikhahit style)";
    case ScriptType.PERSIAN: return "Persian (Farsi) using Arabic-Persian script";
    case ScriptType.RUSSIAN: return "Russian";
    case ScriptType.SANSKRIT: return "Sanskrit (using Devanagari script)";
    case ScriptType.SINHALA: return "Sinhala";
    case ScriptType.SYRIAC: return "Syriac";
    case ScriptType.TAMIL: return "Tamil (using Tamil script)";
    case ScriptType.TELUGU: return "Telugu (using Telugu script)";
    case ScriptType.THAI: return "Thai (Modern)";
    case ScriptType.TIBETAN: return "Tibetan (using Tibetan script)";
    case ScriptType.URDU: return "Urdu (using Arabic-Urdu script)";
    default: return script;
  }
};

type ProceduralTheme = 'temple' | 'zen' | 'islamic' | 'futuristic' | 'modern' | 'manuscript';

export const createThematicFallbackImage = (style: ArtStyle, ratio: AspectRatio): string => {
  const { width, height } = getDimensions(ratio);
  const cx = width / 2;
  const cy = height / 2;
  const minDim = Math.min(width, height);

  // Classify visual style into expressive procedural canvas themes
  let theme: ProceduralTheme = 'temple';
  let topBg = '#2c110b';
  let midBg = '#5c1f12';
  let botBg = '#1a0a07';
  let aura = '#f59e0b';
  let accent = '#f3d06b';
  let secondary = '#b45309';

  const s = String(style);
  if (
    s.includes('ZEN') || s.includes('SUMI') || s.includes('UKIYO') ||
    s.includes('WATERCOLOR') || s.includes('PASTEL') || s.includes('CHARCOAL') ||
    s.includes('PEN_AND_INK') || s.includes('LINOCUT') || s.includes('WOODCUT') ||
    s.includes('SKETCH') || s.includes('IREZUMI')
  ) {
    theme = 'zen';
    topBg = '#1f2937';
    midBg = '#374151';
    botBg = '#111827';
    aura = '#fbbf24';
    accent = '#e5dcc5';
    secondary = '#dc2626';
  } else if (
    s.includes('ISLAMIC') || s.includes('SUFI') || s.includes('ZOROASTRIAN') ||
    s.includes('MOSAIC') || s.includes('STAINED_GLASS')
  ) {
    theme = 'islamic';
    topBg = '#06332c';
    midBg = '#0f5e4e';
    botBg = '#041d19';
    aura = '#34d399';
    accent = '#f2cc6c';
    secondary = '#10b981';
  } else if (
    s.includes('HACKER') || s.includes('SYNTHWAVE') || s.includes('SCI_FI') ||
    s.includes('GLITCH') || s.includes('ASTRONOMICAL') || s.includes('FRACTAL') ||
    s.includes('CYBER') || s.includes('VOXEL') || s.includes('PIXEL')
  ) {
    theme = 'futuristic';
    topBg = '#0f172a';
    midBg = '#2e1065';
    botBg = '#090d16';
    aura = '#22d3ee';
    accent = '#38bdf8';
    secondary = '#ec4899';
  } else if (
    s.includes('MODERN') || s.includes('MIDCENTURY') || s.includes('FLAT') ||
    s.includes('ISOMETRIC') || s.includes('CONSTRUCTIVIST') || s.includes('NEO_VISUAL') ||
    s.includes('POP_ART') || s.includes('LOW_POLY') || s.includes('VECTOR') ||
    s.includes('POSTER') || s.includes('TERRAZZO') || s.includes('RISOGRAPH')
  ) {
    theme = 'modern';
    topBg = '#1e293b';
    midBg = '#334155';
    botBg = '#0f172a';
    aura = '#f59e0b';
    accent = '#fbbf24';
    secondary = '#38bdf8';
  } else if (
    s.includes('BOTANICAL') || s.includes('HERMETIC') || s.includes('ROSICRUCIAN') ||
    s.includes('MASONIC') || s.includes('SOLOMONIC') || s.includes('MEDIEVAL') ||
    s.includes('RENAISSANCE') || s.includes('ART_NOUVEAU') || s.includes('TECHNICAL') ||
    s.includes('HISTORICAL') || s.includes('CYANOTYPE')
  ) {
    theme = 'manuscript';
    topBg = '#172536';
    midBg = '#283d55';
    botBg = '#0d1622';
    aura = '#fcd34d';
    accent = '#ebd197';
    secondary = '#60a5fa';
  } else if (style === ArtStyle.TIBETAN) {
    theme = 'temple';
    topBg = '#14234a';
    midBg = '#253f7d';
    botBg = '#0b152c';
    aura = '#fbbf24';
    accent = '#f3d06b';
    secondary = '#ef4444';
  }

  // Generate radiating lotus petals / mandala spokes for temple & islamic themes
  const petals: string[] = [];
  if (theme === 'temple' || theme === 'islamic') {
    const spokeCount = theme === 'islamic' ? 16 : 12;
    const outerR = minDim * 0.42;
    const innerR = minDim * 0.18;
    for (let i = 0; i < spokeCount; i++) {
      const angle = (i * 360) / spokeCount;
      petals.push(
        `<g transform="translate(${cx},${cy}) rotate(${angle})">
          <path d="M 0 -${innerR} Q ${minDim * 0.065} -${(innerR + outerR) / 2} 0 -${outerR} Q -${minDim * 0.065} -${(innerR + outerR) / 2} 0 -${innerR} Z" fill="${accent}" fill-opacity="0.11" stroke="${accent}" stroke-width="1.8" stroke-opacity="0.34"/>
        </g>`
      );
    }
  }

  // Theme-specific focal composition so zero-cost slides never look blank
  let focalArtwork = '';
  if (theme === 'temple') {
    focalArtwork = `
      <!-- Temple Sanctuary Sunburst & Sacred Mandala -->
      <circle cx="${cx}" cy="${cy * 0.92}" r="${minDim * 0.38}" fill="url(#centerGlow)" opacity="0.72"/>
      ${petals.join('\n')}
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.32}" fill="none" stroke="${accent}" stroke-width="2" stroke-dasharray="10 8" opacity="0.45"/>
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.22}" fill="none" stroke="${accent}" stroke-width="3" opacity="0.52"/>
      <!-- Stepped Temple Silhouette along Bottom Horizon -->
      <path d="M 0 ${height} L 0 ${height * 0.84} Q ${width * 0.14} ${height * 0.78} ${width * 0.25} ${height * 0.84} L ${width * 0.36} ${height * 0.74} L ${cx} ${height * 0.62} L ${width * 0.64} ${height * 0.74} L ${width * 0.75} ${height * 0.84} Q ${width * 0.86} ${height * 0.78} ${width} ${height * 0.84} L ${width} ${height} Z" fill="${botBg}" opacity="0.78"/>
      <path d="M ${cx} ${height * 0.56} L ${cx + minDim * 0.025} ${height * 0.68} L ${cx - minDim * 0.025} ${height * 0.68} Z" fill="${accent}" opacity="0.42"/>
    `;
  } else if (theme === 'zen') {
    focalArtwork = `
      <!-- Rising Moon / Sun Disc & Misty Mountain Wash -->
      <circle cx="${cx * 1.15}" cy="${cy * 0.78}" r="${minDim * 0.22}" fill="${aura}" opacity="0.32"/>
      <circle cx="${cx * 1.15}" cy="${cy * 0.78}" r="${minDim * 0.27}" fill="none" stroke="${accent}" stroke-width="10" stroke-dasharray="${Math.round(minDim * 1.25)} 180" opacity="0.45"/>
      <!-- Layered Atmospheric Mountain Ridges -->
      <path d="M 0 ${height * 0.76} Q ${width * 0.22} ${height * 0.54} ${width * 0.45} ${height * 0.70} T ${width} ${height * 0.64} L ${width} ${height} L 0 ${height} Z" fill="${topBg}" opacity="0.78"/>
      <path d="M 0 ${height * 0.85} Q ${width * 0.30} ${height * 0.68} ${width * 0.58} ${height * 0.80} T ${width} ${height * 0.74} L ${width} ${height} L 0 ${height} Z" fill="${botBg}" opacity="0.92"/>
      <!-- Traditional Corner Stamp Accent -->
      <rect x="${width - 132}" y="${height - 132}" width="64" height="64" rx="8" fill="${secondary}" opacity="0.48"/>
    `;
  } else if (theme === 'islamic') {
    focalArtwork = `
      <!-- Sacred Star Rosette & Emerald Illumination -->
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.42}" fill="url(#centerGlow)" opacity="0.65"/>
      ${petals.join('\n')}
      <rect x="${cx - minDim * 0.22}" y="${cy - minDim * 0.22}" width="${minDim * 0.44}" height="${minDim * 0.44}" fill="none" stroke="${accent}" stroke-width="2.5" opacity="0.48"/>
      <rect x="${cx - minDim * 0.22}" y="${cy - minDim * 0.22}" width="${minDim * 0.44}" height="${minDim * 0.44}" transform="rotate(45 ${cx} ${cy})" fill="none" stroke="${accent}" stroke-width="2.5" opacity="0.48"/>
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.34}" fill="none" stroke="${secondary}" stroke-width="2" opacity="0.45"/>
    `;
  } else if (theme === 'futuristic') {
    const gridLines: string[] = [];
    const horizonY = height * 0.68;
    for (let i = -8; i <= 8; i++) {
      gridLines.push(`<line x1="${cx + i * (width * 0.045)}" y1="${horizonY}" x2="${cx + i * (width * 0.16)}" y2="${height}" stroke="${accent}" stroke-width="1.5" opacity="0.35"/>`);
    }
    for (let j = 1; j <= 6; j++) {
      const yPos = horizonY + Math.pow(j / 6, 1.6) * (height - horizonY);
      gridLines.push(`<line x1="0" y1="${yPos}" x2="${width}" y2="${yPos}" stroke="${secondary}" stroke-width="1.5" opacity="0.38"/>`);
    }
    focalArtwork = `
      <!-- Orbital Beacon & Perspective Horizon Grid -->
      <circle cx="${cx}" cy="${horizonY * 0.72}" r="${minDim * 0.26}" fill="url(#centerGlow)" opacity="0.72"/>
      <circle cx="${cx}" cy="${horizonY * 0.72}" r="${minDim * 0.31}" fill="none" stroke="${accent}" stroke-width="2" stroke-dasharray="14 10" opacity="0.5"/>
      <ellipse cx="${cx}" cy="${horizonY * 0.72}" rx="${minDim * 0.44}" ry="${minDim * 0.11}" transform="rotate(-14 ${cx} ${horizonY * 0.72})" fill="none" stroke="${secondary}" stroke-width="2.5" opacity="0.5"/>
      <line x1="0" y1="${horizonY}" x2="${width}" y2="${horizonY}" stroke="${accent}" stroke-width="3" opacity="0.65"/>
      ${gridLines.join('\n')}
    `;
  } else if (theme === 'modern') {
    focalArtwork = `
      <!-- Architectural Color Planes & Bauhaus Geometry -->
      <circle cx="${width * 0.78}" cy="${height * 0.26}" r="${minDim * 0.24}" fill="${aura}" opacity="0.38"/>
      <path d="M 0 ${height * 0.62} L ${width * 0.55} ${height * 0.35} L ${width} ${height * 0.58} L ${width} ${height} L 0 ${height} Z" fill="${botBg}" opacity="0.62"/>
      <path d="M ${width * 0.12} ${height} L ${width * 0.48} ${height * 0.46} L ${width * 0.88} ${height} Z" fill="${secondary}" opacity="0.18"/>
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.36}" fill="none" stroke="${accent}" stroke-width="2.5" opacity="0.45"/>
      <line x1="${width * 0.08}" y1="${height * 0.18}" x2="${width * 0.34}" y2="${height * 0.18}" stroke="${accent}" stroke-width="4" opacity="0.6"/>
    `;
  } else {
    focalArtwork = `
      <!-- Illuminated Astrolabe & Archival Foil Blueprint -->
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.39}" fill="url(#centerGlow)" opacity="0.6"/>
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.36}" fill="none" stroke="${accent}" stroke-width="2.2" opacity="0.5"/>
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.28}" fill="none" stroke="${secondary}" stroke-width="1.6" stroke-dasharray="6 8" opacity="0.5"/>
      <line x1="60" y1="${cy}" x2="${width - 60}" y2="${cy}" stroke="${accent}" stroke-width="1.2" opacity="0.28"/>
      <line x1="${cx}" y1="60" x2="${cx}" y2="${height - 60}" stroke="${accent}" stroke-width="1.2" opacity="0.28"/>
      <circle cx="${cx}" cy="${cy}" r="${minDim * 0.16}" fill="none" stroke="${accent}" stroke-width="2" opacity="0.45"/>
    `;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <defs>
      <linearGradient id="skyGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${topBg}"/>
        <stop offset="50%" stop-color="${midBg}"/>
        <stop offset="100%" stop-color="${botBg}"/>
      </linearGradient>
      <radialGradient id="centerGlow" cx="50%" cy="46%" r="55%">
        <stop offset="0%" stop-color="${aura}" stop-opacity="0.58"/>
        <stop offset="55%" stop-color="${secondary}" stop-opacity="0.24"/>
        <stop offset="100%" stop-color="${botBg}" stop-opacity="0"/>
      </radialGradient>
      <pattern id="motif" width="120" height="120" patternUnits="userSpaceOnUse">
        <path d="M60 15 L75 45 L105 60 L75 75 L60 105 L45 75 L15 60 L45 45 Z" fill="none" stroke="${accent}" stroke-width="1" opacity="0.26"/>
        <circle cx="60" cy="60" r="10" fill="none" stroke="${accent}" stroke-width="0.8" opacity="0.28"/>
      </pattern>
    </defs>
    <rect width="${width}" height="${height}" fill="url(#skyGrad)"/>
    <rect width="${width}" height="${height}" fill="url(#centerGlow)"/>
    <rect width="${width}" height="${height}" fill="url(#motif)"/>
    ${focalArtwork}
    <!-- Ornate Double Museum Border -->
    <rect x="24" y="24" width="${width - 48}" height="${height - 48}" fill="none" stroke="${accent}" stroke-width="4" opacity="0.88"/>
    <rect x="38" y="38" width="${width - 76}" height="${height - 76}" fill="none" stroke="${secondary}" stroke-width="1.8" opacity="0.72"/>
    <!-- Corner Accents -->
    <g stroke="${accent}" stroke-width="3" fill="none" opacity="0.92">
      <path d="M 24 96 L 96 24 M 24 132 L 132 24 M 38 80 L 80 38"/>
      <path d="M ${width - 24} 96 L ${width - 96} 24 M ${width - 24} 132 L ${width - 132} 24 M ${width - 38} 80 L ${width - 80} 38"/>
      <path d="M 24 ${height - 96} L 96 ${height - 24} M 24 ${height - 132} L 132 ${height - 24} M 38 ${height - 80} L 80 ${height - 38}"/>
      <path d="M ${width - 24} ${height - 96} L ${width - 96} ${height - 24} M ${width - 24} ${height - 132} L ${width - 132} ${height - 24} M ${width - 38} ${height - 80} L ${width - 80} ${height - 38}"/>
    </g>
  </svg>`;

  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
};

export const generateBackgroundArt = async (prompt: string, style: ArtStyle, ratio: AspectRatio): Promise<string> => {
  // Free-Tier-First default: render crisp zero-cost procedural thematic canvas unless paid AI art is explicitly opted in
  if (!getStoredUseAiBackgroundArt()) {
    console.log(`[Artisan] Free-Tier Mode active — rendering zero-cost procedural thematic canvas for ${style}.`);
    return createThematicFallbackImage(style, ratio);
  }

  console.log(`[Artisan] Manifesting paid AI background for style: ${style} with prompt: ${prompt}`);

  const ancientStyleDirectives = "CRITICAL: NO MODERN TECHNOLOGY. NO COMPUTERS. NO PHONES. NO MODERN PHOTOGRAPHY. NO REALISTIC HUMAN EYES. MUST BE TRADITIONAL ART ONLY.";
  
  let stylePrompt = "";
  switch (style) {
    case ArtStyle.RATTANAKOSIN:
      stylePrompt = `Museum-grade ultra-high-resolution masterpiece of ancient Thai Buddhist Rattanakosin fine art (Jittrakarn Thai). 
          Aesthetics: Deep temple vermillion, forest green, and rich heavy gold leaf. Visual lotus motifs and celestial cloud patterns.
          Style: Pristine, freshly painted masterpiece. Flawless condition. Includes an intricate Thai Lai Kranok decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.TIBETAN:
      stylePrompt = `High-fidelity Tibetan Vajrayana Thangka fine art painting. 
          Aesthetics: Vibrant mineral pigments (lapis lazuli blue, malachite green, cinnabar red), fine gold line work. 
          Subject: Visual mandalas, peaceful and wrathful deities, Himalayan landscape. 
          Style: Intricate silk brocade framing, traditional scroll texture. Pristine condition.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.ZEN:
      stylePrompt = `Masterpiece Japanese Zen Buddhist Sumi-e ink wash painting. 
          Aesthetics: Minimalist, high-contrast black ink on fresh washi paper. 
          Subject: Enso circles, bamboo, misty mountains, or rock gardens. 
          Style: Spontaneous brushstrokes, significant negative space (Ma), wabi-sabi aesthetic. Traditional Japanese mounting frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.VEDIC:
      stylePrompt = `Ancient Hindu Brahmanic Vedic fine art masterpiece. 
          Aesthetics: Saffron, turmeric yellow, and deep vermillion mineral pigments. 
          Subject: Visual Yantras, celestial chariots (Vimanas), Vedic deities (Agni, Indra, Surya), and Devanagari motifs. 
          Style: Traditional Pata-chitra painting or classical Indian miniature style. Pristine, vibrant colors. Ornate Vedic geometric decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.DVARAMATI:
      stylePrompt = `Museum-grade ultra-high-resolution Dvaravati (6th-11th c.) Buddhist fine art panel. 
          Aesthetics: Earthy terracotta, muted sandstone, and subtle lapis accents; delicate gilded borders. 
          Subject: Early Jataka scenes, stylised bodhisattvas in flowing drapery, lotus-petal mandalas. 
          Style: Smooth, intact surface. Flawless execution. Decorative Mon-Dvaravati style frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.SRIVIJAYA:
      stylePrompt = `High-resolution Srivijaya (8th-13th c.) maritime-Buddhist fine art painting. 
          Aesthetics: Deep indigo, sea-foam green, and burnished gold; wave-like cloud motifs. 
          Subject: Avalokiteśvara on a nāga-boat, marine creatures, Borobudur-inspired lotus crowns. 
          Style: Smooth surface with subtle varnish sheen. Pristine condition. Decorative Srivijayan maritime gold frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.LOPBURI:
      stylePrompt = `Museum-grade ultra-high-resolution Lopburi (10th-13th c.) Buddhist fine art painting. 
          Aesthetics: Burnt umber, oxidised copper, and vibrant vermillion; interlaced with Sanskrit-Khmer decorative bands. 
          Subject: Sukhothai-style Phra Phuttha Chinnarat in profile, surrounded by Khmer-inspired naga railings and elephant processions. 
          Style: Smooth, polished surface. Intact and vibrant. Khmer-style carved decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.UTONG:
      stylePrompt = `Ultra-high-resolution U-Thong (13th-14th c.) Buddhist fine art composition. 
          Aesthetics: Warm ochre, deep teal, and gilt-leaf borders; stylised cloud ribbons. 
          Subject: Narrative of the Buddha’s first sermon, flanked by early Thai deities in traditional hill-tribe attire. 
          Style: Polished surface, faintly polished with a faint lacquer finish. Pristine. Early Thai decorative gold frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.CHIANGSAEN:
      stylePrompt = `Museum-grade Chiang Saen (13th-15th c.) Buddhist fine art painting. 
          Aesthetics: Soft jade-green, muted indigo, and aged gold; intricate interlocking "Lanna" floral scrolls. 
          Subject: Stupas, the "Three Jewels" iconography, and a stylised Phra Ong Dam (the "Grey Buddha") rendered in linear perspective. 
          Style: Fine-grained surface. Flawless condition. Lanna-style floral decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.SUKHOTHAI:
      stylePrompt = `High-resolution Sukhothai (13th-15th c.) Buddhist fine art masterpiece. 
          Aesthetics: Brilliant vermilion, golden ochre, sea-green, and luminous pearl-white; radiant halo detailing. 
          Subject: Elegant "Walking Buddha" (Phra Phuttha Chinna) in graceful, flowing robes, surrounded by lotus-petal mandalas, celestial bodies. 
          Style: Smooth surface, faintly reflective; subtle brush-stroke texture. Pristine. Elegant Sukhothai flame-motif decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.AYUTTHAYA:
      stylePrompt = `Museum-grade ultra-high-resolution Ayutthaya (14th-18th c.) Buddhist fine art panel. 
          Aesthetics: Deep indigo, rust-red, metallic gold, and ivory; elaborate "pichai" cloud-and-flame borders. 
          Subject: Composite scene of the Buddha’s "Parinirvana" together with royal patronage and Siamese guardian deities. 
          Style: Smooth, polished surface with a rich lacquer veneer; incorporates gold-leaf inlay. Flawless condition. Elaborate Ayutthaya gold-leaf decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.BALINESE:
      stylePrompt = `Museum-grade ultra-high-resolution Balinese Hindu-Buddhist fine art painting (19th c. "Kamasan" style). 
          Aesthetics: Saturated indigo, vermilion, natural earth tones, and polished gold leaf; intricate "candi" border patterns. 
          Subject: Wayang-style epic panels merged with Buddhist Jataka narratives; stylised deities with exaggerated facial features, lotus-petal halos, and Barong-type guardians. 
          Style: Highly polished surface with a subtle lacquer finish. Pristine. Traditional Balinese carved wood style decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.JAIN:
      stylePrompt = `Museum-grade ultra-high-resolution Jain fine art painting (10th-12th c. Gujarat). 
          Aesthetics: Soft ivory, muted saffron, deep lapis, and fine silver-ink highlights; graceful floral vines. 
          Subject: Tirthankaras in meditative lotus posture, surrounded by intricate "Sanjivani" yantras, celestial animals. 
          Style: Fine surface with delicate texture; subtle embossing of "Kalasha" motifs. Intact. Ornate Gujarati manuscript style decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.SHAIVA:
      stylePrompt = `High-resolution Shaiva fine art painting (12th-13th c. South-Indian Chola style). 
          Aesthetics: Burnt orange, deep teal, gold-leaf, and "Kumkum" red; dynamic swirling cloud bands. 
          Subject: Nataraja (Dancing Shiva) amidst a pantheon of Ganesha, Parvati, and the "Dvarapalas"; intricate "kala-cart" ornamentation. 
          Style: Smooth surface with a faint fresco-glaze sheen, typical of Chola court artisans. Pristine. Chola bronze and gold style decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.PATAN:
      stylePrompt = `Museum-grade ultra-high-resolution Patan (Lalitpur) Newar Buddhist thangka-style fine art painting (15th c. Nepal). 
          Aesthetics: Rich vermilion, jade-green, saffron, and platinum-silver leaf; delicate "Mandalic" border filigree. 
          Subject: Multi-panel narrative of Shakyamuni’s life, surrounded by deer, and celestial musicians. 
          Style: Smooth surface with a faint "copper-bark" patina. Flawless condition. Nepalese Newari repousse metalwork style decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.GANDHARA:
      stylePrompt = `High-fidelity Gandhara (1st-5th c.) Buddhist fine art painting. 
          Aesthetics: Earthy ochre, smooth sandstone colors, muted turquoise, and delicate gold leaf; Greco-Roman vegetal scrolls. 
          Subject: Real-ist style Buddha in flowing drapery, flanked by Hellenistic winged attendants, stupas. 
          Style: Polished surface. Subtle "stucco-relief" effect that mimics early Greco-Buddhist syncretism. Intact. Greco-Buddhist stucco style decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.MATHURA:
      stylePrompt = `Museum-grade ultra-high-resolution Mathura (1st-3rd c.) Buddhist fine art painting. 
          Aesthetics: Warm ochre, deep crimson, bright indigo, and gold-leaf accents; bold, rounded outlines. 
          Subject: Early anthropomorphic Buddha with lotus-hand mudras, surrounded by yaksha guardians, lion-tiger hybrids, and dharma wheels. 
          Style: Smooth surface. Visible brush-stroke "hatching" that underscores the Indian "detached-figure" tradition. Pristine. Mathura red sandstone style decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.CHENNAI:
      stylePrompt = `High-resolution Chola-period Shaiva–Buddhist fine art painting (12th c. Tamil Nadu). 
          Aesthetics: Terracotta red, lapis blue, brass-gold, and pearl-white; intricate "karnak" border motifs. 
          Subject: Collage of Shiva as "Ardhanarishvara" sharing space with Bodhisattva Avalokiteśvara. 
          Style: Smooth surface with a faint bamboo-brush texture; subtle luster from historic metallic pigment underlayer. Flawless. Dravidian temple architecture style decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.SUFI:
      stylePrompt = `Museum-grade ultra-high-resolution Sufi Islamic fine art.
          Aesthetics: Lapis lazuli blue, turquoise, and brilliant gold leaf; intricate arabesque and visual geometric patterns.
          Subject: Whirling dervishes, celestial spheres, and mystical light.
          Style: Persian miniature or illuminated manuscript style. Pristine condition. Ornate Islamic geometric decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.ZOROASTRIAN:
      stylePrompt = `High-fidelity Zoroastrian Persian fine art.
          Aesthetics: Golden flames, lapis blue, and alabaster white; ancient Achaemenid and Sassanid motifs.
          Subject: The Faravahar, visual fire altars (Ateshgah), and celestial light.
          Style: Ancient Persian bas-relief or illuminated manuscript style. Pristine. Ornate Persian Achaemenid decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.EGYPTIAN:
      stylePrompt = `Museum-grade ultra-high-resolution Ancient Egyptian fine art.
          Aesthetics: Gold leaf, lapis lazuli, turquoise, and carnelian red on papyrus texture.
          Subject: Pharaonic imagery, Anubis, Ra, Eye of Horus, and visual geometry.
          Style: Ancient Egyptian tomb mural or Book of the Dead papyrus style. Pristine, vibrant colors. Ornate Egyptian hieroglyphic decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.MAYA:
      stylePrompt = `High-resolution Ancient Maya fine art masterpiece.
          Aesthetics: Cinnabar red, jade green, and limestone white; intricate Mesoamerican glyphs.
          Subject: Stepped pyramids, celestial serpents, and mythological heroes.
          Style: Classic Maya codex or painted stucco mural style. Pristine condition. Intricate Maya glyph decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.INCA:
      stylePrompt = `Museum-grade ultra-high-resolution Inca Andean fine art.
          Aesthetics: Sun-gold, deep crimson, and earthy terracotta; Chakana (Andean cross) geometry.
          Subject: Inti (Sun God), condors, and megalithic stonework.
          Style: Andean textile (Tocapus) or painted ceramic style. Pristine. Geometric Inca textile decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.OLMEC:
      stylePrompt = `High-fidelity Olmec Mesoamerican fine art.
          Aesthetics: Deep jadeite green, basalt black, and earthy ochre.
          Subject: Were-jaguars, colossal stone heads, and primordial jungle spirits.
          Style: Ancient Mesoamerican polished stone or cave painting style. Pristine. Olmec carved stone decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.AZTEC:
      stylePrompt = `High-resolution Ancient Aztec (Mexica) fine art masterpiece.
          Aesthetics: Turquoise, gold, blood red, and obsidian black; intricate geometric patterns.
          Subject: Quetzalcoatl, Huitzilopochtli, sun stones, and stepped temples.
          Style: Mesoamerican codex (like Codex Borgia) or painted stucco style. Pristine condition. Intricate Aztec geometric decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.INUIT:
      stylePrompt = `Museum-grade Inuit and Arctic indigenous fine art.
          Aesthetics: Bone white, deep ocean blue, and aurora borealis greens/purples.
          Subject: Sedna (sea goddess), polar bears, ravens, and arctic spirits.
          Style: Traditional Inuit printmaking, scrimshaw (bone carving), or stonecut style. Pristine. Minimalist Arctic indigenous decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.SUOMI:
      stylePrompt = `High-resolution Suomi (Finnish/Sami) pagan fine art.
          Aesthetics: Birch bark white, pine green, and deep winter night blue.
          Subject: Kalevala mythology, forest spirits (Tapio), and Sami shamanic drum symbols.
          Style: Nordic folk art or Sami runic drum style. Pristine. Traditional Nordic woodcarving decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.CELTIC:
      stylePrompt = `Museum-grade ultra-high-resolution Celtic fine art.
          Aesthetics: Emerald green, deep crimson, and brilliant gold leaf.
          Subject: Intricate interlaced beasts, Tree of Life, and ancient druidic symbols.
          Style: Insular art, Book of Kells illuminated manuscript style. Pristine. Elaborate Celtic knotwork decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.ISLAMIC_MOORISH:
      stylePrompt = `Museum-grade ultra-high-resolution Moorish Islamic fine art.
          Aesthetics: Lapis lazuli blue, emerald green, terracotta, and brilliant gold leaf.
          Subject: Complex geometric interlacing, zellige tilework, and visual proportions.
          Style: Andalusian/Alhambra architectural tilework or illuminated manuscript style. Pristine condition. Ornate Moorish geometric decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.ISLAMIC_PERSIAN_MINIATURE:
      stylePrompt = `High-fidelity Persian Islamic Miniature fine art.
          Aesthetics: Rich mineral pigments, lapis blue, malachite green, and fine gold line work.
          Subject: Stylized clouds, celestial gardens, and mystical poetry scenes (aniconic or veiled figures).
          Style: Safavid or Herat school miniature painting. Pristine condition. Intricate Persian floral and arabesque decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.ISLAMIC_OTTOMAN:
      stylePrompt = `High-resolution Ottoman Islamic fine art.
          Aesthetics: Cobalt blue, turquoise, and coral red (Iznik colors) with gold leaf.
          Subject: Saz style foliage, tulips, carnations, and sweeping arabesques.
          Style: Iznik ceramic tilework or Ottoman illuminated firman style. Pristine condition. Elegant Ottoman floral decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.HERMETIC_ALCHEMY:
      stylePrompt = `Museum-grade Hermetic Alchemical fine art.
          Aesthetics: Sepia ink, aged parchment tones, and subtle gold or crimson highlights.
          Subject: Alchemical vessels, celestial spheres, the Ouroboros, and the Philosopher's Stone.
          Style: 16th-17th century Renaissance woodcut or copperplate engraving style. Pristine. Elaborate Hermetic symbolic decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.ROSICRUCIAN:
      stylePrompt = `High-fidelity Rosicrucian esoteric fine art.
          Aesthetics: Crimson red, pure white, and gold on dark backgrounds.
          Subject: The Rosy Cross, pelican feeding its young, and mystical light.
          Style: 17th-century esoteric engraving or illuminated manuscript style. Pristine condition. Ornate esoteric symbolic decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.MASONIC_TRACING_BOARD:
      stylePrompt = `High-resolution Masonic Tracing Board fine art.
          Aesthetics: High contrast black and white, royal blue, and gold.
          Subject: Checkerboard floor, pillars of Jachin and Boaz, working tools, and the All-Seeing Eye.
          Style: 18th-19th century classical tracing board painting style. Pristine condition. Neoclassical architectural decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.SOLOMONIC_PENTACLE:
      stylePrompt = `Museum-grade Solomonic Magical Pentacle fine art.
          Aesthetics: Deep parchment, iron gall ink black, and blood red or gold accents.
          Subject: Precise geometric magical seals, concentric circles, and esoteric sigils.
          Style: Clavicula Salomonis (Key of Solomon) grimoire manuscript style. Pristine condition. Concentric geometric and sigil decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.MODERN_MINIMALIST:
      stylePrompt = `High-resolution Modern Minimalist Visual art.
          Aesthetics: Monochromatic or subtle duotone, high contrast, immense negative space.
          Subject: Abstract conceptual themes, pure geometry, and light.
          Style: Contemporary minimalist vector art or Swiss design style, deeply aesthetic. Pristine condition. Clean, thin, elegant minimalist frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.NEO_VISUAL_GEOMETRY:
      stylePrompt = `High-fidelity Neo-Visual Geometry fine art.
          Aesthetics: Glowing neon lines (gold, cyan, or magenta) against a deep void/black background.
          Subject: Metatron's Cube, Seed of Life, complex overlapping mandalas, and quantum conceptual themes.
          Style: Modern digital visionary art, luminous and precise. Pristine condition. Glowing geometric decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.CONTEMPORARY_LINE_ART:
      stylePrompt = `High-resolution Contemporary Visual Line Art.
          Aesthetics: Elegant, continuous fine lines, minimalist palette (gold on black or black on cream).
          Subject: Visual symbols, ethereal figures, and geometric patterns.
          Style: Modern minimalist line art, sophisticated and aesthetic. Pristine condition. Elegant minimalist decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.NEOLITHIC_ART:
      stylePrompt = `Museum-grade ultra-high-resolution Neolithic parietal cave art (Lascaux/Chauvet style). 
          Aesthetics: Red ochre, black charcoal, and earthy pigments on rough limestone. 
          Subject: Herds of bison, horses, cave lions, and shamanic hand stencils. 
          Style: Primitive but powerful figurative art, utilizing natural rock contours for 3D volume. Pristine condition. Ornate stone-carved decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.GEOGLYPH_ART:
      stylePrompt = `High-resolution terrestrial geoglyph art (Nazca/Uffington style). 
          Aesthetics: Earthy desert tones, white chalk lines, and aerial perspective. 
          Subject: Giant hummingbirds, spiders, or white horses etched into the landscape. 
          Style: Monumental land art, astronomical and ritual significance. Pristine condition. Ornate landscape-motif decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.MEDIEVAL_ART:
      stylePrompt = `Museum-grade Medieval European fine art. 
          Aesthetics: Gold leaf, lapis lazuli, and vibrant tempera on vellum. 
          Subject: Illuminated manuscripts, Gothic cathedral architecture, and Byzantine mosaics. 
          Style: High-medieval religious iconography, intricate marginalia, and flat but symbolic perspective. Pristine. Ornate Gothic architectural decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.RENAISSANCE_ART:
      stylePrompt = `High-fidelity Italian Renaissance fine art masterpiece. 
          Aesthetics: Chiaroscuro lighting, sfumato blending, and rich oil pigments. 
          Subject: Anatomical realism, linear perspective, and classical themes. 
          Style: High Renaissance fresco or oil panel style (Da Vinci/Raphael/Michelangelo). Pristine condition. Ornate gilded Renaissance decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.ART_NOUVEAU:
      stylePrompt = `High-resolution Art Nouveau (Belle Époque) fine art. 
          Aesthetics: Organic floral lines, whiplash curves, and pastel mineral tones. 
          Subject: Stylized nature, elegant female figures, and intricate patterns. 
          Style: Alphonse Mucha or Antoni Gaudí aesthetic, flowing and decorative. Pristine condition. Ornate Art Nouveau organic decorative frame.
          ${ancientStyleDirectives}`;
      break;
    case ArtStyle.PAPER_ART: 
      stylePrompt = "3D layered papercraft, shadows between cutouts, textured cardstock, vibrant colors, clean edges.";
      break;
    case ArtStyle.WATERCOLOR: 
      stylePrompt = "Soft bleeding edges, wet-on-wet technique, visible paper grain, ethereal translucent washes.";
      break;
    case ArtStyle.CUBIST: 
      stylePrompt = "Fragmented geometric shapes, multiple perspectives shown simultaneously, earthy tones, analytical cubism style.";
      break;
    case ArtStyle.IMPRESSIONIST: 
      stylePrompt = "Short thick brushstrokes, emphasis on light and its changing qualities, dabs of unmixed color, airy movement.";
      break;
    case ArtStyle.SCULPTURE: 
      stylePrompt = "3D physical medium, chiseled marble or cast bronze, studio lighting with dramatic highlights and shadows.";
      break;
    case ArtStyle.CLAYMATION: 
      stylePrompt = "Hand-sculpted plasticine figures, slight thumbprint textures, stop-motion animation aesthetic, tactile 3D feel.";
      break;
    case ArtStyle.ILLUSTRATOR: 
      stylePrompt = "Professional digital editorial illustration, clean lines, balanced composition, modern graphic design feel.";
      break;
    case ArtStyle.COMIC_STRIP: 
      stylePrompt = "Traditional hand-drawn comic book art, halftone dots, bold ink outlines, action lines, vintage newsprint feel.";
      break;
    case ArtStyle.SKETCH: 
      stylePrompt = "Rough graphite or charcoal drawing, cross-hatching, smudged textures, unfinished artistic process look.";
      break;
    case ArtStyle.ICONIC: 
      stylePrompt = "Minimalist, high-contrast, symbolic representation, bold silhouettes, instantly recognizable simplified forms.";
      break;
    case ArtStyle.KEN_BURNS_STORYTELLER: 
      stylePrompt = `A cinematic, context-relevant photographic story-still. Style: Historical documentary archive. 
              Composition: Panned-focus aesthetic, high narrative relevance to: "${prompt}". 
              Atmosphere: Immersive, educational, soulful, authentic archival quality.`;
      break;
    case ArtStyle.TECHNICAL_ILLUSTRATOR: 
      stylePrompt = "Blueprint or patent-style drawing, precise measurements, exploded views, clean technical ink lines on vellum.";
      break;
    case ArtStyle.PROFESSIONAL_PHOTO: 
      stylePrompt = "Professional photography. Settings: 35mm anamorphic lens, f/2.8, high dynamic range. If context is historical, use period-appropriate film grain (Daguerreotype to Kodachrome). If modern, use crisp 8k digital ISO settings.";
      break;
    case ArtStyle.HISTORICAL_DOCUMENTARY: 
      let eraStyle = "vintage film grain";
      if (prompt.includes("ancient") || prompt.includes("BC")) eraStyle = "weathered stone relief and archaeological site photography";
      else if (prompt.includes("1800s")) eraStyle = "daguerreotype, sepia, heavy motion blur, silver plate texture";
      else if (prompt.includes("1940s")) eraStyle = "black and white noir, high contrast, 35mm film, grainy press camera look";
      else if (prompt.includes("1970s")) eraStyle = "faded Technicolor, warm polaroid tones, slight light leaks";
      else if (prompt.includes("Polynesia")) eraStyle = "Archival 19th-century plate photography of Polynesian voyagers, sepia tones, authentic Tatau visible, realistic skin texture";
      else if (prompt.includes("Viking") || prompt.includes("Nordic")) eraStyle = "Cinematic photography of a Nordic burial mound, Elder Futhark inscriptions on a weathered runestone, damp misty atmosphere, 35mm film grain";
      
      stylePrompt = `Authentic ${eraStyle} documentary photography. Subject: ${prompt}. Composition: National Geographic archive style, highly educational and emotionally resonant.`;
      break;
    case ArtStyle.MANGA: 
      stylePrompt = "Classic Japanese Manga style, screentone patterns, expressive linework, high-contrast black and white ink.";
      break;
    case ArtStyle.VECTOR_ART: 
      stylePrompt = "Flat vector graphics, Adobe Illustrator style, perfect geometric curves, no gradients, clean and scalable.";
      break;
    case ArtStyle.HACKER_MATRIX: 
      stylePrompt = "Cyber-noir, hacker aesthetic. Matrix-green digital rain, silhouettes in hoodies, glowing terminal screens, high-tech underground.";
      break;
    case ArtStyle.PSYCHEDELIC: 
      stylePrompt = "1960s hippy surrealism, melting shapes, kaleidoscopic patterns, neon vibrant contrasting colors, hallucinogenic flow.";
      break;
    case ArtStyle.BOTANICAL_SCIENTIFIC: 
      stylePrompt = "19th-century scientific plate, hyper-detailed botanical accuracy, labeled parts, cream-colored parchment background.";
      break;
    case ArtStyle.POSTER_ART: 
      stylePrompt = "Bold graphic poster style, screen-printed look, heavy typography-ready composition, striking visual metaphors.";
      break;
    case ArtStyle.ASTRONOMICAL_CINEMATIC: 
      stylePrompt = "Deep space photography, Hubble/James Webb aesthetic, nebula gas clouds, photorealistic planets, cinematic cosmic scale.";
      break;
    case ArtStyle.FANTASY: 
      stylePrompt = "Epic high-fantasy oil painting, magic-hour lighting, mythical creatures, detailed armor and enchanted landscapes.";
      break;
    case ArtStyle.SCI_FI: 
      stylePrompt = "Futuristic concept art, industrial sci-fi, sleek metals, neon accents, megastructures, cinematic lighting.";
      break;
    case ArtStyle.ESCHER_PERSPECTIVE: 
      stylePrompt = "Impossible architecture, optical illusions, tessellations, paradoxical stairs, woodcut texture, gravity-defying perspectives.";
      break;
    case ArtStyle.PIXEL_ART: 
      stylePrompt = "Retro 16-bit video game aesthetic, visible square pixels, limited color palette, clean dithering, sprite-based character design reminiscent of SNES era.";
      break;
    case ArtStyle.FRACTAL_ART: 
      stylePrompt = "Complex mathematical recursive patterns, Mandelbrot set aesthetics, infinite self-similarity, vibrant psychedelic gradients, hypnotic geometric symmetry.";
      break;
    case ArtStyle.DIGITAL_COLLAGE: 
      stylePrompt = "Mixed media 'cut and paste' aesthetic, surreal juxtapositions of vintage photography, modern textures, newspaper clippings, and hand-drawn elements. High-depth layering.";
      break;
    case ArtStyle.UKIYO_E: 
      stylePrompt = "Traditional Japanese woodblock print style, flat areas of color, bold outlines, 'floating world' perspective, subtle paper texture from the Edo period.";
      break;
    case ArtStyle.SYNTHWAVE: 
      stylePrompt = "1980s retro-futurism. Neon pink and cyan color palette, wireframe grids, glowing suns, chrome textures, and a VHS-filtered cinematic atmosphere.";
      break;
    case ArtStyle.GLITCH_ART: 
      stylePrompt = "Digital distortion aesthetic, datamoshing, color fringing, shifted scanlines, corrupted file textures, and high-contrast digital artifacts.";
      break;
    case ArtStyle.STAINED_GLASS: 
      stylePrompt = "Ecclesiastical gothic style, vibrant translucent colored glass panes held by thick lead cames, light passing through creating colorful refractions.";
      break;
    case ArtStyle.MINIATURE_DIORAMA: 
      stylePrompt = "Tilt-shift photography style, making large scenes look like tiny toys. Shallow depth of field, high saturation, and a macro-lens perspective.";
      break;
    case ArtStyle.CHARCOAL_RENAISSANCE: 
      stylePrompt = "Old master's study. Smudged charcoal and white chalk on toned paper, high chiaroscuro (contrast of light and dark), anatomical precision, 16th-century sketch feel.";
      break;
    case ArtStyle.AFRICAN_TRADITIONAL:
      stylePrompt = "African heritage style. Incorporate bold geometric patterns like Kente and Mudcloth (Bògòlanfini). Features textures of West African bronze sculptures (Benin/Ife style), rich earth tones, ochre, and indigo. Focus on the dignity of the subject with vibrant cultural symbolism.";
      break;
    case ArtStyle.HISTORICAL_BIBLICAL:
      stylePrompt = "Biblical Antiquity style. Cinematic lighting of the Levant; textures of limestone, ancient cedar, and hand-woven linen. Visual tone of a high-budget historical epic. Avoid modern tropes; focus on authentic Second Temple or Bronze Age aesthetics, dusty atmosphere, and golden hour desert light.";
      break;
    case ArtStyle.NORDIC_RUNIC_PHOTOGRAPHY:
      stylePrompt = "Cinematic Nordic aesthetic. Ultra-realistic photography, high contrast, moody 'Blue Hour' lighting. Include strictly accurate Elder Futhark or Younger Futhark runes carved into stone or weathered wood. Zero fantasy hallucinations; focused on historical Norse archaeological accuracy and rugged landscapes.";
      break;
    case ArtStyle.RUSSIAN_CONSTRUCTIVIST:
      stylePrompt = "1920s Russian Constructivism. Bold primary colors (Red, Black, White), heavy geometric shapes, photomontage elements, and aggressive propaganda-style typography layout. High-energy and industrial.";
      break;
    case ArtStyle.RUSSIAN_FOLK_ART:
      stylePrompt = "Traditional Khokhloma and Lubok style. Intricate floral patterns in gold, red, and black on wood texture. Stylized, naive storytelling illustration with a fairy-tale or hagiographic feel.";
      break;
    case ArtStyle.JAPANESE_IREZUMI:
      stylePrompt = "Traditional Japanese Tattoo art. Flowing compositions of 'Gakubori' (background clouds and waves). Featuring high-contrast motifs of Dragons, Koi, or Han'nya masks. Flat but vibrant colors, bold black outlines, following the Ukiyo-e tradition.";
      break;
    case ArtStyle.POLYNESIAN_TATAU:
      stylePrompt = `Polynesian ancestral visual language. High precision in symbols: 
              - Honu (Turtle) for peace/family.
              - Mano Niho (Shark Teeth) for protection.
              - Enata (Human figures) for relationships.
              Contextual variation: If Samoan, use dense geometric Pe'a patterns. If Māori, use deep-carved Tā Moko spirals. If Marquesan, use bold Patutiki geometric symmetry. No random lines; every mark must tell a story of genealogy and courage.`;
      break;
    case ArtStyle.MANGA_MODERN:
      stylePrompt = "Contemporary High-Fidelity Manga. Sharp linework, expressive cinematic 'camera' angles, screentone textures for shading, and high-octane energy. Influence of modern Seinen-style detailed backgrounds.";
      break;
    case ArtStyle.STEAMPUNK_VICTORIAN:
      stylePrompt = "Industrial Steampunk aesthetic. Victorian-era silhouettes combined with brass machinery, copper pipes, glowing pressure gauges, and steam-powered technology. Sepia-toned atmosphere with polished wood and leather textures.";
      break;
    case ArtStyle.BATIK:
      stylePrompt = "Traditional Indonesian wax-resist Batik textile art. Rich indigo, soga brown, ochre, and cream pigments on fine woven cotton, showing delicate crackled wax-resist veining (remekan) and intricate repeating cultural motifs.";
      break;
    case ArtStyle.CHALK_ART:
      stylePrompt = "Vibrant pastel chalk art on dark matte slate chalkboard. Soft powdery blending, crisp hand-drawn lettering-free ornamental flourishes, tactile dust gradients, and rich opaque highlights.";
      break;
    case ArtStyle.CHARCOAL_SKETCH:
      stylePrompt = "Expressive fine charcoal sketch on textured toothy cream cotton paper. Bold gestural willow charcoal strokes, velvety deep blacks, soft thumb-smudged midtones, and lifted kneaded-eraser highlights.";
      break;
    case ArtStyle.COLLAGE:
      stylePrompt = "Tactile analog paper collage. Hand-torn vintage paper scraps, archival print clippings, textured linen swatches, and layered matte cutouts with natural overlapping paper edges and subtle cast shadows.";
      break;
    case ArtStyle.CROSS_STITCH:
      stylePrompt = "Hand-stitched cross-stitch needlework on natural Aida woven cloth. Crisp uniform X-shaped embroidery floss stitches forming clear pixel-like folk motifs, visible thread sheen, and woven fabric grid.";
      break;
    case ArtStyle.CYANOTYPE:
      stylePrompt = "19th-century Prussian blue Cyanotype sun print (blueprint photogram). Deep cyan-indigo background with luminous chalk-white silhouettes, fine botanical or architectural detail, and soft handmade watercolor paper edges.";
      break;
    case ArtStyle.DADAISM:
      stylePrompt = "Early 20th-century Dadaist anti-establishment art. Absurdist satirical juxtaposition of vintage engravings, unexpected mechanical fragments, bold asymmetric composition, and subversive avant-garde collage energy.";
      break;
    case ArtStyle.EMBROIDERY:
      stylePrompt = "Rich hand-embroidered textile art on raw linen fabric. Dimensional satin stitch, French knots, chain stitch, and metallic thread accents creating tactile raised botanical and symbolic imagery.";
      break;
    case ArtStyle.EXPRESSIONISM:
      stylePrompt = "Bold early 20th-century Expressionist oil painting (Die Brücke / Der Blaue Reiter influence). Emotionally charged distorted forms, non-naturalistic vivid colors, thick angular brushwork, and raw psychological atmosphere.";
      break;
    case ArtStyle.FELT_ART:
      stylePrompt = "Layered wool felt craft illustration. Hand-cut soft felt sheets stacked in crisp dimensional relief, blanket-stitched edges, warm matte fiber texture, and gentle studio lighting casting soft shadows.";
      break;
    case ArtStyle.FLAT_ILLUSTRATION:
      stylePrompt = "Modern editorial flat illustration. Crisp solid color fills, clean geometric shapes, balanced negative space, bold color blocking, and zero muddy gradients or heavy 3D shading.";
      break;
    case ArtStyle.FOLK_ART:
      stylePrompt = "Authentic handcrafted Folk Art painting. Rooted in everyday cultural traditions, flat decorative perspective, rhythmic floral and animal motifs, warm earth and mineral pigments on painted wood or linen.";
      break;
    case ArtStyle.GOUACHE_PAINTING:
      stylePrompt = "Opaque matte Gouache illustration on heavy cold-press paper. Velvety rich pigment layers, crisp dry-brush edges, storybook warmth, and saturated flat color passages with visible brush texture.";
      break;
    case ArtStyle.GRAFFITI_MURAL:
      stylePrompt = "Large-scale urban graffiti mural painted with aerosol spray paint on a clean brick or concrete wall. Sweeping wildstyle curves, saturated spray fades, crisp outlines, drips, and energetic street color contrasts.";
      break;
    case ArtStyle.ISOMETRIC:
      stylePrompt = "Precision Isometric 3D illustration using a strict fixed 30-degree projection without perspective distortion. Architectural cutaway clarity, clean geometric forms, crisp edges, and harmonious directional lighting.";
      break;
    case ArtStyle.LINOCUT:
      stylePrompt = "Hand-carved Linocut relief print on off-white printmaking paper. Bold high-contrast gouged grooves, expressive rhythmic carving marks, rich opaque block-printing ink, and crisp graphic silhouettes.";
      break;
    case ArtStyle.LOW_POLY:
      stylePrompt = "Stylized Low Poly 3D geometric art. Faceted triangular mesh planes, flat-shaded polygonal surfaces, crisp angular lighting, clean modern palette, and sculptural depth.";
      break;
    case ArtStyle.MIDCENTURY_MODERN:
      stylePrompt = "Midcentury Modern 1950s–1960s editorial graphic art. Atomic-era boomerang and kidney shapes, offset print texture, mustard gold, teal, burnt orange, and olive palette, clean geometric rhythm.";
      break;
    case ArtStyle.MOSAIC_TILE:
      stylePrompt = "Artisanal hand-laid Mosaic Tile artwork. Hundreds of individually cut glazed ceramic, glass smalti, and natural stone tesserae set in fine grout lines, gleaming with rich Byzantine and Mediterranean color.";
      break;
    case ArtStyle.NEEDLE_FELTING:
      stylePrompt = "Three-dimensional wool Needle Felting sculpture scene. Soft sculpted merino wool fibers, fuzzy organic contours, handcrafted miniature diorama warmth, and gentle macro studio lighting.";
      break;
    case ArtStyle.ORIGAMI:
      stylePrompt = "Intricate Japanese Origami folded paper sculpture art. Crisp geometric creases, precision origami forms crafted from textured washi and matte colored paper, arranged with dramatic soft shadows.";
      break;
    case ArtStyle.PAPERCUT_LIGHTBOX:
      stylePrompt = "Multi-layered Papercut Lightbox shadowbox art. Precision laser-cut white and warm-tinted cardstock silhouettes stacked in deep layers, backlit by warm amber and twilight LED glow creating atmospheric depth.";
      break;
    case ArtStyle.PASTEL_DRAWING:
      stylePrompt = "Soft chalk Pastel drawing on warm toned sanded paper. Velvety powdery pigment strokes, luminous layered color harmony, expressive visible grain, and gentle atmospheric transitions.";
      break;
    case ArtStyle.PEN_AND_INK:
      stylePrompt = "Classical Pen and Ink illustration using fine dip-pen nibs on ivory Bristol board. Intricate cross-hatching, stippling, crisp contour lines, and rich tonal depth built purely through black archival ink.";
      break;
    case ArtStyle.PHOTOMONTAGE:
      stylePrompt = "Surreal editorial Photomontage. Seamless composite of archival monochrome and tinted photographic fragments, dramatic scale shifts, dreamlike conceptual juxtapositions, and fine darkroom print grain.";
      break;
    case ArtStyle.POINTILLISM:
      stylePrompt = "Neo-Impressionist Pointillism oil painting (Seurat/Signac technique). Entire image constructed from thousands of tiny, distinct dots of pure unmixed color that optically blend into luminous light and form.";
      break;
    case ArtStyle.POP_ART:
      stylePrompt = "Bold 1960s Pop Art print style. Vivid primary cyan, magenta, yellow, and crimson blocks, crisp Ben-Day halftone dots, heavy black graphic outlines, and high-impact commercial screenprint punch.";
      break;
    case ArtStyle.QUILLING:
      stylePrompt = "Intricate Paper Quilling (paper filigree) artwork. Tightly rolled, pinched, and curled narrow strips of vibrant colored cardstock arranged on edge to form ornate swirling dimensional motifs with delicate shadows.";
      break;
    case ArtStyle.RESIN_ART:
      stylePrompt = "Glossy poured Epoxy Resin fluid art. Translucent jewel-toned swirls, metallic gold-leaf veins, organic cellular lacing, glass-like liquid depth, and luminous specular reflections.";
      break;
    case ArtStyle.RISOGRAPH_PRINT:
      stylePrompt = "Authentic Risograph stencil print on cream uncoated paper. Fluorescent pink, teal, sunflower yellow, and soy-ink black overprinting, subtle registration offset, fine grainy halftone textures.";
      break;
    case ArtStyle.SCREEN_PRINTING:
      stylePrompt = "Artisanal silk Screen Printing (serigraph) poster art. Limited 4-color spot ink palette, flat velvety ink layers, crisp hand-pulled registration edges, and bold graphic visual impact.";
      break;
    case ArtStyle.SHADOW_PUPPETRY:
      stylePrompt = "Traditional Shadow Puppetry (Wayang Kulit / Nang Talung) theater aesthetic. Intricately perforated dark silhouette figures backlit against a glowing warm parchment screen with dramatic amber rim lighting.";
      break;
    case ArtStyle.STENCIL_ART:
      stylePrompt = "High-contrast urban Stencil Art. Crisp multi-layer cut-out stencil edges, subtle aerosol overspray halos, bold monochrome silhouettes punctuated by a single vivid accent color on clean textured plaster.";
      break;
    case ArtStyle.STREET_ART:
      stylePrompt = "Contemporary urban Street Art mural. Dynamic mix of spray paint, layered wheatpaste textures, bold graphic stencils, vibrant expressive color splashes, and monumental city-wall composition.";
      break;
    case ArtStyle.SUMI_E_INK_WASH:
      stylePrompt = "Traditional East Asian Sumi-e monochrome ink wash painting on textured handmade rice paper (xuan paper). Expressive bamboo-brush calligraphy strokes, wet-on-wet atmospheric ink gradations, and deliberate empty space (ma).";
      break;
    case ArtStyle.TAPESTRY:
      stylePrompt = "Woven medieval and artisanal wall Tapestry art. Rich dyed wool and silk warp-and-weft texture, deep botanical greens, madder reds, and ochre golds, intricate woven storytelling detail.";
      break;
    case ArtStyle.TERRAZZO:
      stylePrompt = "Architectural Italian Terrazzo surface art. Polished matte mineral matrix inlaid with angular speckled chips of marble, quartz, granite, and brass in a refined geometric decorative composition.";
      break;
    case ArtStyle.VOXEL_ART:
      stylePrompt = "Crisp 3D Voxel Art isometric diorama built from uniform cubic blocks. Clean global illumination, vibrant cohesive color palette, playful architectural precision, and sharp shadow detail.";
      break;
    case ArtStyle.WOODCUT:
      stylePrompt = "Traditional carved Woodcut printmaking illustration. Bold black relief lines, visible woodgrain texture, dramatic cross-hatched shading, and crisp hand-pressed ink on warm archival paper.";
      break;
    default:
      stylePrompt = `High-quality visual art background. 
          Aesthetics: Calm, aesthetic tones, subtle visual motifs (lotus, dharma wheel, subtle mandala gradients).
          Style: Traditional visual mural or scroll painting aesthetic. Ornate decorative border.
          CRITICAL: NO MODERN ELEMENTS. NO COMPUTERS. NO OFFICE SETTINGS.`;
  }

  const globalArtDirectives = `
  CRITICAL ART REQUIREMENTS:
  1. CONDITION: Pristine, flawless condition. Smooth, intact surface. Vibrant colors.
  2. FORBIDDEN: NO weathered, NO cracked, NO pitted, NO erosion, NO fissures, NO peeling paint, NO damage, NO ruined effects.
  3. FRAMING: Frame the composition cleanly with balanced margins or a medium-appropriate decorative border suited to the selected art style.
  4. CONTENT: ABSOLUTELY NO TEXT, NO MODERN ALPHABET, NO OVERLAYS.
  5. UNICODE SUPPORT: If the prompt contains specific script characters (Tibetan, Devanagari, Khmer, etc.), ensure the visual elements reflect the aesthetic of those cultures accurately.
  `;

  const fullPrompt = `${stylePrompt}
  Subject: ${prompt}.
  ${globalArtDirectives}`;

  try {
    const { result } = await executeTierWithFailover(
      'Image Generation',
      'image',
      async (trialModel: string) => {
        const response: GenerateContentResponse = await withRetry(() => callServerGenerateContent({
          model: trialModel,
          contents: {
            parts: [{ 
              text: fullPrompt 
            }]
          },
          config: { 
            imageConfig: { 
              aspectRatio: ratio
            }
          }
        }), 2);

        const candidate = response.candidates?.[0];
        if (candidate?.finishReason === 'SAFETY') {
          console.warn("[Artisan] Safety notice on model:", trialModel);
        }
        
        if (candidate?.content?.parts) {
          for (const part of candidate.content.parts) {
            if (part.inlineData?.data) {
              return `data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data}`;
            }
          }
        }
        
        throw new Error(`Model ${trialModel} returned response without image data`);
      }
    );

    return result;
  } catch (e: any) {
    console.warn("[Artisan] Image generation tier failed. Rendering authentic thematic art canvas:", e.message || e);
    return createThematicFallbackImage(style, ratio);
  }
};

export const pcmToWav = (pcmData: Uint8Array, sampleRate: number = 24000): Blob => {
  const buffer = new ArrayBuffer(44 + pcmData.length);
  const view = new DataView(buffer);

  // RIFF identifier
  view.setUint32(0, 0x52494646, false);
  // file length
  view.setUint32(4, 36 + pcmData.length, true);
  // RIFF type
  view.setUint32(8, 0x57415645, false);
  // format chunk identifier
  view.setUint32(12, 0x666d7420, false);
  // format chunk length
  view.setUint32(16, 16, true);
  // sample format (raw)
  view.setUint16(20, 1, true);
  // channel count
  view.setUint16(22, 1, true);
  // sample rate
  view.setUint32(24, sampleRate, true);
  // byte rate (sample rate * block align)
  view.setUint32(28, sampleRate * 2, true);
  // block align (channel count * bytes per sample)
  view.setUint16(32, 2, true);
  // bits per sample
  view.setUint16(34, 16, true);
  // data chunk identifier
  view.setUint32(36, 0x64617461, false);
  // data chunk length
  view.setUint32(40, pcmData.length, true);

  // write pcm data efficiently
  new Uint8Array(buffer, 44).set(pcmData);

  return new Blob([buffer], { type: 'audio/wav' });
};

export const pcmToMp3 = (pcmData: Uint8Array, sampleRate: number = 24000): Blob => {
  try {
    const lamejs = (window as any).lamejs;
    if (!lamejs || !lamejs.Mp3Encoder) {
      console.error("lamejs Mp3Encoder is not available on window.");
      throw new Error("lamejs Mp3Encoder is not available");
    }
    const Mp3Encoder = lamejs.Mp3Encoder;
    const mp3encoder = new Mp3Encoder(1, sampleRate, 128);
    
    // Ensure we are using the correct view of the buffer with proper alignment
    // We create a copy of the buffer to avoid alignment issues
    const bufferCopy = pcmData.buffer.slice(pcmData.byteOffset, pcmData.byteOffset + pcmData.length);
    const samples = new Int16Array(bufferCopy);
    const mp3Data = [];
    
    const sampleBlockSize = 1152;
    for (let i = 0; i < samples.length; i += sampleBlockSize) {
      const sampleChunk = samples.subarray(i, i + sampleBlockSize);
      const mp3buf = mp3encoder.encodeBuffer(sampleChunk);
      if (mp3buf.length > 0) {
        mp3Data.push(mp3buf);
      }
    }
    
    const mp3buf = mp3encoder.flush();
    if (mp3buf.length > 0) {
      mp3Data.push(mp3buf);
    }
    
    return new Blob(mp3Data, { type: 'audio/mpeg' });
  } catch (err) {
    console.error("Error in pcmToMp3:", err);
    throw err;
  }
};

export const mergeAudioBlobs = async (blobs: Blob[]): Promise<Uint8Array> => {
  const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
  const audioBuffers = await Promise.all(blobs.map(async (blob) => {
    const arrayBuffer = await blob.arrayBuffer();
    return await audioContext.decodeAudioData(arrayBuffer);
  }));

  const totalLength = audioBuffers.reduce((acc, buffer) => acc + buffer.length, 0);
  const sampleRate = audioBuffers[0].sampleRate;
  const numberOfChannels = audioBuffers[0].numberOfChannels;

  const offlineContext = new OfflineAudioContext(numberOfChannels, totalLength, sampleRate);
  let offset = 0;

  audioBuffers.forEach((buffer) => {
    const source = offlineContext.createBufferSource();
    source.buffer = buffer;
    source.connect(offlineContext.destination);
    source.start(offset);
    offset += buffer.duration;
  });

  const renderedBuffer = await offlineContext.startRendering();
  
  // Convert rendered buffer to PCM
  const pcmData = new Int16Array(renderedBuffer.length * renderedBuffer.numberOfChannels);
  for (let channel = 0; channel < renderedBuffer.numberOfChannels; channel++) {
    const channelData = renderedBuffer.getChannelData(channel);
    for (let i = 0; i < renderedBuffer.length; i++) {
      // Convert float32 to int16
      const s = Math.max(-1, Math.min(1, channelData[i]));
      pcmData[i * renderedBuffer.numberOfChannels + channel] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
  }

  return new Uint8Array(pcmData.buffer);
};

export const sanitizeForTTS = (text: string): string => {
  // Remove markdown symbols, HTML entities, and special characters that shouldn't be spoken
  return text
    .replace(/#/g, '') // Remove hashtags
    .replace(/\*/g, '') // Remove asterisks
    .replace(/_/g, '') // Remove underscores
    .replace(/`/g, '') // Remove backticks
    .replace(/~/g, '') // Remove tildes
    .replace(/&[a-z]+;/gi, '') // Remove HTML entities like &nbsp;
    .replace(/<[^>]*>?/gm, '') // Remove HTML tags
    .replace(/\[(.*?)\]\(.*?\)/g, '$1') // Replace markdown links with just the text
    .replace(/\s+/g, ' ') // Collapse multiple spaces
    .trim();
};

export interface VoicePreset {
  id: string;
  name: string;
  gender: 'MALE' | 'FEMALE';
  baseVoice: string; // Puck, Charon, Kore, Fenrir, Zephyr
  prompt: string;
}

export const VOICE_PRESETS: VoicePreset[] = [
  {
    id: 'documentary_male',
    name: 'Classic Documentary Narrator (Male)',
    gender: 'MALE',
    baseVoice: 'Charon',
    prompt: `You are a text-to-speech engine. Use a very deep, warm, distinguished mature English MALE voice inspired by classic nature documentaries. The tone must be filled with quiet wonder, supreme intellectual presence, and serene authority. 

PRONUNCIATION STANDARDS: Impeccably pronounce all foreign, historical, and Romanized words (such as Pali terms, Sanskrit, and Thai names) with 100% accuracy on the level of a world-class newsreader or academic researcher. 

CONSTANT PACING MANDATE: Maintain an absolutely steady, unhurried, measured pace from start to finish. Under NO circumstances should you speed up or rush, even at paragraph ends. Introduce peaceful breathing gaps between clauses.`
  },
  {
    id: 'documentary_female',
    name: 'Classic Documentary Narrator (Female)',
    gender: 'FEMALE',
    baseVoice: 'Kore',
    prompt: `You are a text-to-speech engine. Use a warm, rich, elegant mature English FEMALE voice inspired by classical nature documentary narrators. The tone must be serene, deeply holding attention, and filled with quiet reverence and wonder.

PRONUNCIATION STANDARDS: Impeccably pronounce all foreign, historical, and Romanized words (such as Pali terms, Sanskrit, and Thai names) with 100% accuracy on the level of a world-class newsreader or academic researcher. 

CONSTANT PACING MANDATE: Maintain an absolutely steady, unhurried, measured pace from start to finish. Under NO circumstances should you speed up or rush, even at paragraph ends. Introduce peaceful breathing gaps between clauses.`
  },
  {
    id: 'news_male',
    name: 'World-Class Newsreader (Male)',
    gender: 'MALE',
    baseVoice: 'Puck',
    prompt: `You are a text-to-speech engine. Use an articulate, clear, highly professional and objective mature MALE voice, styled like an expert international news broadcaster. The tone must be formal, authoritative, perfectly balanced, and highly clear and readable.

PRONUNCIATION STANDARDS: Impeccably pronounce all foreign, historical, and Romanized words (such as Pali terms, Sanskrit, and Thai names) with 100% accuracy on the level of a world-class newsreader.

CONSTANT PACING MANDATE: Maintain an absolutely steady, perfectly unhurried, and precise rate of speech. Avoid rushing, and maintain clear articulation of every single syllable, with zero sudden changes in speed or rhythm.`
  },
  {
    id: 'news_female',
    name: 'World-Class Newsreader (Female)',
    gender: 'FEMALE',
    baseVoice: 'Kore',
    prompt: `You are a text-to-speech engine. Use an articulate, polished, highly professional and objective mature FEMALE voice, styled like an expert international news broadcaster. The tone must be formal, authoritative, perfectly balanced, clear, and highly focused.

PRONUNCIATION STANDARDS: Impeccably pronounce all foreign, historical, and Romanized words (such as Pali terms, Sanskrit, and Thai names) with 100% accuracy on the level of a world-class newsreader.

CONSTANT PACING MANDATE: Maintain an absolutely steady, perfectly unhurried, and precise rate of speech. Avoid rushing, and maintain clear articulation of every single syllable, with zero sudden changes in speed or rhythm.`
  },
  {
    id: 'sage_male',
    name: 'Mystical Scholar & Sage (Male)',
    gender: 'MALE',
    baseVoice: 'Fenrir',
    prompt: `You are a text-to-speech engine. Use a deeply resonant, ancient, and gravelly mature MALE voice with a reverent, mystical, and contemplative timbre. The tone must sound like an ancient master or spiritual sage speaking from deep silence.

PRONUNCIATION STANDARDS: Impeccably pronounce all sacred, foreign, and Romanized words (such as Pali, Sanskrit, Hebrew, Arabic, and Buddhist terms) with 100% scholarly accuracy.

CONSTANT PACING MANDATE: Maintain an exceptionally slow, rhythmic, meditative, and steady pace from start to finish. Under NO circumstances should you speed up. Provide wide, quiet pauses for contemplation after each sentence.`
  },
  {
    id: 'sage_female',
    name: 'Mystical Scholar & Sage (Female)',
    gender: 'FEMALE',
    baseVoice: 'Zephyr',
    prompt: `You are a text-to-speech engine. Use a serene, ethereal, soft, and warm FEMALE voice with a reverent, peaceful, and mystical quality. The tone must sound like a wise, compassionate spiritual guide or ancient sage.

PRONUNCIATION STANDARDS: Impeccably pronounce all sacred, foreign, and Romanized words (such as Pali, Sanskrit, Hebrew, Arabic, and Buddhist terms) with 100% scholarly accuracy.

CONSTANT PACING MANDATE: Maintain an exceptionally slow, rhythmic, meditative, and steady pace from start to finish. Under NO circumstances should you speed up. Provide wide, quiet pauses for contemplation after each sentence.`
  },
];

/**
 * Splits input text into bite-sized natural chunks for Gemini TTS.
 * Gemini 3.1 Flash TTS has strict candidate audio limits (~30k tokens) and
 * prompt length constraints. Splitting at sentence boundaries prevents
 * "STOP" with empty response and "OTHER" finishReason.
 */
export const chunkTextForTTS = (text: string, maxChunkLength: number = 1800): string[] => {
  const sanitized = sanitizeForTTS(text);
  if (!sanitized) return [];
  if (sanitized.length <= maxChunkLength) return [sanitized];

  const chunks: string[] = [];
  const paragraphs = sanitized.split(/\n+/).map(p => p.trim()).filter(Boolean);

  let currentChunk = '';

  for (const para of paragraphs) {
    if ((currentChunk + ' ' + para).trim().length <= maxChunkLength) {
      currentChunk = currentChunk ? `${currentChunk}\n\n${para}` : para;
    } else {
      if (currentChunk) {
        chunks.push(currentChunk.trim());
        currentChunk = '';
      }

      if (para.length <= maxChunkLength) {
        currentChunk = para;
      } else {
        // Split paragraph by sentences
        const sentences = para.match(/[^.!?]+[.!?]+(\s+|$)|[^.!?]+$/g) || [para];
        for (const sentence of sentences) {
          const trimmed = sentence.trim();
          if (!trimmed) continue;

          if ((currentChunk + ' ' + trimmed).trim().length <= maxChunkLength) {
            currentChunk = currentChunk ? `${currentChunk} ${trimmed}` : trimmed;
          } else {
            if (currentChunk) {
              chunks.push(currentChunk.trim());
              currentChunk = '';
            }
            if (trimmed.length <= maxChunkLength) {
              currentChunk = trimmed;
            } else {
              // Sentence longer than chunk limit: split by commas or clauses
              const clauses = trimmed.split(/(?<=[,;:])\s+/);
              for (const clause of clauses) {
                if ((currentChunk + ' ' + clause).trim().length <= maxChunkLength) {
                  currentChunk = currentChunk ? `${currentChunk} ${clause}` : clause;
                } else {
                  if (currentChunk) chunks.push(currentChunk.trim());
                  if (clause.length > maxChunkLength) {
                    const words = clause.split(/\s+/);
                    let wordChunk = '';
                    for (const w of words) {
                      if ((wordChunk + ' ' + w).trim().length <= maxChunkLength) {
                        wordChunk = wordChunk ? `${wordChunk} ${w}` : w;
                      } else {
                        if (wordChunk) chunks.push(wordChunk.trim());
                        wordChunk = w;
                      }
                    }
                    currentChunk = wordChunk;
                  } else {
                    currentChunk = clause;
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  if (currentChunk && currentChunk.trim()) {
    chunks.push(currentChunk.trim());
  }

  return chunks.length > 0 ? chunks : [sanitized];
};

/**
 * Directly speaks text aloud using the browser's Web Speech API in native accent/voice
 */
export const speakTextAloud = (text: string, voiceName?: string): void => {
  if (typeof window === 'undefined' || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const sanitized = sanitizeForTTS(text);
  if (!sanitized) return;

  const utterance = new SpeechSynthesisUtterance(sanitized);
  utterance.rate = 0.95;
  utterance.pitch = (voiceName === 'Kore' || voiceName === 'Zephyr') ? 1.1 : 0.92;

  const hasThai = /[\u0E00-\u0E7F]/.test(sanitized);
  const hasCjk = /[\u4E00-\u9FFF]/.test(sanitized);
  const hasJapanese = /[\u3040-\u30FF]/.test(sanitized);
  const hasKorean = /[\uAC00-\uD7AF]/.test(sanitized);
  const hasArabic = /[\u0600-\u06FF]/.test(sanitized);
  const targetLangPrefix = hasThai ? 'th' : hasJapanese ? 'ja' : hasKorean ? 'ko' : hasCjk ? 'zh' : hasArabic ? 'ar' : 'en';
  if (hasThai) utterance.lang = 'th-TH';

  const voices = window.speechSynthesis.getVoices();
  if (voices.length > 0) {
    const isFemale = voiceName === 'Kore' || voiceName === 'Zephyr';
    const langVoices = voices.filter(v => v.lang.toLowerCase().startsWith(targetLangPrefix));
    const pool = langVoices.length > 0 ? langVoices : voices;
    const preferredVoice = pool.find(v => 
      isFemale 
        ? (v.name.includes('Female') || v.name.includes('Samantha') || v.name.includes('Victoria') || v.name.includes('Zira') || v.name.includes('Premwadee') || v.name.includes('Kanya'))
        : (v.name.includes('Male') || v.name.includes('Daniel') || v.name.includes('George') || v.name.includes('David') || v.name.includes('Niwat'))
    ) || pool[0];
    
    if (preferredVoice) {
      utterance.voice = preferredVoice;
    }
  }

  window.speechSynthesis.speak(utterance);
};

export const stopSpeechAloud = (): void => {
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }
};

const synthesizeSingleChunk = async (
  modelName: string,
  chunkText: string,
  voiceName: string,
  voicePrompt?: string
): Promise<Uint8Array> => {
  const customStyle = voicePrompt && voicePrompt.trim()
    ? voicePrompt.replace(/\s+/g, ' ').trim().slice(0, 140)
    : '';

  const callModel = async (contentsPayload: any) => {
    return await callServerGenerateContent({
      model: modelName,
      contents: contentsPayload,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: voiceName },
          },
        },
      },
    });
  };

  let response: GenerateContentResponse | undefined;
  let candidate: any;
  let base64Audio: string | undefined;

  // Only send speechMetadata when custom voice styling is active; plain narration stays 1 request per slide.
  if (customStyle) {
    const styledContents = [
      {
        role: 'user',
        parts: [
          {
            text: chunkText,
            speechMetadata: {
              style: customStyle,
            },
          },
        ],
      },
    ];
    try {
      response = await withRetry(() => callModel(styledContents), 1);
      candidate = response.candidates?.[0];
      if (candidate?.content?.parts) {
        for (const part of candidate.content.parts) {
          if (part.inlineData?.data) {
            base64Audio = part.inlineData.data;
            break;
          }
        }
      }
    } catch (primaryErr: any) {
      if (primaryErr?.status === 400 && !isDailyQuotaOrFatalError(primaryErr)) {
        console.warn(`[TTS] Custom speechMetadata call rejected with 400 on ${modelName}, falling back to direct text...`);
      } else {
        throw primaryErr;
      }
    }
  }

  if (!base64Audio) {
    const plainContents = [
      {
        role: 'user',
        parts: [{ text: chunkText }],
      },
    ];
    response = await withRetry(() => callModel(plainContents), 1);

    candidate = response.candidates?.[0];
    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        if (part.inlineData?.data) {
          base64Audio = part.inlineData.data;
          break;
        }
      }
    }
  }

  if (!base64Audio) {
    const textResponse = candidate?.content?.parts?.[0]?.text;
    throw new Error(`Cloud speech model ${modelName} returned text instead of audio data (${textResponse ? 'text response' : 'empty'}).`);
  }

  const binaryString = atob(base64Audio);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  // If the audio chunk contains a 44-byte RIFF WAV header, strip it to extract pure PCM
  let pcmBytes = bytes;
  if (bytes.length > 44 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    pcmBytes = bytes.subarray(44);
  }

  const alignedLength = pcmBytes.length - (pcmBytes.length % 2);
  return pcmBytes.subarray(0, alignedLength);
};

export const generateSpeech = async (
  text: string,
  voiceName: string = 'Charon',
  customVoicePrompt?: string,
  onProgress?: (current: number, total: number) => void
): Promise<{ audioUrl: string; blob: Blob; mp3Blob: Blob; mp3Url: string; isLocalFallback: boolean }> => {
  const configuredModel = getStoredTtsModel();

  const sanitizedText = sanitizeForTTS(text);
  if (!sanitizedText) {
    throw new Error("Text is empty or contains no readable content for speech.");
  }

  const preset = VOICE_PRESETS.find(p => p.id === voiceName);
  let resolvedVoice = preset ? preset.baseVoice : voiceName;
  
  // Safe normalization of prebuilt voice names supported by Gemini TTS
  const VOICE_MAP: Record<string, string> = {
    Aoede: 'Kore',
    aoede: 'Kore',
    charon: 'Charon',
    puck: 'Puck',
    kore: 'Kore',
    fenrir: 'Fenrir',
    zephyr: 'Zephyr'
  };
  if (VOICE_MAP[resolvedVoice]) {
    resolvedVoice = VOICE_MAP[resolvedVoice];
  }
  const VALID_VOICES = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'];
  if (!VALID_VOICES.includes(resolvedVoice)) {
    resolvedVoice = 'Charon';
  }

  // Use 4200-char segments so a full narrative slide completes in 1 single TTS API request on free tier
  const chunks = chunkTextForTTS(sanitizedText, 4200);
  console.log(`[TTS] Synthesizing speech with voice ${resolvedVoice} across ${chunks.length} segment(s)...`);

  const preferredModel = configuredModel && configuredModel !== 'auto' ? configuredModel : undefined;

  const { result: mergedBytes } = await executeTierWithFailover(
    'Audio TTS',
    'tts',
    async (modelToUse: string) => {
      const chunkAudioBuffers: Uint8Array[] = [];

      for (let i = 0; i < chunks.length; i++) {
        if (onProgress) {
          onProgress(i + 1, chunks.length);
        }
        console.log(`[TTS] Processing segment ${i + 1}/${chunks.length} with ${modelToUse}...`);
        
        const chunkBytes = await synthesizeSingleChunk(
          modelToUse,
          chunks[i],
          resolvedVoice,
          customVoicePrompt
        );

        chunkAudioBuffers.push(chunkBytes);

        // Gentle delay between segments to respect API pacing
        if (i < chunks.length - 1) {
          await new Promise(resolve => setTimeout(resolve, 300));
        }
      }

      // Concatenate chunks with silence padding (200ms = 9600 bytes at 24kHz 16-bit)
      const silenceSamples = 4800; // 200ms at 24000Hz
      const silenceBytesLength = silenceSamples * 2;
      const silence = new Uint8Array(silenceBytesLength);

      let totalLength = 0;
      for (let i = 0; i < chunkAudioBuffers.length; i++) {
        totalLength += chunkAudioBuffers[i].length;
        if (i < chunkAudioBuffers.length - 1) {
          totalLength += silenceBytesLength;
        }
      }

      const merged = new Uint8Array(totalLength);
      let offset = 0;
      for (let i = 0; i < chunkAudioBuffers.length; i++) {
        merged.set(chunkAudioBuffers[i], offset);
        offset += chunkAudioBuffers[i].length;
        if (i < chunkAudioBuffers.length - 1) {
          merged.set(silence, offset);
          offset += silenceBytesLength;
        }
      }

      return merged;
    },
    preferredModel
  );

  const wavBlob = pcmToWav(mergedBytes, 24000);
  const wavUrl = URL.createObjectURL(wavBlob);
  
  let mp3Blob = wavBlob;
  let mp3Url = wavUrl;
  try {
    mp3Blob = pcmToMp3(mergedBytes, 24000);
    mp3Url = URL.createObjectURL(mp3Blob);
  } catch (err) {
    console.warn("MP3 encoding failed, falling back to WAV for MP3 download", err);
  }

  return { audioUrl: wavUrl, blob: wavBlob, mp3Blob, mp3Url, isLocalFallback: false };
};

export interface SlideContext {
  slideIndex: number;
  totalSlides: number;
  sceneTitle: string;
  act?: string;
  narrativeFocus?: string;
  isFinalSlide: boolean;
  previousSummaries?: string[];
}

export const generateSvgContent = async (
  prompt: string,
  style: ArtStyle,
  script: ScriptType,
  ratio: AspectRatio,
  attachment?: Attachment,
  slideContext?: SlideContext,
  writingTone: WritingTone = WritingTone.DOCUMENTARY
): Promise<DiagramData> => {
  const modelName = getStoredTextModel();
  const toneConfig = WRITING_TONE_PRESETS[writingTone] || WRITING_TONE_PRESETS[WritingTone.DOCUMENTARY];
  let targetFont = "'Cinzel', 'Inter', sans-serif";
  if (script === ScriptType.THAI || script === ScriptType.PALI_THAI) targetFont = "'Sarabun', 'Noto Sans Thai', sans-serif";
  else if (script === ScriptType.SANSKRIT) targetFont = "'Noto Sans Devanagari', sans-serif";
  else if (script === ScriptType.TIBETAN) targetFont = "'Noto Sans Tibetan', sans-serif";
  else if (script === ScriptType.CHINESE_SIMPLIFIED || script === ScriptType.CHINESE_TRADITIONAL) targetFont = "'Noto Sans SC', sans-serif";
  else if (script === ScriptType.JAPANESE) targetFont = "'Noto Sans JP', sans-serif";
  else if (script === ScriptType.KOREAN) targetFont = "'Noto Sans KR', sans-serif";
  else if (script === ScriptType.ARABIC || script === ScriptType.PERSIAN || script === ScriptType.URDU) targetFont = "'Noto Sans Arabic', sans-serif";
  else if (script === ScriptType.HINDI) targetFont = "'Noto Sans Devanagari', sans-serif";
  else if (script === ScriptType.BENGALI) targetFont = "'Noto Sans Bengali', sans-serif";
  const scriptInstruction = getScriptInstructions(script);
  const { width, height } = getDimensions(ratio);
  const systemInstruction = `
    ROLE AND OBJECTIVE
    Act as a senior editorial author, historian, and information designer. Evaluate the user's topic or source document, verify domain accuracy, and compose sharp, human-grade prose paired with a clean, legible infographic SVG.

    WRITING VOICE & EDITORIAL CRAFT (${toneConfig.label.toUpperCase()})
    ${toneConfig.guidance}

    STRICT ANTI-CLICHE & MODERN SYNTAX MANDATE (ZERO TOLERANCE):
    - NEVER use stale AI stock phrases or purple prose filler:
      BANNED: "it is a testament to", "stands as a testament", "in the tapestry of", "rich tapestry", "woven into the fabric", "delve into", "a beacon of", "in the realm of", "echoes through time", "symphony of", "stands as a reminder", "serves as a", "underscores the importance", "not merely X, but Y", "at its core", "unlock the secrets", "embark on a journey", "intricate dance", "timeless wisdom", "profound impact", "bridge between worlds", "captivating", "transcends".
    - Start directly inside the subject—no throat-clearing opening sentences ("Throughout history...", "In today's world...", "From ancient times to modern day...").
    - Prefer concrete nouns, active verbs, named places, dates, techniques, and primary-source facts over vague praise or abstract adjectives.
    - Vary sentence length deliberately: mix short 6–10 word declarative sentences with tighter analytical paragraphs.
    - End cleanly on a sharp factual, structural, or historical point—never a generic inspirational summary.

    DOMAIN EXPERTISE PROFILES
    When relevant to the subject, apply rigorous primary-source scholarship:
    - PALI/BUDDHIST: Tipitaka, Nikayas, Agamas, Abhidhamma.
    - ISLAMIC & SUFI: Quranic text, Tafsir, Hadith, classical Persian/Arabic poetry.
    - VEDIC & INDIC: Shruti, Smriti, Upanishads, concrete philology.
    - NORSE / CELTIC / MEDIEVAL / CLASSICAL: Eddas, runic archaeology, chronicles, Greek/Latin/Hebrew primary sources.
    - HERMETIC / ESOTERIC: Corpus Hermeticum, Renaissance treatises, specific historical lineages without New Age vagueness.
    - SCIENCE / ART / CULTURE: Specific mechanisms, materials, movements, and chronology.

    CANVAS DIMENSIONS: ${width}x${height}
    ASPECT RATIO: ${ratio}
    
    1. AESTHETICS (FOR SVG CONTAINERS):
       - Adapt container fills for strong readability over artwork (earthy dark charcoal, deep espresso, or midnight slate at ~0.55–0.65 opacity).

    2. TRANSLATION MANDATE (ABSOLUTE):
       - TARGET LANGUAGE: ${scriptInstruction}.
       - Translate ALL output (SVG text AND all JSON fields) strictly into ${scriptInstruction}.

    3. TITLE LENGTH & CONTAINMENT MANDATE (ABSOLUTE):
       - The "title" field MUST be concise and punchy: **2 to 6 words maximum (under 40 characters)**.
       - NEVER include a colon followed by a long subtitle (BAD: "Historical & Esoteric Context: From Hellenistic Alexandria to Modern Mental Alchemy"; GOOD: "Alexandrian Mental Alchemy").
       - Inside the SVG, the title MUST fit comfortably inside its centered top container on **1 line (or at most 2 short lines)** with generous left/right padding and NEVER touch or cross the container or canvas edges.

    4. AESTHETIC LAWS (INFOGRAPHIC SVG):
       - Start with <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">.
       - ONLY use <g>, <rect>, <text>, and <tspan> tags. DO NOT draw icons, art, lines, circles, paths, or decorative borders—the generated background art provides all illustration.
       - SIMPLICITY: Keep infographic text short, scannable, and crisp. Do NOT cram the full essay into the SVG; put concise key points on the canvas and put the rich full prose in "story_text".
       - TEXT CONTAINERS: Every text block MUST sit inside a semi-transparent rectangle with rx="24" and ry="24".
       - FULL WIDTH MANDATE: Text containers MUST span ~88-92% of canvas width, centered (x ≈ ${Math.round(width * 0.05)}, width ≈ ${Math.round(width * 0.9)}), with at least 48px padding on top, bottom, left, and right.
       - TEXT WRAPPING: Break every text line cleanly with multiple <tspan x="..." dy="..."> tags so NO line ever approaches the container border.
       - CRITICAL: Do NOT include a full-screen background rectangle. The SVG background MUST be transparent.
       - FONT SIZES: Title 44–56px (scaled so it stays on 1–2 short lines within the container), section subheaders 32–36px, body text 24–26px.
       - NO OVERLAP: Distribute 3 to 4 clean containers vertically across ${height}px with generous gaps so containers never overlap.

    ${slideContext ? `
    5. MULTI-SLIDE NARRATIVE CONTINUITY & ANTI-REPETITION MANDATE (ABSOLUTE):
       - You are drafting SLIDE ${slideContext.slideIndex + 1} of ${slideContext.totalSlides}: "${slideContext.sceneTitle}" (${slideContext.act || `Act ${slideContext.slideIndex + 1}`}).
       - PREVIOUS SLIDES ALREADY COVERED:
         ${slideContext.previousSummaries && slideContext.previousSummaries.length > 0
           ? slideContext.previousSummaries.map((s, idx) => `[Slide ${idx + 1}]: ${s}`).join('\n         ')
           : 'This is the opening slide (Act 1). Establish the premise and setting cleanly.'}
       - CRITICAL NON-DUPLICATION RULE:
         NEVER repeat exposition, opening lines, or points already covered in earlier slides. Advance chronologically from where the previous slide ended.
       ${slideContext.isFinalSlide ? `
       - FINAL SLIDE RESOLUTION:
         Deliver the definitive outcome, aftermath, and concrete closing point of the piece. If the source material stops short, extrapolate a sharp, grounded resolution rather than repeating Slide 1.
       ` : ''}
    ` : ''}

    OUTPUT FORMAT:
    Respond ONLY in valid JSON format with these fields:
    - title: Concise headline (2–6 words, max 40 characters, no long colon subtitles).
    - contextTitle: Short translated section header (2–4 words).
    - svg: Clean, well-padded SVG infographic with concise wrapped <tspan> lines.
    - story_text: The full polished editorial prose in Markdown (crisp headers, bold key terms, zero AI clichés).
    - description: A tight 1–2 sentence factual summary.
  `;

  let promptText = prompt;
  if (slideContext) {
    promptText = `[NARRATIVE SLIDE ${slideContext.slideIndex + 1} of ${slideContext.totalSlides}]: ${slideContext.sceneTitle} (${slideContext.act || ''})\n` +
      `Focus for this slide: ${slideContext.narrativeFocus || prompt}\n` +
      (slideContext.previousSummaries && slideContext.previousSummaries.length > 0 
        ? `\nPREVIOUS SLIDES ALREADY COVERED (DO NOT REPEAT):\n${slideContext.previousSummaries.join('\n')}\n` +
          `\nREMINDER: Pick up strictly where Slide ${slideContext.slideIndex} left off. Advance the narrative forward without repeating earlier lines.\n` 
        : '') +
      (slideContext.isFinalSlide 
        ? `\nFINAL SLIDE MANDATE: Write the definitive climax, aftermath, and closure of the story. If the source data ended or is incomplete, use your creativity to invent and enhance the ultimate resolution so the story finishes with emotional resonance and finality!\n` 
        : '');
  }

  const contents: any[] = [{ role: 'user', parts: [{ text: promptText }] }];
  if (attachment) {
    if (attachment.type === 'text') {
      const sourceNote = slideContext && slideContext.slideIndex > 0
        ? `Attached Content (Reference Document - note that Slides 1-${slideContext.slideIndex} have already covered the earlier parts of this text; focus strictly on the subsequent chronological section, climax, or resolution):\n`
        : `Attached Content:\n`;
      contents[0].parts.push({ text: `${sourceNote}${attachment.data}` });
    } else {
      contents[0].parts.push({
        inlineData: {
          mimeType: attachment.mimeType,
          data: attachment.data
        }
      });
    }
  }

  const { result: response } = await executeTierWithFailover(
    'Text Generation',
    'text',
    async (trialModel: string) => {
      return await withRetry(() => callServerGenerateContent({
        model: trialModel,
        contents: contents,
        config: {
          systemInstruction: systemInstruction,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              description: { type: Type.STRING },
              contextTitle: { type: Type.STRING },
              svg: { type: Type.STRING },
              story_text: { type: Type.STRING }
            },
            required: ["title", "description", "svg", "contextTitle", "story_text"]
          }
        }
      }));
    },
    modelName
  );

  const text = response.text;
  if (!text) throw new Error("No response from Gemini");
  
  try {
    const cleanedText = text.replace(/```json/g, '').replace(/```/g, '').trim();
    const result = JSON.parse(cleanedText);
    
    // Fix literal \n strings if they appear in the story_text
    if (result.story_text && typeof result.story_text === 'string') {
      result.story_text = result.story_text.replace(/\\n/g, '\n');
    }

    // Robust SVG Sanitizer to fix common tag mismatches and malformed XML
    if (result.svg && typeof result.svg === 'string') {
      let sanitized = result.svg;
      
      // 1. Basic string-level fixes for common AI hallucinations
      // Fix <t> tags which are often truncated <tspan> or just AI hallucinations
      sanitized = sanitized.replace(/<t(\s|>)/g, '<tspan$1').replace(/<\/t>/g, '</tspan>');
      
      // Fix nested <text> tags (AI sometimes does <text><text>...</text></text>)
      sanitized = sanitized.replace(/<text([^>]*)>\s*<text([^>]*)>/g, '<text$1>');
      sanitized = sanitized.replace(/<\/text>\s*<\/text>/g, '</text>');

      // 2. Use DOMParser (HTML mode) to fix unclosed tags and structural issues
      // HTML parsers are extremely forgiving and will automatically close tags
      try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(sanitized, 'text/html');
        const svgElement = doc.querySelector('svg');
        
        if (svgElement) {
          // Ensure it has the correct namespace
          if (!svgElement.hasAttribute('xmlns')) {
            svgElement.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
          }

          // Enforce strict mathematical containment of title and body text inside canvas/rect bounds
          enforceSvgContainment(svgElement, width, height, targetFont);
          
          // Serialize back to clean XML
          sanitized = new XMLSerializer().serializeToString(svgElement);
        }
      } catch (domError) {
        console.warn("[Architect] DOMParser sanitization failed, falling back to regex:", domError);
        
        // Fallback: regex-based unclosed tag fixer
        sanitized = sanitized.replace(/<tspan([^>]*)>([^<]*?)(?=\s*<(tspan|\/text))/g, (match, p1, p2) => {
          if (p2.includes('</tspan>')) return match;
          return `<tspan${p1}>${p2}</tspan>`;
        });
        
        // Ensure basic XML structure if missing
        if (!sanitized.includes('xmlns="http://www.w3.org/2000/svg"')) {
          sanitized = sanitized.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
        }
      }

      // 3. Final cleanup: Remove empty text containers that cause rendering errors
      sanitized = sanitized.replace(/<text[^>]*>\s*(<tspan[^>]*>\s*<\/tspan>)?\s*<\/text>/g, '');
      
      result.svg = sanitized;
    }
    
    return result;
  } catch (parseError) {
    console.error("[Architect] JSON Parse Error:", parseError, "Raw text:", text);
    throw new Error("Failed to parse visual narrative structure.");
  }
};

export const generateDiagram = async (
  prompt: string,
  style: ArtStyle,
  script: ScriptType,
  ratio: AspectRatio,
  attachment?: Attachment,
  writingTone: WritingTone = WritingTone.DOCUMENTARY
): Promise<DiagramData> => {
  const svgData = await generateSvgContent(prompt, style, script, ratio, attachment, undefined, writingTone);
  const backgroundUrl = await generateBackgroundArt(prompt, style, ratio);
  
  // Small delay to prevent hitting rate limits between sequential calls
  await new Promise(resolve => setTimeout(resolve, 1000));
  
  return { ...svgData, backgroundUrl, scriptType: script };
};

export const generateSlideDeck = async (
  prompt: string,
  style: ArtStyle,
  script: ScriptType,
  ratio: AspectRatio,
  attachment?: Attachment,
  writingTone: WritingTone = WritingTone.DOCUMENTARY
): Promise<DiagramData[]> => {
  const toneConfig = WRITING_TONE_PRESETS[writingTone] || WRITING_TONE_PRESETS[WritingTone.DOCUMENTARY];
  const planningSystemInstruction = `
    You are a senior narrative architect and documentary editor.
    TASK: Break down the user's topic or attached document into 4 distinct chronological acts for a visual slide deck.
    WRITING VOICE: ${toneConfig.label} — ${toneConfig.guidance}
    
    4-ACT STRUCTURE:
    - Act 1: Origin & Premise. Establish concrete context, setting, or foundational claim.
    - Act 2: Mechanism & Tension. Unpack how it works, conflicts, or historical turning points.
    - Act 3: Crisis & Inflection. The decisive confrontation, transformation, or revelation.
    - Act 4: Outcome & Aftermath. Concrete consequences, legacy, and sharp conclusion.
    
    STRICT EDITORIAL RULES:
    - Partition chronologically across all 4 scenes; NEVER loop back or restate Scene 1 in Scene 4.
    - Avoid all AI clichés ("testament to", "tapestry of", "beacon of", "delve into", "profound", "timeless", "echoes through time").
    - Every sceneTitle MUST be short and punchy: **2 to 5 words maximum (under 36 characters)**, NO colons with subtitles, and NO "Scene 1" / "Slide 1" prefixes.
    - If source text ends early, craft a sharp, grounded conclusion in Act 4 instead of repeating earlier material.
    
    JSON OUTPUT REQUIREMENTS:
    - Output a JSON array of 4 scene definitions.
    - sceneTitle: Short, concrete title (2–5 words, under 36 characters, no colons or numbers).
    - act: Phase label (e.g., "Act 1: Origin", "Act 2: Turning Point", "Act 3: Crisis", "Act 4: Aftermath").
    - narrativeFocus: Specific non-overlapping developments for this slide.
    - visualPrompt: Concrete visual scene description matching the requested art medium (no text overlays).
    - contentPrompt: Clear editorial brief for the writer advancing strictly from the prior slide without cliché filler.
  `;

  const contents: any[] = [{ role: 'user', parts: [{ text: `Topic: ${prompt}` }] }];
  if (attachment) {
    if (attachment.type === 'text') {
      contents[0].parts.push({ text: `Attached Content:\n${attachment.data}` });
    } else {
      contents[0].parts.push({
        inlineData: {
          mimeType: attachment.mimeType,
          data: attachment.data
        }
      });
    }
  }

  const { result: planningResponse } = await executeTierWithFailover(
    'Narrative Planning',
    'text',
    async (trialModel: string) => {
      return await withRetry(() => callServerGenerateContent({
        model: trialModel,
        contents: contents,
        config: {
          systemInstruction: planningSystemInstruction,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                sceneTitle: { type: Type.STRING },
                act: { type: Type.STRING },
                narrativeFocus: { type: Type.STRING },
                visualPrompt: { type: Type.STRING },
                contentPrompt: { type: Type.STRING }
              },
              required: ["sceneTitle", "act", "narrativeFocus", "visualPrompt", "contentPrompt"]
            }
          }
        }
      }));
    },
    getStoredTextModel()
  );

  const scenes = JSON.parse(planningResponse.text.replace(/```json/g, '').replace(/```/g, '').trim());

  const slides: DiagramData[] = [];
  const previousSummaries: string[] = [];

  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const isFinalSlide = i === scenes.length - 1;
    console.log(`[Kathika] Manifesting Slide ${i + 1}/${scenes.length}: ${scene.sceneTitle} (${scene.act || ''})`);
    
    const slideContext: SlideContext = {
      slideIndex: i,
      totalSlides: scenes.length,
      sceneTitle: scene.sceneTitle,
      act: scene.act,
      narrativeFocus: scene.narrativeFocus || scene.contentPrompt,
      isFinalSlide,
      previousSummaries: [...previousSummaries]
    };

    try {
      // We generate SVG and Background sequentially to be safe with rate limits and concurrency
      const svgData = await withRetry(() => generateSvgContent(
        `${scene.sceneTitle}. ${scene.contentPrompt}`, 
        style, 
        script, 
        ratio, 
        attachment,
        slideContext,
        writingTone
      ), 2);
      
      const backgroundUrl = await generateBackgroundArt(scene.visualPrompt, style, ratio);
      
      // Store summary of this slide to pass as context to subsequent slides
      const slideSummary = `Slide ${i + 1} ("${scene.sceneTitle}"): ${svgData.title}. Events: ${(svgData.description || svgData.story_text || '').slice(0, 300)}...`;
      previousSummaries.push(slideSummary);

      slides.push({ ...svgData, backgroundUrl, scriptType: script });
    } catch (slideError) {
      console.error(`[Kathika] Slide ${i + 1} failed:`, slideError);
      // Push a fallback slide so the deck isn't broken
      slides.push({
        title: scene.sceneTitle,
        description: "Content generation failed for this slide.",
        contextTitle: "Error",
        svg: `<svg width="${getDimensions(ratio).width}" height="${getDimensions(ratio).height}" viewBox="0 0 ${getDimensions(ratio).width} ${getDimensions(ratio).height}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#1a110a"/><text x="50%" y="50%" fill="#d4af37" text-anchor="middle">Slide Generation Failed</text></svg>`,
        story_text: "The Scribe encountered an issue generating this specific slide. Please try again.",
        backgroundUrl: `data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22${getDimensions(ratio).width}%22%20height%3D%22${getDimensions(ratio).height}%22%3E%3Crect%20width%3D%22100%25%22%20height%3D%22100%25%22%20fill%3D%22%231a110a%22%2F%3E%3C%2Fsvg%3E`,
        scriptType: script
      });
    }
    
    // Small delay between slides to prevent hitting rate limits
    if (i < scenes.length - 1) {
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }

  return slides;
};
