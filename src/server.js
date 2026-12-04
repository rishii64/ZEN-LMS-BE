import http from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { pool } from './db/pool.js';
import { sequelize, testConnection } from './db/sequelize.js';
import { initSocketServer } from './services/socket.service.js';
import { ReminderService } from './services/reminder.service.js';
import { ReportDeliveryService } from './services/reportDelivery.service.js';

await testConnection();

// Ensure idempotent tenant_announcements extension exists on startup
try {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tenant_announcements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      course_id UUID,
      author_membership_id UUID NOT NULL,
      title VARCHAR(220) NOT NULL,
      body TEXT NOT NULL,
      severity VARCHAR(20) NOT NULL DEFAULT 'info',
      is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
      FOREIGN KEY (organization_id, author_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_tenant_announcements_org ON tenant_announcements (organization_id, is_pinned DESC, created_at DESC);
    ALTER TABLE tenant_announcements ENABLE ROW LEVEL SECURITY;
    ALTER TABLE tenant_announcements FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation_policy ON tenant_announcements;
    CREATE POLICY tenant_isolation_policy ON tenant_announcements
      USING (
        current_setting('app.is_platform_admin', true) = 'true'
        OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
      )
      WITH CHECK (
        current_setting('app.is_platform_admin', true) = 'true'
        OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
      );
  `);
} catch (err) {
  logger.warn({ err: err.message }, 'Startup schema extension check warning');
}

const app = createApp();
const server = http.createServer(app);
const io = initSocketServer(server);

let reminderTimer = null;
let initialReminderTimer = null;

server.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Enterprise LMS API listening (Sequelize Postgres ORM + Socket.IO)');
  if (!env.isTest) {
    initialReminderTimer = setTimeout(() => {
      ReminderService.dispatchReminders().catch((err) => logger.warn({ err: err.message }, 'Initial reminder sweep warning'));
      ReportDeliveryService.dispatchDueSchedules().catch((err) => logger.warn({ err: err.message }, 'Initial report delivery warning'));
    }, 15000);
    reminderTimer = setInterval(() => {
      ReminderService.dispatchReminders().catch((err) => logger.warn({ err: err.message }, 'Periodic reminder sweep warning'));
      ReportDeliveryService.dispatchDueSchedules().catch((err) => logger.warn({ err: err.message }, 'Periodic report delivery warning'));
    }, 6 * 3600 * 1000);
  }
});

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down gracefully');
  if (initialReminderTimer) clearTimeout(initialReminderTimer);
  if (reminderTimer) clearInterval(reminderTimer);
  io.close();
  server.close(async () => {
    await sequelize.close();
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
