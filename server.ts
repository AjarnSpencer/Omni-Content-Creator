import express from 'express';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { ModelRegistryService } from './server/modelRegistry';

function createGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) {
    return { ai: null, hasApiKey: false };
  }
  const ai = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return { ai, hasApiKey: true };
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
    const { ai, hasApiKey } = createGeminiClient();
    const shouldProbeTts = req.query.probe === 'tts';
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
    try {
      const { ai } = createGeminiClient();
      if (!ai) {
        return res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server. Please check Settings > Secrets.',
          status: 500,
        });
      }

      const response = await ai.models.generateContent({
        model,
        contents,
        config,
      });

      if (typeof model === 'string' && model.trim()) {
        modelRegistry.reportModelSuccess(model);
      }

      res.json(response);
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
