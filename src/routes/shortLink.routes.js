import express from 'express';
import { env } from '../config/env.js';
import { ForbiddenError, NotFoundError } from '../utils/errors.js';
import { findShortLink } from '../services/shortLink.service.js';
import { readAssetContentForShortLink } from '../services/storage.service.js';

export const shortLinkRouter = express.Router();

shortLinkRouter.get('/:code', async (req, res, next) => {
  try {
    const link = await findShortLink(req.params.code);
    if (!link) {
      throw new NotFoundError('Short link');
    }
    if (link.expires_at && new Date(link.expires_at) < new Date()) {
      throw new ForbiddenError('Short link has expired');
    }

    if (link.target_type === 'course') {
      const target = `${env.APP_BASE_URL}${link.target_path || `/courses/${link.target_id}`}`;
      if (req.query.info === '1') {
        return res.json({ success: true, code: link.code, targetType: 'course', targetUrl: target });
      }
      return res.redirect(302, target);
    }

    const { asset, buffer, redirectUrl } = await readAssetContentForShortLink(link);
    if (redirectUrl) {
      return res.redirect(302, redirectUrl);
    }

    res.setHeader('Content-Type', asset.mime_type);
    res.setHeader('Content-Disposition', `inline; filename="${asset.file_name}"`);
    res.setHeader('Cache-Control', link.target_type === 'logo' ? 'public, max-age=3600' : 'private, max-age=300');
    return res.send(buffer);
  } catch (err) {
    next(err);
  }
});
