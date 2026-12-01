import crypto from 'node:crypto';
import { ShortLink, withPlatformContext } from '../models/index.js';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function generateShortCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return out;
}

export async function createShortLink({
  organizationId = null,
  targetType,
  targetId = null,
  assetId = null,
  targetPath = null,
  isPublic = false,
  ttlSeconds = null,
  createdBy = null,
  preferredCode = null
}) {
  const expiresAt = ttlSeconds ? new Date(Date.now() + Number(ttlSeconds) * 1000) : null;

  return withPlatformContext(async (t) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = attempt === 0 && preferredCode ? preferredCode : generateShortCode(8);
      const existing = await ShortLink.findByPk(code, { transaction: t });
      if (existing) continue;

      const row = await ShortLink.create(
        {
          code,
          organization_id: organizationId,
          target_type: targetType,
          target_id: targetId,
          asset_id: assetId,
          target_path: targetPath,
          is_public: Boolean(isPublic),
          expires_at: expiresAt,
          created_by: createdBy
        },
        { transaction: t }
      );
      return {
        record: row,
        code: row.code,
        shortUrl: `/api/v1/s/${row.code}`
      };
    }
    throw new Error('Failed to allocate unique short URL code');
  });
}

export async function findShortLink(code) {
  return withPlatformContext(async (t) => {
    return ShortLink.findByPk(code, { transaction: t });
  });
}
