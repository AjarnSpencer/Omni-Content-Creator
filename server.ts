import express from 'express';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { ModelRegistryService } from './server/modelRegistry';

function sanitizeApiKey(raw?: string): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
  if (!cleaned || /^(my_gemini_api_key|your_.*api_key|placeholder|changeme)$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function getCandidateApiKeys(): string[] {
  const rawList = [sanitizeApiKey(process.env.GEMINI_API_KEY), sanitizeApiKey(process.env.API_KEY)];
  return Array.from(new Set(rawList.filter(Boolean)));
}

function buildGeminiClient(apiKey: string, useV1Beta: boolean): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    ...(useV1Beta ? { apiVersion: 'v1beta' } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function createGeminiClient(useV1Beta = false) {
  const keys = getCandidateApiKeys();
  if (keys.length === 0) {
    return { ai: null, hasApiKey: false, keys };
  }
  return { ai: buildGeminiClient(keys[0], useV1Beta), hasApiKey: true, keys };
}

function isApiKeyInvalidError(message: string): boolean {
  const lower = (message || '').toLowerCase();
  return lower.includes('api_key_invalid') || lower.includes('api key not valid');
}

function extractUpstreamError(error: any): { status: number; message: string } {
  const rawMessage = typeof error?.message === 'string' ? error.message : 'An error occurred during generation';
  let status = Number(error?.status || error?.statusCode || error?.error?.code || 0);
  let message = rawMessage;
  let reason: string | undefined;

  if (rawMessage.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawMessage);
      if (parsed?.error) {
        if (typeof parsed.error === 'string') {
          message = parsed.error;
        } else if (typeof parsed.error?.message === 'string') {
          message = parsed.error.message;
        }
        if (!status && parsed.error?.code) {
          status = Number(parsed.error.code);
        }
        if (Array.isArray(parsed.error?.details)) {
          const info = parsed.error.details.find((d: any) => typeof d?.reason === 'string');
          if (info?.reason) {
            reason = info.reason;
          }
        }
      }
    } catch {
      // Keep rawMessage
    }
  }

  if (reason && !message.includes(reason)) {
    message = `${message} (${reason})`;
  }

  if (!status || Number.isNaN(status)) {
    if (message.toLowerCase().includes('forbidden') || message.includes('403') || message.includes('PERMISSION_DENIED') || message.toLowerCase().includes('permission denied')) {
      status = 403;
    } else if (message.includes('429') || message.includes('RESOURCE_EXHAUSTED')) {
      status = 429;
    } else if (message.includes('404') || message.toLowerCase().includes('not found')) {
      status = 404;
    } else {
      status = 500;
    }
  }

  return { status, message };
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  const modelRegistry = new ModelRegistryService(createGeminiClient, extractUpstreamError);
  modelRegistry.startScheduler();

  app.use(express.json({ limit: '50mb' }));

  // Live auto-updated model registry snapshot
  app.get('/api/models/registry', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(modelRegistry.getSnapshot());
  });

  // Force an immediate live discovery + permission probe refresh
  app.post('/api/models/refresh', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
      const snapshot = await modelRegistry.refresh('manual');
      res.json(snapshot);
    } catch (error: any) {
      const { status, message } = extractUpstreamError(error);
      res.status(status).json({ error: message, status });
    }
  });

  app.get('/api/gemini/health', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const mode = process.env.NODE_ENV || 'development';
    const shouldProbeTts = req.query.probe === 'tts';
    const { ai, hasApiKey } = createGeminiClient(shouldProbeTts);
    const snapshot = modelRegistry.getSnapshot();

    const activeTierIds = (tier: 'text' | 'image' | 'tts') => {
      const nonBlocked = snapshot.tiers[tier].filter((m) => m.status !== 'quarantined').map((m) => m.id);
      return nonBlocked.length > 0 ? nonBlocked : snapshot.tiers[tier].map((m) => m.id);
    };

    const payload: Record<string, any> = {
      ok: true,
      mode,
      hasApiKey,
      apiVersion: 'v1beta',
      ttsTier: activeTierIds('tts'),
      textTier: activeTierIds('text'),
      imageTier: activeTierIds('image'),
      activeDefaults: snapshot.activeDefaults,
      lastUpdatedAt: snapshot.lastUpdatedAt,
      nextScheduledRefreshAt: snapshot.nextScheduledRefreshAt,
    };

    if (!shouldProbeTts) {
      return res.json(payload);
    }

    if (!ai) {
      return res.status(200).json({
        ...payload,
        ok: false,
        ttsOk: false,
        status: 500,
        detail: 'GEMINI_API_KEY is missing in this server environment (Settings > Secrets).',
      });
    }

    const ttsCandidates = activeTierIds('tts');
    let lastStatus = 500;
    let lastDetail = 'Unable to reach TTS models.';

    for (const model of ttsCandidates) {
      try {
        const response = await ai.models.generateContent({
          model,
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
        const hasAudio = Boolean(response.candidates?.[0]?.content?.parts?.some((p: any) => p.inlineData?.data));
        if (hasAudio) {
          modelRegistry.reportModelSuccess(model);
          return res.json({
            ...payload,
            ok: true,
            ttsOk: true,
            modelUsed: model,
            status: 200,
            detail: `Cloud speech engine reachable via ${model}.`,
          });
        }
        lastStatus = 502;
        lastDetail = `${model} responded without audio bytes.`;
      } catch (err: any) {
        const extracted = extractUpstreamError(err);
        modelRegistry.reportModelError(model, extracted.status, extracted.message);
        lastStatus = extracted.status;
        lastDetail = `${model}: ${extracted.message}`;
      }
    }

    return res.json({
      ...payload,
      ok: false,
      ttsOk: false,
      status: lastStatus,
      detail: lastDetail,
    });
  });

  app.post('/api/gemini/generateContent', async (req, res) => {
    const { model, contents, config } = req.body || {};
    const useV1Beta = typeof model === 'string' && model.toLowerCase().includes('-tts');
    try {
      const { keys } = createGeminiClient(useV1Beta);
      if (keys.length === 0) {
        return res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server. Please check Settings > Secrets.',
          status: 500,
        });
      }

      let lastErr: any = null;
      for (let i = 0; i < keys.length; i++) {
        try {
          const client = buildGeminiClient(keys[i], useV1Beta);
          const response = await client.models.generateContent({
            model,
            contents,
            config,
          });

          if (typeof model === 'string' && model.trim()) {
            modelRegistry.reportModelSuccess(model);
          }

          return res.json(response);
        } catch (attemptErr: any) {
          lastErr = attemptErr;
          const extracted = extractUpstreamError(attemptErr);
          if (i < keys.length - 1 && isApiKeyInvalidError(extracted.message)) {
            continue;
          }
          throw attemptErr;
        }
      }
      throw lastErr || new Error('Gemini request failed');
    } catch (error: any) {
      console.error('Gemini API Error:', error);
      const { status, message } = extractUpstreamError(error);
      if (typeof model === 'string' && model.trim()) {
        modelRegistry.reportModelError(model, status, message);
      }
      res.status(status).json({
        error: message,
        status,
      });
    }
  });

  // Zero-Firebase Google Docs Public URL Importer (strictly domain-locked to docs.google.com)
  const MAX_GDOC_BYTES = 5 * 1024 * 1024; // 5 MB cap
  const GDOC_TIMEOUT_MS = 12_000;
  const ALLOWED_GDOC_REDIRECT_HOSTS = [
    /^docs\.google\.com$/i,
    /^docs\.googleusercontent\.com$/i,
    /^doc-[a-z0-9-]+-docs\.googleusercontent\.com$/i,
  ];

  function extractGoogleDocId(rawUrl: string): string | null {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'docs.google.com') {
      return null;
    }
    const match = parsed.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,120})(?:\/|$)/);
    return match ? match[1] : null;
  }

  function extractFilenameFromDisposition(header: string | null): string | null {
    if (!header) return null;
    const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1].trim()).replace(/\.txt$/i, '').trim() || null;
      } catch {
        // fall through
      }
    }
    const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch?.[1]) {
      return quotedMatch[1].trim().replace(/\.txt$/i, '').trim() || null;
    }
    const bareMatch = header.match(/filename\s*=\s*([^;]+)/i);
    if (bareMatch?.[1]) {
      return bareMatch[1].trim().replace(/\.txt$/i, '').trim() || null;
    }
    return null;
  }

  async function readResponseWithLimit(response: Response, maxBytes: number): Promise<string> {
    if (!response.body) {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new Error('Document exceeds the 5 MB import limit.');
      }
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('Document exceeds the 5 MB import limit.');
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  app.post('/api/sources/google-doc', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';

    const docId = extractGoogleDocId(rawUrl);
    if (!docId) {
      return res.status(400).json({
        error:
          'Please paste a valid Google Docs link (e.g. https://docs.google.com/document/d/.../edit). Only docs.google.com document links are accepted.',
        status: 400,
      });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GDOC_TIMEOUT_MS);

    try {
      // Build outbound URL solely from validated docId (never fetch user input verbatim)
      let currentUrl = `https://docs.google.com/document/d/${encodeURIComponent(docId)}/export?format=txt`;
      let response: Response | null = null;

      for (let hop = 0; hop < 4; hop++) {
        response = await fetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': 'OmniContentCreator/1.0',
            Accept: 'text/plain, text/markdown;q=0.9, */*;q=0.1',
          },
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) break;

          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            return res.status(400).json({ error: 'Received an invalid redirect while fetching Google Doc.', status: 400 });
          }

          if (nextUrl.hostname.toLowerCase() === 'accounts.google.com') {
            return res.status(403).json({
              error:
                'This Google Doc is currently Restricted. In Google Docs, click Share → General access → "Anyone with the link" (Viewer), or use File → Download (.docx, .odt, .md, or .pdf) and upload it directly.',
              status: 403,
            });
          }

          const hostAllowed =
            nextUrl.protocol === 'https:' &&
            ALLOWED_GDOC_REDIRECT_HOSTS.some((pattern) => pattern.test(nextUrl.hostname));

          if (!hostAllowed) {
            return res.status(403).json({
              error: 'Blocked unexpected redirect outside Google Docs export servers.',
              status: 403,
            });
          }

          currentUrl = nextUrl.toString();
          continue;
        }
        break;
      }

      if (!response) {
        return res.status(502).json({ error: 'No response received from Google Docs.', status: 502 });
      }

      if (response.status === 401 || response.status === 403) {
        return res.status(403).json({
          error:
            'This Google Doc is private or restricted. Set Share → "Anyone with the link" (Viewer) to import by URL without sign-in, or download as .docx / .odt / .md / .pdf and drop it above.',
          status: 403,
        });
      }

      if (response.status === 404) {
        return res.status(404).json({
          error: 'Google Doc not found. Please check that the document link is complete and has not been deleted.',
          status: 404,
        });
      }

      if (!response.ok) {
        return res.status(502).json({
          error: `Google Docs returned HTTP ${response.status}. Verify the link is publicly viewable.`,
          status: 502,
        });
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const rawText = await readResponseWithLimit(response, MAX_GDOC_BYTES);
      const trimmedStart = rawText.trimStart().slice(0, 120).toLowerCase();

      if (contentType.includes('text/html') || trimmedStart.startsWith('<!doctype html') || trimmedStart.startsWith('<html')) {
        return res.status(403).json({
          error:
            'Google Docs returned a sign-in page instead of document text. Change sharing to "Anyone with the link" (Viewer), or download as .docx / .odt / .md / .pdf and upload it locally.',
          status: 403,
        });
      }

      // Strip UTF-8 BOM if present
      const cleanText = rawText.replace(/^\uFEFF/, '').trim();
      if (!cleanText) {
        return res.status(422).json({ error: 'This Google Doc appears to be empty.', status: 422 });
      }

      const dispositionTitle = extractFilenameFromDisposition(response.headers.get('content-disposition'));
      const firstLineFallback = cleanText.split('\n')[0]?.trim().slice(0, 64) || `Google Doc (${docId.slice(0, 8)})`;
      const title = dispositionTitle || firstLineFallback;
      const wordCount = cleanText.split(/\s+/).filter(Boolean).length;

      return res.json({
        docId,
        title,
        content: cleanText,
        wordCount,
      });
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        return res.status(504).json({
          error: 'Timed out while fetching the Google Doc. Please try again or upload a local file.',
          status: 504,
        });
      }
      return res.status(502).json({
        error: error?.message || 'Failed to fetch the Google Doc.',
        status: 502,
      });
    } finally {
      clearTimeout(timeout);
    }
  });

  // Never fall through unmatched /api/* routes to HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found', status: 404 });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(
      express.static(distPath, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          }
        },
      })
    );
    app.use((_req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
