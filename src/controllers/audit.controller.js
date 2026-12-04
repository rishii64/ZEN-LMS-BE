import { Op } from 'sequelize';
import { AuditLog, withTenantContext } from '../models/index.js';
import { parsePagination, paginatedResponse } from '../utils/pagination.js';

function buildAuditWhere(organizationId, query) {
  const whereClause = { organization_id: organizationId };
  const q = String(query.q || query.search || '').trim();
  const action = String(query.action || '').trim();
  const resourceType = String(query.resourceType || '').trim();
  const actorEmail = String(query.actorEmail || '').trim();
  const from = query.from ? new Date(query.from) : null;
  const to = query.to ? new Date(query.to) : null;

  if (action) whereClause.action = { [Op.iLike]: `%${action}%` };
  if (resourceType) whereClause.resource_type = { [Op.iLike]: `%${resourceType}%` };
  if (actorEmail) whereClause.actor_email = { [Op.iLike]: `%${actorEmail}%` };

  if ((from && !Number.isNaN(from.getTime())) || (to && !Number.isNaN(to.getTime()))) {
    whereClause.created_at = {};
    if (from && !Number.isNaN(from.getTime())) whereClause.created_at[Op.gte] = from;
    if (to && !Number.isNaN(to.getTime())) whereClause.created_at[Op.lte] = to;
  }

  if (q) {
    whereClause[Op.or] = [
      { action: { [Op.iLike]: `%${q}%` } },
      { resource_type: { [Op.iLike]: `%${q}%` } },
      { actor_email: { [Op.iLike]: `%${q}%` } }
    ];
  }

  return whereClause;
}

export class AuditController {
  static async listLogs(req, res, next) {
    try {
      const pg = parsePagination(req.query);
      const whereClause = buildAuditWhere(req.organizationId, req.query);
      const data = await withTenantContext(req.organizationId, async (t) => {
        const { count, rows } = await AuditLog.findAndCountAll({
          where: whereClause,
          limit: pg.limit,
          offset: pg.offset,
          order: [['created_at', 'DESC']],
          transaction: t
        });
        return paginatedResponse(rows, count, pg);
      });
      return res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  }

  static async exportLogs(req, res, next) {
    try {
      const format = String(req.query.format || 'csv').toLowerCase();
      const whereClause = buildAuditWhere(req.organizationId, req.query);
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return AuditLog.findAll({
          where: whereClause,
          order: [['created_at', 'DESC']],
          limit: 1000,
          transaction: t
        });
      });

      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.json"');
        return res.status(200).send(JSON.stringify(rows, null, 2));
      }

      const headers = ['created_at', 'action', 'resource_type', 'resource_id', 'actor_email', 'ip_address', 'details'];
      const lines = [
        headers.join(','),
        ...rows.map((r) => {
          const obj = r.toJSON();
          return headers
            .map((h) => {
              const val = h === 'details' ? JSON.stringify(obj[h] || {}) : (obj[h] ?? '');
              return `"${String(val).replace(/"/g, '""')}"`;
            })
            .join(',');
        })
      ];
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
      return res.status(200).send(lines.join('\n'));
    } catch (err) {
      next(err);
    }
  }
}
