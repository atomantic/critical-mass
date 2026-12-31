// @ts-check
/**
 * AI provider store — data/providers.json.
 *
 * Owns provider records, selection, connectivity checks and chat requests.
 * OpenAI-compatible API providers use their saved HTTP(S) endpoints. Legacy
 * CLI records already in the file are still listed so they can be deleted.
 *
 * File shape (kept compatible with the former portos-ai-toolkit store):
 *   { "activeProvider": "<id>" | null, "providers": { "<id>": Provider } }
 */

const fs = require('fs');
const path = require('path');
const { atomicWriteSync } = require('../storage/durable-write');
const { jsonReadError } = require('../storage/json-diagnostics');
const { httpError } = require('../routes/route-utils');
const { AiEndpointError, REDACTED, createProviderFetch, restoreRedactedValues, scrubSecretText, validateProvider } = require('../gateway/ai-security');

const DEFAULT_SAMPLES_FILE = path.join(__dirname, 'providers.sample.json');
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL_FIELDS = ['defaultModel'];
const API_PROVIDER_FIELDS = ['type', 'name', 'endpoint', 'apiKey', 'models', ...MODEL_FIELDS, 'timeout', 'enabled'];
const DEFAULT_TIMEOUT_MS = 300000;
const PROBE_TIMEOUT_MS = 15000;
const PROVIDERS_FILE = 'providers.json';

const parseProviders = (content) => {
  const data = JSON.parse(content);
  return { activeProvider: data?.activeProvider ?? null, providers: data?.providers && typeof data.providers === 'object' ? data.providers : {} };
};
const emptyProviders = () => ({ activeProvider: null, providers: {} });
// Local servers (Ollama, LM Studio) run without a key; anything else needs one.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const isLoopbackEndpoint = (endpoint) => {
  if (typeof endpoint !== 'string') return false;
  try { return LOOPBACK_HOSTS.has(new URL(endpoint).hostname); } catch { return false; }
};
const isEnabledApi = (provider) => Boolean(provider?.enabled) && provider.type === 'api';
// A keyless remote endpoint would fail every call, so it is not usable.
const isUsable = (provider) => Boolean(provider.apiKey) || isLoopbackEndpoint(provider.endpoint);
/**
 * The default to select when the current one cannot serve: a usable enabled API
 * provider, then any enabled one, then a disabled API one. Never a CLI record.
 * @param {Record<string, any>} providers
 * @returns {string | null} lookup key (older records may omit or disagree on `id`)
 */
const pickPreferredActive = (providers) => {
  const api = Object.entries(providers).filter(([, provider]) => provider?.type === 'api');
  const enabled = api.filter(([, provider]) => provider.enabled);
  return (enabled.find(([, provider]) => isUsable(provider)) ?? enabled[0] ?? api[0])?.[0] ?? null;
};
const parseHttpUrl = (endpoint) => {
  if (typeof endpoint !== 'string') return null;
  try {
    const parsed = new URL(endpoint);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch { return null; }
};

/**
 * @typedef {{ provider: any, model: string | null | undefined, messages: object[], signal?: AbortSignal }} ChatRequest
 * @typedef {{ ok: true, status: number, content: string, error: null }
 *   | { ok: false, status: number | null, content: null, error: string, kind: 'config' | 'http' | 'endpoint' | 'request' }} ChatResult
 */

/**
 * Validate and normalize the client-editable provider fields. Unknown keys are
 * dropped; absent keys stay absent so an update keeps the stored value.
 * @param {Record<string, any>} body
 * @returns {Record<string, any>}
 */
const pickProviderFields = (body) => {
  /** @type {Record<string, any>} */
  const fields = {};
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) throw httpError(400, 'Name must be 1-100 characters');
    fields.name = body.name.trim();
  }
  if (body.type !== undefined) fields.type = body.type;
  if (body.endpoint !== undefined) {
    if (typeof body.endpoint !== 'string') throw httpError(400, 'Provider endpoint must be a valid URL');
    fields.endpoint = body.endpoint.trim().replace(/\/+$/, '');
  }
  if (body.apiKey !== undefined) {
    if (body.apiKey !== null && typeof body.apiKey !== 'string') throw httpError(400, 'API key must be a string');
    fields.apiKey = body.apiKey || '';
  }
  if (body.models !== undefined) {
    if (!Array.isArray(body.models) || body.models.some((model) => typeof model !== 'string')) throw httpError(400, 'Models must be a list of strings');
    fields.models = [...new Set(body.models.map((model) => model.trim()).filter(Boolean))];
  }
  for (const field of MODEL_FIELDS) {
    if (body[field] === undefined) continue;
    if (body[field] !== null && typeof body[field] !== 'string') throw httpError(400, `${field} must be a string`);
    fields[field] = body[field]?.trim() || null;
  }
  if (body.timeout !== undefined) {
    if (!Number.isInteger(body.timeout) || body.timeout < 1000 || body.timeout > 600000) throw httpError(400, 'Timeout must be between 1 s and 10 min (1000-600000 ms)');
    fields.timeout = body.timeout;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw httpError(400, 'Enabled must be true or false');
    fields.enabled = body.enabled;
  }
  return fields;
};

/**
 * @param {{ dataDir: string, fetchImpl?: typeof fetch, samplesFile?: string }} options
 */
const createProviderStore = ({ dataDir, fetchImpl, samplesFile = DEFAULT_SAMPLES_FILE }) => {
  const providersPath = path.join(dataDir, PROVIDERS_FILE);
  const fetchProvider = createProviderFetch(fetchImpl);

  /** @type {{signature: string, data: {activeProvider: string | null, providers: Record<string, any>}} | null} */
  let providersCache = null;
  /** @type {{signature: string, samples: any[]} | null} */
  let samplesCache = null;

  // Mutations use synchronous reads and writes so their read-modify-write
  // steps never interleave. A corrupt file throws to protect saved providers.
  const load = () => {
    try {
      return parseProviders(fs.readFileSync(providersPath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return emptyProviders();
      throw jsonReadError(error, PROVIDERS_FILE);
    }
  };
  const loadAsync = async () => {
    let stat;
    try {
      stat = await fs.promises.stat(providersPath);
    } catch (error) {
      providersCache = null;
      if (error.code === 'ENOENT') return emptyProviders();
      throw jsonReadError(error, PROVIDERS_FILE);
    }
    const signature = `${stat.size}:${stat.mtimeMs}`;
    if (providersCache?.signature === signature) return providersCache.data;
    try {
      const data = parseProviders(await fs.promises.readFile(providersPath, 'utf8'));
      providersCache = { signature, data };
      return data;
    } catch (error) {
      providersCache = null;
      if (error.code === 'ENOENT') return emptyProviders();
      throw jsonReadError(error, PROVIDERS_FILE);
    }
  };
  const save = (data) => {
    providersCache = null;
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteSync(providersPath, JSON.stringify(data, null, 2));
  };
  /** @returns {any} */
  const find = (data, id) => (typeof id === 'string' && Object.hasOwn(data.providers, id) ? data.providers[id] : null);

  const readSamples = () => {
    const parsed = JSON.parse(fs.readFileSync(samplesFile, 'utf8'));
    return Object.values(parsed.providers || {});
  };
  const readSamplesAsync = async () => {
    try {
      const stat = await fs.promises.stat(samplesFile);
      const signature = `${stat.size}:${stat.mtimeMs}`;
      if (samplesCache?.signature === signature) return samplesCache.samples;
      const parsed = JSON.parse(await fs.promises.readFile(samplesFile, 'utf8'));
      const samples = Object.values(parsed.providers || {});
      samplesCache = { signature, samples };
      return samples;
    } catch (error) {
      samplesCache = null;
      throw error;
    }
  };

  const formatList = (data, { withStoredIds = false } = {}) => {
    const providers = withStoredIds
      // Older records may omit their ID or disagree with their lookup key.
      ? Object.entries(data.providers).map(([id, provider]) => ({ ...provider, id }))
      : Object.values(data.providers);
    return { activeProvider: data.activeProvider, providers };
  };

  /** A provider that may be contacted, or a 4xx naming why not. */
  const requireUsable = (id) => {
    const provider = find(load(), id);
    if (!provider) throw httpError(404, 'Provider not found');
    const error = validateProvider(provider);
    if (error) throw httpError(400, error);
    return provider;
  };

  const authHeaders = (provider) => (provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {});

  /** @param {ChatRequest} request */
  const requestChat = ({ provider, model, messages, signal }) => fetchProvider(`${provider.endpoint}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(provider) },
    signal,
    body: JSON.stringify({ model, messages, stream: false }),
  });

  /** @param {Response} response */
  const readChatError = async (response, provider) => scrubSecretText(await response.text(), [provider.apiKey]);

  // Drop model IDs containing the configured key (failing closed on any non-empty
  // actual/trimmed key substring, including short keys below scrubSecretText's
  // 4-char literal threshold) or recognizable secret tokens.
  const isSecretBearingModelId = (model, apiKey) => {
    if (typeof model !== 'string') return false;
    if (model.includes(REDACTED)) return true;
    const rawKey = typeof apiKey === 'string' ? apiKey : '';
    const trimmedKey = rawKey.trim();
    if ((rawKey && model.includes(rawKey)) || (trimmedKey && model.includes(trimmedKey))) return true;
    return scrubSecretText(model, [rawKey, trimmedKey]) !== model;
  };

  const fetchModels = async (provider) => {
    const response = await fetchProvider(`${provider.endpoint}/models`, {
      headers: authHeaders(provider),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`API not reachable: HTTP ${response.status}`);
    }
    const body = await response.json().catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw error; // Transport/byte-limit failures must fail the probe.
    });
    // OpenAI: { data: [{ id }] }; some servers: { models: ["name"] | [{ name }] }.
    const entries = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
    return entries
      .map((entry) => (typeof entry === 'string' ? entry : entry?.id || entry?.name || entry?.model))
      .filter((model) => typeof model === 'string' && model && !isSecretBearingModelId(model, provider.apiKey));
  };

  const pickActiveProvider = (data) => {
    const active = find(data, data.activeProvider);
    const provider = isEnabledApi(active) ? active : find(data, pickPreferredActive(data.providers));
    if (!isEnabledApi(provider)) return null;
    const error = validateProvider(provider);
    if (error) throw new Error(error);
    return provider;
  };

  return {
    list(options = {}) {
      return formatList(load(), options);
    },

    async listAsync(options = {}) {
      return formatList(await loadAsync(), options);
    },

    get(id) {
      return find(load(), id);
    },

    /** Resolve the preferred enabled API provider without blocking the poll loop. */
    async resolveActive(signal) {
      let data;
      try {
        data = parseProviders(await fs.promises.readFile(providersPath, { encoding: 'utf8', signal }));
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code === 'ENOENT') return null;
        throw jsonReadError(error, PROVIDERS_FILE);
      }
      signal?.throwIfAborted();
      return pickActiveProvider(data);
    },

    /** Synchronously resolve the preferred enabled API provider for status checks. */
    resolveActiveSync() {
      return pickActiveProvider(load());
    },

    /**
     * @param {ChatRequest & { timeoutMs?: number, readErrorBody?: boolean }} request
     * @returns {Promise<ChatResult>}
     */
    async chat({ provider, model, messages, timeoutMs = DEFAULT_TIMEOUT_MS, signal, readErrorBody = true }) {
      const configError = provider ? validateProvider(provider) : 'No enabled API provider is configured';
      if (configError) return { ok: false, status: null, content: null, error: configError, kind: 'config' };

      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      let status = null;
      try {
        const response = await requestChat({ provider, model, messages, signal: requestSignal });
        status = response.status;
        if (!response.ok) {
          let error = '';
          if (readErrorBody) error = await readChatError(response, provider).catch(() => '');
          else await response.body?.cancel();
          return { ok: false, status, content: null, error, kind: 'http' };
        }
        const body = await response.json();
        requestSignal.throwIfAborted();
        const content = body?.choices?.[0]?.message?.content;
        return { ok: true, status, content: typeof content === 'string' ? content : '', error: null };
      } catch (error) {
        return {
          ok: false, status, content: null,
          error: scrubSecretText(error?.message, [provider.apiKey]),
          kind: error instanceof AiEndpointError ? 'endpoint' : 'request',
        };
      }
    },

    setActive(id) {
      const data = load();
      const provider = find(data, id);
      if (!provider) return null;
      const error = validateProvider(provider) ?? (provider.enabled ? null : 'Enable the provider before making it the default');
      if (error) throw httpError(400, error);
      data.activeProvider = id;
      save(data);
      return provider;
    },

    /** Valid built-in API samples the operator has yet to add. */
    samples() {
      const existing = load().providers;
      return readSamples().filter((sample) => !Object.hasOwn(existing, sample.id) && !validateProvider(sample));
    },

    async samplesAsync() {
      const [data, samples] = await Promise.all([loadAsync(), readSamplesAsync()]);
      return samples.filter((sample) => !Object.hasOwn(data.providers, sample.id) && !validateProvider(sample));
    },

    create(body) {
      const data = load();
      if (typeof body.name !== 'string' || !body.name.trim()) throw httpError(400, 'Name must be 1-100 characters');
      const id = body.id ?? body.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (typeof id !== 'string' || !PROVIDER_ID.test(id)) throw httpError(400, 'Provider ID must be 1-64 letters, digits, dots, dashes or underscores');
      if (Object.hasOwn(data.providers, id)) throw httpError(409, 'Provider with this ID already exists');
      // A sample echoed back from the redacted samples list keeps its own key.
      const sample = readSamples().find((entry) => entry.id === id) || {};
      const provider = {
        id,
        type: 'api',
        endpoint: null,
        apiKey: '',
        models: [],
        defaultModel: null,
        timeout: DEFAULT_TIMEOUT_MS,
        enabled: true,
        ...pickProviderFields(restoreRedactedValues(body, sample)),
      };
      const error = validateProvider(provider);
      if (error) throw httpError(400, error);
      data.providers[id] = provider;
      const active = find(data, data.activeProvider);
      if (!isEnabledApi(active) && isEnabledApi(provider)) data.activeProvider = id;
      else if (!active) data.activeProvider = pickPreferredActive(data.providers);
      save(data);
      return provider;
    },

    update(id, body) {
      const data = load();
      const existing = find(data, id);
      if (!existing) return null;
      // Preserve stored API settings verbatim and discard legacy CLI fields.
      const storedFields = Object.fromEntries(Object.entries(existing).filter(([key]) => API_PROVIDER_FIELDS.includes(key)));
      /** @type {Record<string, any>} */
      const provider = { ...storedFields, ...pickProviderFields(restoreRedactedValues(body, existing)), id };
      const error = validateProvider(provider);
      if (error) throw httpError(400, error);
      const existingUrl = parseHttpUrl(existing.endpoint);
      const nextUrl = parseHttpUrl(provider.endpoint);
      // An endpoint that cannot be parsed has no known origin, so its key may not move either.
      if (existing.apiKey && (!existingUrl || !nextUrl || existingUrl.origin !== nextUrl.origin)) {
        const hasExplicitApiKey = body.apiKey !== undefined && body.apiKey !== REDACTED;
        if (!hasExplicitApiKey) {
          throw httpError(400, 'Changing the provider endpoint origin requires providing a new API key or clearing it');
        }
      }
      data.providers[id] = provider;
      // Disabling the default, or enabling one while the default cannot serve, moves it.
      if ((data.activeProvider === id || isEnabledApi(provider)) && !isEnabledApi(find(data, data.activeProvider))) {
        data.activeProvider = pickPreferredActive(data.providers);
      }
      save(data);
      return provider;
    },

    remove(id) {
      const data = load();
      if (!find(data, id)) return false;
      delete data.providers[id];
      if (data.activeProvider === id) data.activeProvider = pickPreferredActive(data.providers);
      save(data);
      return true;
    },

    /**
     * Stateless connectivity and model discovery check for unsaved or edited provider settings.
     * Never writes to providers.json. Preserves the stored key when providerId is given and the
     * endpoint origin is unchanged.
     * @param {{ endpoint?: unknown, apiKey?: unknown, providerId?: unknown }} [body]
     */
    async probe(body = {}) {
      if (typeof body.endpoint !== 'string') throw httpError(400, 'Provider endpoint must be a valid URL');
      if (body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== 'string') {
        throw httpError(400, 'API key must be a string');
      }
      const endpoint = body.endpoint.trim().replace(/\/+$/, '');
      let existing = null;
      if (body.providerId !== undefined && body.providerId !== null && body.providerId !== '') {
        existing = find(load(), body.providerId);
        if (!existing) throw httpError(404, 'Provider not found');
      }

      const hasExplicitApiKey = body.apiKey !== undefined && body.apiKey !== REDACTED;
      let apiKey = hasExplicitApiKey ? (body.apiKey || '') : '';
      if (existing) {
        const existingUrl = parseHttpUrl(existing.endpoint);
        const nextUrl = parseHttpUrl(endpoint);
        const sameOrigin = Boolean(existingUrl && nextUrl && existingUrl.origin === nextUrl.origin);
        if (existing.apiKey && !sameOrigin && !hasExplicitApiKey) {
          throw httpError(400, 'Changing the provider endpoint origin requires providing a new API key or clearing it');
        }
        if (!hasExplicitApiKey && sameOrigin) {
          apiKey = existing.apiKey || '';
        }
      }

      const candidate = { type: 'api', endpoint, apiKey };
      const error = validateProvider(candidate);
      if (error) throw httpError(400, error);

      return fetchModels(candidate)
        .then((models) => ({ success: true, endpoint: candidate.endpoint, models, error: null }))
        .catch((err) => ({
          success: false,
          endpoint: candidate.endpoint,
          models: [],
          error: scrubSecretText(err.message, [candidate.apiKey]),
        }));
    },

    /** Contact `${endpoint}/models`; failures are reported, not thrown. */
    async test(id) {
      const provider = requireUsable(id);
      return fetchModels(provider)
        .then((models) => ({ success: true, endpoint: provider.endpoint, models }))
        .catch((error) => ({ success: false, error: scrubSecretText(error.message, [provider.apiKey]) }));
    },

    /**
     * Replace the stored model list with the provider's own. An upstream
     * failure is returned as { error } so its reason reaches the operator.
     * @returns {Promise<{ provider: any } | { error: string }>}
     */
    async refreshModels(id) {
      const provider = requireUsable(id);
      const result = await fetchModels(provider).then((models) => ({ models }), (error) => ({ error: error.message }));
      if ('error' in result) return { error: `Model refresh failed: ${scrubSecretText(result.error, [provider.apiKey])}` };
      if (result.models.length === 0) return { error: 'Model refresh failed: the provider listed no models' };
      // Re-read after the network wait so a concurrent edit is not overwritten.
      const data = load();
      const current = find(data, id);
      if (!current) throw httpError(404, 'Provider not found');
      data.providers[id] = { ...current, models: result.models };
      save(data);
      return { provider: data.providers[id] };
    },
  };
};

module.exports = { createProviderStore };
