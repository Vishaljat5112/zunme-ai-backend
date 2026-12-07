import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { generateComfyUIImage, checkComfyUIHealth } from '../services/image/comfyUIService.js';
import { enqueueImageJob, inMemoryImageQueue, getOrCreateImageQueue } from '../services/queue/imageQueue.js';
import { MessageService } from '../services/messageService.js';
import { ConversationService } from '../services/conversationService.js';
import { getPool } from '../db/pool.js';
import { config } from '../config/index.js';

export const ImageController = {
  /**
   * Health and Status endpoint for ComfyUI integration.
   * GET /api/images/health
   */
  async health(req, res) {
    try {
      const comfyHealth = await checkComfyUIHealth();
      return res.json({
        success: true,
        comfyUI: comfyHealth,
        config: {
          url: config.comfyUI?.baseUrl,
          defaultModel: config.comfyUI?.defaultModel,
          concurrency: config.comfyUI?.concurrency
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  },

  /**
   * Generate an image from a prompt.
   * POST /api/images/generate
   * Body: { prompt, negativePrompt, conversationId, width, height, steps, cfg }
   */
  async generateImage(req, res) {
    try {
      const { prompt, negativePrompt, conversationId, width, height, steps, cfg } = req.body;

      if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
        return res.status(400).json({
          success: false,
          error: 'Please provide a valid image prompt.'
        });
      }

      const trimmedPrompt = prompt.trim();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      // 1. Verify ComfyUI server is reachable before queuing
      const health = await checkComfyUIHealth();
      if (!health.healthy) {
        return res.status(503).json({
          success: false,
          error: `ComfyUI Stable Diffusion engine is offline or not reachable at ${config.comfyUI?.baseUrl || 'http://127.0.0.1:8188'}. Please ensure ComfyUI is running on the server.`
        });
      }

      // 2. Direct generation execution
      // We process the generation and deliver the high-res result
      const result = await generateComfyUIImage({
        prompt: trimmedPrompt,
        negativePrompt,
        width: width ? parseInt(width, 10) : 512,
        height: height ? parseInt(height, 10) : 512,
        steps: steps ? parseInt(steps, 10) : 20,
        cfg: cfg ? parseFloat(cfg) : 7.0
      });

      // 3. Persist server-trusted ownership metadata (.meta.json sidecar + library_items)
      try {
        const uploadsDir = path.resolve(config.upload?.dir || 'uploads', 'generated');
        const safeName = path.basename(result.filename);
        const sidecarPath = path.join(uploadsDir, `${safeName}.meta.json`);
        fs.writeFileSync(
          sidecarPath,
          JSON.stringify({ userId, promptId: result.promptId, filename: safeName, createdAt: new Date().toISOString() })
        );
      } catch (metaErr) {
        console.warn('[ImageController] Could not write image sidecar metadata:', metaErr.message);
      }
      try {
        const pool = getPool();
        const libId = `img_${crypto.randomUUID().slice(0, 12)}`;
        const meta = JSON.stringify({
          filename: result.filename,
          prompt: trimmedPrompt,
          promptId: result.promptId,
          sizeBytes: result.sizeBytes
        });
        await pool.query(
          `INSERT INTO library_items (id, user_id, title, content_type, content, preview_text, source_metadata, tags)
           VALUES (?, ?, ?, 'IMAGE', ?, ?, ?, ?)`,
          [
            libId,
            userId,
            trimmedPrompt.slice(0, 80),
            result.relativeUrl,
            trimmedPrompt.slice(0, 140),
            meta,
            JSON.stringify(['generated-image', 'comfyui'])
          ]
        );
      } catch (libErr) {
        console.warn('[ImageController] Could not persist image ownership to library_items:', libErr.message);
      }

      // 4. Persist to Conversation if conversationId is provided
      let savedMessage = null;
      if (conversationId) {
        try {
          const conversation = await ConversationService.getConversationById(conversationId, userId);
          if (conversation) {
            // Save Assistant Message containing the generated image
            savedMessage = await MessageService.saveAssistantMessage({
              conversationId,
              content: `Here is your generated image for: **"${trimmedPrompt}"**\n\n![Generated Image](${result.relativeUrl})`,
              model: `Stable Diffusion 1.5 (${config.comfyUI?.defaultModel || 'SD 1.5'})`
            });
          }
        } catch (dbErr) {
          console.warn('[ImageController] Could not persist image message to DB:', dbErr.message);
        }
      }

      return res.json({
        success: true,
        image: {
          url: result.relativeUrl,
          filename: result.filename,
          prompt: trimmedPrompt,
          promptId: result.promptId,
          sizeBytes: result.sizeBytes
        },
        message: savedMessage
      });
    } catch (err) {
      console.error('[ImageController Generate Error]:', err);
      return res.status(500).json({
        success: false,
        error: err.message || 'Image generation failed.'
      });
    }
  },

  /**
   * Serve a generated image file.
   * GET /api/images/file/:filename
   */
  async serveFile(req, res) {
    try {
      const { filename } = req.params;
      // Prevent path traversal
      const safeFilename = path.basename(filename);
      const userId = req.user?.id;
      const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';

      const uploadsDir = path.resolve(config.upload?.dir || 'uploads', 'generated');
      const filePath = path.join(uploadsDir, safeFilename);
      const sidecarPath = path.join(uploadsDir, `${safeFilename}.meta.json`);

      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ success: false, error: 'Generated image not found.' });
      }

      if (fs.existsSync(sidecarPath)) {
        const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
        if (!isAdmin && sidecar.userId !== userId) {
          return res.status(404).json({ success: false, error: 'Generated image not found.' });
        }
      } else {
        const pool = getPool();
        const [rows] = await pool.query(
          `SELECT user_id FROM library_items
           WHERE content_type = 'IMAGE'
             AND JSON_UNQUOTE(JSON_EXTRACT(source_metadata, '$.filename')) = ?
           ORDER BY created_at ASC
           LIMIT 1`,
          [safeFilename]
        );

        if (rows.length === 0 || (!isAdmin && rows[0].user_id !== userId)) {
          return res.status(404).json({ success: false, error: 'Generated image not found.' });
        }
      }

      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.sendFile(filePath);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
};
