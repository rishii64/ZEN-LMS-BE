import express from 'express';
import { SearchController } from '../controllers/search.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveTenant } from '../middleware/tenant.js';

export const searchRouter = express.Router();

searchRouter.get('/platform', requireAuth, SearchController.searchPlatform);
searchRouter.get('/', requireAuth, resolveTenant, SearchController.searchTenant);
