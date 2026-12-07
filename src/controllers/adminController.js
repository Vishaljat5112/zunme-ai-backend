import crypto from 'crypto';
import { getPool } from '../db/pool.js';
import { AuthService } from '../services/authService.js';

export class AdminController {
  /**
   * GET /api/admin/metrics
   * Returns live dynamic platform telemetry and database counts.
   */
  static async getMetrics(req, res) {
    try {
      const reqStart = performance.now();
      const pool = getPool();

      // 1. Registered user metrics (exclude ephemeral anonymous guest visitor rows)
      const [userRows] = await pool.query(`
        SELECT 
          COUNT(*) as totalUsers,
          SUM(CASE WHEN LOWER(COALESCE(plan_badge, '')) != 'suspended' THEN 1 ELSE 0 END) as activeUsers,
          SUM(CASE WHEN LOWER(COALESCE(plan_badge, '')) = 'suspended' THEN 1 ELSE 0 END) as suspendedUsers,
          SUM(CASE WHEN role IN ('ADMIN', 'SUPER_ADMIN') OR plan_badge IN ('Super Admin', 'Admin') THEN 1 ELSE 0 END) as staffAdmins
        FROM users
        WHERE LOWER(COALESCE(plan_badge, '')) != 'guest'
          AND COALESCE(email, '') NOT LIKE '%@guest.local'
      `);

      // Ephemeral guest sessions count + 30d/60d registration growth
      let guestSessions = 0;
      let usersLast30Days = 0;
      let usersPrev30Days = 0;
      try {
        const [guestRows] = await pool.query(`
          SELECT COUNT(*) AS guestSessions
          FROM users
          WHERE LOWER(COALESCE(plan_badge, '')) = 'guest'
             OR COALESCE(email, '') LIKE '%@guest.local'
        `);
        guestSessions = Number(guestRows[0]?.guestSessions || 0);
      } catch {}

      try {
        const [growthWinRows] = await pool.query(`
          SELECT
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 ELSE 0 END) AS last30,
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 60 DAY)
                      AND created_at < DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 ELSE 0 END) AS prev30
          FROM users
          WHERE LOWER(COALESCE(plan_badge, '')) != 'guest'
            AND COALESCE(email, '') NOT LIKE '%@guest.local'
        `);
        usersLast30Days = Number(growthWinRows[0]?.last30 || 0);
        usersPrev30Days = Number(growthWinRows[0]?.prev30 || 0);
      } catch {}

      // Monthly registered user signups over the last 6 calendar months
      const monthlyGrowth = [];
      try {
        const [monthlyRows] = await pool.query(`
          SELECT
            DATE_FORMAT(created_at, '%Y-%m') AS ym,
            COUNT(*) AS count
          FROM users
          WHERE LOWER(COALESCE(plan_badge, '')) != 'guest'
            AND COALESCE(email, '') NOT LIKE '%@guest.local'
            AND created_at >= DATE_SUB(DATE_FORMAT(NOW(), '%Y-%m-01'), INTERVAL 5 MONTH)
          GROUP BY ym
          ORDER BY ym ASC
        `);
        const countByYm = new Map(
          (monthlyRows || []).map((r) => [String(r.ym), Number(r.count || 0)])
        );
        const now = new Date();
        for (let offset = 5; offset >= 0; offset -= 1) {
          const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
          const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
          const monthLabel = d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
          monthlyGrowth.push({
            ym,
            month: monthLabel,
            count: countByYm.get(ym) || 0
          });
        }
      } catch {}

      // 2. Platform activity metrics
      const [convRows] = await pool.query('SELECT COUNT(*) as totalConversations FROM conversations');
      const [msgRows] = await pool.query('SELECT COUNT(*) as totalMessages FROM messages');
      const [searchRows] = await pool.query('SELECT COUNT(*) as totalSearches FROM search_history');

      // 3. Software integrations
      const [integRows] = await pool.query(`
        SELECT 
          COUNT(*) as totalIntegrations,
          SUM(CASE WHEN integration_status IN ('ACTIVE', 'CONFIGURED') THEN 1 ELSE 0 END) as activeIntegrations
        FROM software_integrations
      `);

      // 4. Audit logs counts (real total + last 24h + failed count across both audit tables)
      let integrationAuditCount = 0;
      let integrationAudit24h = 0;
      try {
        const [auditRows] = await pool.query(`
          SELECT
            COUNT(*) as count,
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) as last24h
          FROM software_integration_audit_logs
        `);
        integrationAuditCount = Number(auditRows[0]?.count || 0);
        integrationAudit24h = Number(auditRows[0]?.last24h || 0);
      } catch {}

      let settingsAuditCount = 0;
      let settingsAudit24h = 0;
      let failedAuditLogsCount = 0;
      try {
        const [sAuditRows] = await pool.query(`
          SELECT
            COUNT(*) as count,
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) as last24h,
            SUM(CASE WHEN UPPER(COALESCE(status, '')) = 'FAILED' THEN 1 ELSE 0 END) as failedCount
          FROM settings_audit_logs
        `);
        settingsAuditCount = Number(sAuditRows[0]?.count || 0);
        settingsAudit24h = Number(sAuditRows[0]?.last24h || 0);
        failedAuditLogsCount = Number(sAuditRows[0]?.failedCount || 0);
      } catch {}

      const auditLogCount = integrationAuditCount + settingsAuditCount;
      const auditLogsLast24h = integrationAudit24h + settingsAudit24h;

      const totalUsers = Number(userRows[0]?.totalUsers || 0);
      const activeUsers = Number(userRows[0]?.activeUsers || 0);
      const suspendedUsers = Number(userRows[0]?.suspendedUsers || 0);
      const staffAdmins = Number(userRows[0]?.staffAdmins || 0);
      const totalConversations = Number(convRows[0]?.totalConversations || 0);
      const totalMessages = Number(msgRows[0]?.totalMessages || 0);
      const totalSearches = Number(searchRows[0]?.totalSearches || 0);
      const totalIntegrations = Number(integRows[0]?.totalIntegrations || 0);
      const activeIntegrations = Number(integRows[0]?.activeIntegrations || 0);

      // 5. Dynamic MRR & active subscriptions strictly from user_subscriptions + pricing_plans
      let estimatedMRR = 0;
      let activePaidSubscriptions = 0;
      let totalActiveSubscriptions = 0;
      let activePaidUsers = 0;
      try {
        const [mrrRows] = await pool.query(`
          SELECT
            COUNT(*) AS totalActiveSubscriptions,
            COUNT(DISTINCT CASE
              WHEN COALESCE(CAST(REPLACE(REPLACE(p.price, '$', ''), ',', '') AS DECIMAL(10,2)), 0) > 0
              THEN us.user_id
              ELSE NULL
            END) AS activePaidUsers,
            SUM(CASE
              WHEN COALESCE(CAST(REPLACE(REPLACE(p.price, '$', ''), ',', '') AS DECIMAL(10,2)), 0) > 0
              THEN 1
              ELSE 0
            END) AS activePaidSubscriptions,
            COALESCE(SUM(CAST(REPLACE(REPLACE(p.price, '$', ''), ',', '') AS DECIMAL(10,2))), 0) AS mrr
          FROM user_subscriptions us
          JOIN pricing_plans p ON us.plan_id = p.id
          WHERE us.status = 'ACTIVE'
        `);
        estimatedMRR = Number(mrrRows[0]?.mrr || 0);
        activePaidSubscriptions = Number(mrrRows[0]?.activePaidSubscriptions || 0);
        totalActiveSubscriptions = Number(mrrRows[0]?.totalActiveSubscriptions || 0);
        activePaidUsers = Number(mrrRows[0]?.activePaidUsers || 0);
      } catch {}

      // 6. Real DB round-trip latency measurement
      let dbConnected = true;
      let dbLatencyMs = 0;
      try {
        const dbStart = performance.now();
        await pool.query('SELECT 1');
        dbLatencyMs = Math.max(1, Math.round(performance.now() - dbStart));
      } catch {
        dbConnected = false;
      }

      const apiLatencyMs = Math.max(1, Math.round(performance.now() - reqStart));
      const userGrowthMomPercent =
        usersPrev30Days > 0
          ? Math.round(((usersLast30Days - usersPrev30Days) / usersPrev30Days) * 1000) / 10
          : null;
      const avgDailySignups = Math.round((usersLast30Days / 30) * 10) / 10;
      const paidConversionRate =
        totalUsers > 0 ? Math.round((activePaidUsers / totalUsers) * 1000) / 10 : 0;

      return res.status(200).json({
        success: true,
        metrics: {
          totalUsers,
          activeUsers,
          suspendedUsers,
          staffAdmins,
          guestSessions,
          usersLast30Days,
          usersPrev30Days,
          userGrowthMomPercent,
          avgDailySignups,
          paidConversionRate,
          monthlyGrowth,
          totalConversations,
          totalMessages,
          totalSearches,
          totalIntegrations,
          activeIntegrations,
          auditLogCount,
          auditLogsLast24h,
          failedAuditLogsCount,
          dbConnected,
          dbLatencyMs,
          apiLatencyMs,
          uptimeSeconds: Math.floor(process.uptime()),
          estimatedMRR,
          activePaidSubscriptions,
          totalActiveSubscriptions
        }
      });
    } catch (err) {
      console.error('[AdminController] getMetrics error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/users
   * Returns list of all registered users from MySQL.
   */
  static async getUsers(req, res) {
    try {
      const pool = getPool();

      const [rows] = await pool.query(`
        SELECT u.id, u.name, u.email, u.plan_badge, u.role, u.created_at,
               COUNT(DISTINCT c.id) as conversationsCount
        FROM users u
        LEFT JOIN conversations c ON c.user_id = u.id
        WHERE LOWER(COALESCE(u.plan_badge, '')) != 'guest'
          AND COALESCE(u.email, '') NOT LIKE '%@guest.local'
        GROUP BY u.id, u.name, u.email, u.plan_badge, u.role, u.created_at
        ORDER BY u.created_at DESC
      `);

      const savedCountByUser = new Map();
      try {
        const [libCounts] = await pool.query(`
          SELECT user_id, COUNT(*) as cnt
          FROM library_items
          GROUP BY user_id
        `);
        for (const row of libCounts) {
          savedCountByUser.set(String(row.user_id), Number(row.cnt || 0));
        }
      } catch {}

      const users = rows.map((u) => {
        const role = AuthService.normalizeRole(u.role);
        const isSuspended = AuthService.isSuspended(u);

        return {
          id: u.id,
          fullName: u.name || 'User',
          email: u.email,
          role,
          status: isSuspended ? 'SUSPENDED' : 'ACTIVE',
          joinedDate: u.created_at
            ? new Date(u.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
            : 'Nov 2026',
          conversationsCount: Number(u.conversationsCount || 0),
          savedItemsCount: savedCountByUser.get(String(u.id)) || 0
        };
      });

      return res.status(200).json({ success: true, users });
    } catch (err) {
      console.error('[AdminController] getUsers error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/admin/users/:id
   * Updates user status or role in MySQL.
   */
  static async updateUserStatus(req, res) {
    try {
      const { id } = req.params;
      const { status, role } = req.body;
      const pool = getPool();

      const [existingRows] = await pool.query('SELECT id, role, plan_badge FROM users WHERE id = ?', [id]);
      if (existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }
      const existingUser = existingRows[0];
      const existingRole = AuthService.normalizeRole(existingUser.role);

      // Only SUPER_ADMIN can assign/change privileged roles or modify a SUPER_ADMIN account
      const actorRole = AuthService.normalizeRole(req.user?.role);
      if ((role !== undefined || existingRole === 'SUPER_ADMIN') && actorRole !== 'SUPER_ADMIN') {
        return res.status(403).json({
          success: false,
          error: 'Only SUPER_ADMIN may modify user roles or Super Admin accounts.'
        });
      }

      const normalizedStatus = status !== undefined ? String(status).trim().toUpperCase() : undefined;
      if (normalizedStatus === 'SUSPENDED' && String(id) === String(req.user?.id)) {
        return res.status(400).json({
          success: false,
          error: 'You cannot suspend your own account.'
        });
      }

      const validRoles = ['USER', 'ADMIN', 'SUPER_ADMIN'];
      const requestedRole = role !== undefined ? String(role).trim().toUpperCase() : undefined;
      if (requestedRole !== undefined && !validRoles.includes(requestedRole)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid role specified.'
        });
      }
      const nextRole = requestedRole || existingRole;

      const isTargetActiveSuperAdmin =
        existingRole === 'SUPER_ADMIN' && !AuthService.isSuspended(existingUser);
      const willDeactivateOrDemoteSuperAdmin =
        normalizedStatus === 'SUSPENDED' || nextRole !== 'SUPER_ADMIN';

      if (isTargetActiveSuperAdmin && willDeactivateOrDemoteSuperAdmin) {
        const [saRows] = await pool.query(
          `SELECT COUNT(*) AS activeSuperAdmins
           FROM users
           WHERE UPPER(role) = 'SUPER_ADMIN'
             AND LOWER(COALESCE(plan_badge, '')) != 'suspended'`
        );
        const activeSuperAdmins = Number(saRows[0]?.activeSuperAdmins || 0);
        if (activeSuperAdmins <= 1) {
          return res.status(400).json({
            success: false,
            error: 'Cannot suspend or demote the last active Super Admin account.'
          });
        }
      }

      let targetBadge = existingUser.plan_badge || 'Pro Member';
      if (normalizedStatus === 'SUSPENDED') {
        targetBadge = 'Suspended';
      } else if (normalizedStatus === 'ACTIVE' && AuthService.isSuspended(existingUser)) {
        if (nextRole === 'SUPER_ADMIN') {
          targetBadge = 'Super Admin';
        } else if (nextRole === 'ADMIN') {
          targetBadge = 'Admin';
        } else {
          targetBadge = 'Pro Member';
        }
      }

      await pool.query('UPDATE users SET plan_badge = ?, role = ? WHERE id = ?', [targetBadge, nextRole, id]);

      // Record audit log entry
      try {
        const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        await pool.query(
          `INSERT INTO software_integration_audit_logs 
           (id, software_id, tenant_id, user_id, event_type, details, ip_address)
           VALUES (?, 'platform-admin', 'default', ?, 'USER_STATUS_CHANGE', ?, ?)`,
          [
            logId,
            req.user?.email || 'admin@zunme.ai',
            JSON.stringify({ targetUserId: id, newStatus: status, newBadge: targetBadge }),
            req.ip || '127.0.0.1'
          ]
        );
      } catch {}

      return res.status(200).json({
        success: true,
        message: `User ${id} status successfully updated to ${status || targetBadge}.`
      });
    } catch (err) {
      console.error('[AdminController] updateUserStatus error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/audit-logs
   * Returns live dynamic audit trails from database.
   */
  static async getAuditLogs(req, res) {
    try {
      const pool = getPool();

      const [rows] = await pool.query(`
        SELECT id, software_id, user_id, event_type, details, ip_address, created_at
        FROM software_integration_audit_logs
        ORDER BY created_at DESC
        LIMIT 50
      `);

      let settingsRows = [];
      try {
        const [sRows] = await pool.query(`
          SELECT id, actor, role, action, resource, ip_address, status, created_at
          FROM settings_audit_logs
          ORDER BY created_at DESC
          LIMIT 50
        `);
        settingsRows = sRows || [];
      } catch {}

      const dbLogs = (rows || []).map((r) => ({
        id: r.id,
        actor: r.user_id || 'admin',
        role: (r.user_id && r.user_id.includes('superadmin')) ? 'SUPER_ADMIN' : 'ADMIN',
        action: r.event_type || 'SYSTEM_ACTION',
        resource: r.software_id || 'Platform Core',
        ipAddress: r.ip_address || '127.0.0.1',
        timestamp: r.created_at || new Date().toISOString(),
        status: 'SUCCESS'
      }));

      const settLogs = settingsRows.map((s) => ({
        id: s.id,
        actor: s.actor || 'SuperAdmin',
        role: s.role || 'SUPER_ADMIN',
        action: s.action || 'SETTINGS_UPDATE',
        resource: s.resource || 'platform_settings',
        ipAddress: s.ip_address || '127.0.0.1',
        timestamp: s.created_at || new Date().toISOString(),
        status: s.status || 'SUCCESS'
      }));

      const combined = [...settLogs, ...dbLogs]
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
        .slice(0, 50);

      return res.status(200).json({ success: true, auditLogs: combined });
    } catch (err) {
      console.error('[AdminController] getAuditLogs error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

