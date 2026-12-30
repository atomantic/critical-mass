// @ts-check
/**
 * AI Routes — /api/providers.
 *
 * Owned API-provider management for the admin AI Providers
 * page (formerly mounted from portos-ai-toolkit). OpenAI-compatible API
 * providers use their saved HTTP(S) endpoints. Responses redact provider
 * secrets and updates preserve the stored value when the client echoes the
 * redaction marker.
 */

const { redactSecrets } = require('../gateway/ai-security');
const { asyncRoute } = require('./route-utils');

/**
 * @param {import('./route-utils').RouteRegistrar} app
 * @param {{ providers: ReturnType<typeof import('../ai/provider-store').createProviderStore> }} sharedDeps
 */
module.exports = (app, { providers }) => {
  /** @param {import('express').Response} res @param {unknown} body */
  const sendRedacted = (res, body) => res.json(redactSecrets(body));
  /** @param {import('express').Response} res */
  const providerNotFound = (res) => res.status(404).json({ success: false, error: 'Provider not found' });

  // ── Providers ──────────────────────────────────────────────────────────
  // Static segments are registered before /:id so they are never read as IDs.

  app.get('/api/providers', asyncRoute(async (req, res) => {
    sendRedacted(res, providers.listAsync ? await providers.listAsync() : providers.list());
  }));

  app.put('/api/providers/active', (req, res) => {
    const id = req.body?.id;
    if (!id) return res.status(400).json({ success: false, error: 'Provider ID required' });
    const provider = providers.setActive(id);
    return provider ? sendRedacted(res, provider) : providerNotFound(res);
  });

  app.get('/api/providers/samples', asyncRoute(async (req, res) => {
    sendRedacted(res, { providers: providers.samplesAsync ? await providers.samplesAsync() : providers.samples() });
  }));

  app.post('/api/providers/probe', asyncRoute(async (req, res) => {
    sendRedacted(res, await providers.probe(req.body || {}));
  }));

  app.post('/api/providers', (req, res) => {
    res.status(201);
    sendRedacted(res, providers.create(req.body || {}));
  });

  app.put('/api/providers/:id', (req, res) => {
    const provider = providers.update(req.params.id, req.body || {});
    return provider ? sendRedacted(res, provider) : providerNotFound(res);
  });

  app.delete('/api/providers/:id', (req, res) => {
    if (!providers.remove(req.params.id)) return providerNotFound(res);
    return res.status(204).end();
  });

  app.post('/api/providers/:id/test', asyncRoute(async (req, res) => {
    sendRedacted(res, await providers.test(req.params.id));
  }));

  app.post('/api/providers/:id/refresh-models', asyncRoute(async (req, res) => {
    const result = await providers.refreshModels(req.params.id);
    if ('error' in result) return res.status(502).json({ success: false, error: result.error });
    return sendRedacted(res, result.provider);
  }));
};
