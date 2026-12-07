import { getPool } from '../db/pool.js';
import crypto from 'crypto';

export class SeoController {
  /**
   * GET /api/seo/keywords
   */
  static async listKeywords(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const [rows] = await pool.query(
        `SELECT k.* FROM seo_keywords k
         JOIN seo_projects p ON k.project_id = p.id
         WHERE p.user_id = ?
         ORDER BY k.created_at DESC`,
        [userId]
      );

      const keywords = rows.map((r) => ({
        id: r.id,
        keyword: r.keyword,
        searchVolume: r.search_volume,
        difficulty: r.difficulty,
        difficultyScore: r.difficulty_score,
        cpc: r.cpc,
        intent: r.intent,
        status: r.status,
        projectId: r.project_id,
        createdAt: r.created_at
      }));

      return res.status(200).json({ success: true, keywords });
    } catch (err) {
      console.error('[SeoController] listKeywords error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/seo/keywords
   */
  static async createKeyword(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { keyword, searchVolume, difficulty, difficultyScore, cpc, intent, status, projectId } = req.body;

      if (!keyword || !String(keyword).trim()) {
        return res.status(400).json({ success: false, error: 'Keyword is required.' });
      }

      let resolvedProjectId = projectId || null;
      if (resolvedProjectId) {
        const [proj] = await pool.query(
          'SELECT id FROM seo_projects WHERE id = ? AND user_id = ? LIMIT 1',
          [resolvedProjectId, userId]
        );
        if (proj.length === 0) {
          return res.status(404).json({ success: false, error: 'SEO project not found or unauthorized.' });
        }
      } else {
        const [existingProj] = await pool.query(
          'SELECT id FROM seo_projects WHERE user_id = ? ORDER BY created_at ASC LIMIT 1',
          [userId]
        );
        if (existingProj.length > 0) {
          resolvedProjectId = existingProj[0].id;
        } else {
          resolvedProjectId = 'seop_' + crypto.randomBytes(4).toString('hex');
          await pool.query(
            'INSERT INTO seo_projects (id, user_id, name, domain, target_country) VALUES (?, ?, ?, ?, ?)',
            [resolvedProjectId, userId, 'Default SEO Workspace', 'workspace.local', 'US']
          );
        }
      }

      const id = 'kw_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        `INSERT INTO seo_keywords (id, project_id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          resolvedProjectId,
          String(keyword).trim(),
          searchVolume || 'N/A',
          difficulty || 'Unverified',
          difficultyScore ?? 0,
          cpc || 'N/A',
          intent || 'Informational',
          status || 'Targeted'
        ]
      );

      return res.status(201).json({
        success: true,
        keyword: {
          id,
          projectId: resolvedProjectId,
          keyword: String(keyword).trim(),
          searchVolume: searchVolume || 'N/A',
          difficulty: difficulty || 'Unverified',
          difficultyScore: difficultyScore ?? 0,
          cpc: cpc || 'N/A',
          intent: intent || 'Informational',
          status: status || 'Targeted'
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/seo/keywords/:id
   */
  static async updateKeyword(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      const { id } = req.params;
      const { status, searchVolume, difficulty } = req.body;

      const [result] = await pool.query(
        `UPDATE seo_keywords k
         JOIN seo_projects p ON k.project_id = p.id
         SET k.status = COALESCE(?, k.status),
             k.search_volume = COALESCE(?, k.search_volume),
             k.difficulty = COALESCE(?, k.difficulty)
         WHERE k.id = ? AND p.user_id = ?`,
        [status || null, searchVolume || null, difficulty || null, id, userId]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Keyword not found or unauthorized.' });
      }

      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/seo/keywords/:id
   */
  static async deleteKeyword(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      const { id } = req.params;
      const [result] = await pool.query(
        `DELETE k FROM seo_keywords k
         JOIN seo_projects p ON k.project_id = p.id
         WHERE k.id = ? AND p.user_id = ?`,
        [id, userId]
      );
      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Keyword not found or unauthorized.' });
      }
      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Projects: GET /api/seo/projects & POST /api/seo/projects
   */
  static async listProjects(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const [rows] = await pool.query('SELECT * FROM seo_projects WHERE user_id = ? ORDER BY created_at DESC', [userId]);
      return res.status(200).json({ success: true, projects: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async createProject(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const { name, domain, targetCountry } = req.body;
      const id = 'seop_' + crypto.randomBytes(4).toString('hex');

      await pool.query(
        'INSERT INTO seo_projects (id, user_id, name, domain, target_country) VALUES (?, ?, ?, ?, ?)',
        [id, userId, name || 'SEO Project', domain || 'example.com', targetCountry || 'US']
      );

      return res.status(201).json({ success: true, project: { id, name, domain } });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

