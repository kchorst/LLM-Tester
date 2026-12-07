const APIClient = {
  SENTINEL_ID: 'iifaaepbhbndbgjegphijdhebeiaoiai',
  STORAGE_LAST_SERVER: 'lastServer',
  PARAMETIZER_BASE: 'http://127.0.0.1:9820',
  PORTS: [11434, 1234, 8080, 8081, 8082, 3000, 7860],

  // Detect LLM Parametizer via its localhost IPC status probe. Returns safe
  // metadata only (model / VRAM); never raw prompts or paths.
  async pingParametizer() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    try {
      const res = await fetch(`${this.PARAMETIZER_BASE}/ipc/status`, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) return { present: false };
      const data = await res.json().catch(() => ({}));
      return {
        present: true,
        model: String(data.model || '').slice(0, 120) || null,
        engine: String(data.engine || '').slice(0, 60) || null,
        vram: data.vram || null,
        lastSeenAt: Date.now()
      };
    } catch {
      return { present: false };
    } finally {
      clearTimeout(timer);
    }
  },

  // Best-effort push of safe run metrics into Parametizer (completes the
  // three-way loop). Silent on failure — Parametizer may not be running.
  async reportMetricsToParametizer(metrics) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    try {
      const res = await fetch(`${this.PARAMETIZER_BASE}/ipc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timestamp: Date.now(), data: { action: 'report_metrics', metrics } }),
        signal: ctrl.signal
      });
      if (!res.ok) return false;
      const response = await res.json();
      return response?.ok === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  },

  commonTargets() {
    const hosts = ['localhost', '127.0.0.1'];
    return hosts.flatMap(host => this.PORTS.map(port => `http://${host}:${port}`));
  },

  async discoverServers(custom) {
    const targets = custom ? [custom] : this.commonTargets();
    const results = await Promise.allSettled(targets.map(base => this.probe(base)));
    return results
      .filter(result => result.status === 'fulfilled' && result.value?.online)
      .map(result => result.value);
  },

  async probe(baseUrl) {
    const base = this.norm(baseUrl);
    if (!base) return { online: false, baseUrl: '', models: [] };

    const endpoints = [
      { path: '/v1/models', kind: 'openai', provider: 'OpenAI-compatible' },
      { path: '/api/tags', kind: 'ollama', provider: 'Ollama' }
    ];

    for (const endpoint of endpoints) {
      try {
        const data = await this.fetchJson(`${base}${endpoint.path}`, 900);
        const models = this.modelsFrom(data, endpoint.path);
        if (models.length) {
          const server = {
            online: true,
            baseUrl: base,
            endpointHost: this.hostFrom(base),
            endpointLabel: this.hostFrom(base),
            models,
            model: models[0],
            kind: endpoint.kind,
            provider: endpoint.provider,
            lastSeenAt: Date.now()
          };
          await this.saveLastServer(server);
          return server;
        }
      } catch {
        // Keep probing other common local APIs quietly.
      }
    }

    return { online: false, baseUrl: base, models: [] };
  },

  async fetchJson(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  },

  modelsFrom(data, endpointPath) {
    if (endpointPath === '/v1/models' && Array.isArray(data?.data)) {
      return data.data.map(model => model?.id || model?.name).filter(Boolean);
    }
    if (endpointPath === '/api/tags' && Array.isArray(data?.models)) {
      return data.models.map(model => model?.name || model?.model).filter(Boolean);
    }
    return [];
  },

  async loadLastServer() {
    return new Promise(resolve => {
      chrome.storage.local.get([this.STORAGE_LAST_SERVER], data => {
        resolve(data?.[this.STORAGE_LAST_SERVER] || null);
      });
    });
  },

  async saveLastServer(server) {
    const safe = this.safeServer(server);
    await chrome.storage.local.set({ [this.STORAGE_LAST_SERVER]: safe });
    return safe;
  },

  safeServer(server) {
    const baseUrl = this.norm(server?.baseUrl || '');
    const endpointHost = this.hostFrom(baseUrl);
    return {
      baseUrl,
      endpointHost,
      endpointLabel: endpointHost || 'local endpoint',
      models: Array.isArray(server?.models) ? server.models.slice(0, 20).map(String) : [],
      model: String(server?.model || server?.modelName || 'unknown').slice(0, 120),
      kind: String(server?.kind || '').slice(0, 40),
      provider: String(server?.provider || server?.backend || server?.kind || '').slice(0, 80),
      lastSeenAt: Number(server?.lastSeenAt || Date.now())
    };
  },

  async streamCompletion(server, prompt, onFirst, onToken) {
    const safeServer = this.safeServer(server);
    const start = performance.now();
    let firstAt = 0;
    let text = '';
    let totalTokens = 0;

    try {
      const messages = [{ role: 'user', content: prompt }];
      const isOllama = safeServer.kind === 'ollama';
      const url = isOllama ? `${safeServer.baseUrl}/api/chat` : `${safeServer.baseUrl}/v1/chat/completions`;
      const body = isOllama
        ? { model: safeServer.model, messages, stream: true }
        : { model: safeServer.model, messages, stream: true };

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      if (!res.ok || !res.body) throw new Error(`Server returned ${res.status}`);

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstAt) {
          firstAt = performance.now();
          onFirst?.(Math.round(firstAt - start));
        }

        buffer += dec.decode(value, { stream: true });
        const parsed = this.extractFromBuffer(buffer, safeServer.kind);
        buffer = parsed.remainder;

        for (const piece of parsed.pieces) {
          text += piece;
          const estimated = this.estimateTokens(piece);
          totalTokens += estimated;
          onToken?.(piece);
        }
      }

      const tail = this.extractFromBuffer(buffer, safeServer.kind, true);
      for (const piece of tail.pieces) {
        text += piece;
        const estimated = this.estimateTokens(piece);
        totalTokens += estimated;
        onToken?.(piece);
      }

      if (!text.trim()) throw new Error('Server returned an empty response');

      const durationMs = Math.max(1, Math.round(performance.now() - start));
      const ttftMs = firstAt ? Math.round(firstAt - start) : null;
      const tps = Number((totalTokens / Math.max(0.001, durationMs / 1000)).toFixed(2));
      const metrics = {
        source: 'LLM Tester',
        timestamp: Date.now(),
        endpointHost: safeServer.endpointHost,
        endpointLabel: safeServer.endpointLabel,
        modelName: safeServer.model,
        provider: safeServer.provider,
        backend: safeServer.kind,
        ttftMs,
        tps,
        totalTokens,
        durationMs,
        status: 'success'
      };

      await this.recordRunComplete(metrics);
      return { text, metrics };
    } catch (error) {
      const durationMs = Math.max(1, Math.round(performance.now() - start));
      const metrics = {
        source: 'LLM Tester',
        timestamp: Date.now(),
        endpointHost: safeServer.endpointHost,
        endpointLabel: safeServer.endpointLabel,
        modelName: safeServer.model,
        provider: safeServer.provider,
        backend: safeServer.kind,
        ttftMs: firstAt ? Math.round(firstAt - start) : null,
        tps: null,
        totalTokens,
        durationMs,
        status: 'failure',
        sanitizedError: this.sanitizeError(error?.message || String(error))
      };
      await this.recordRunComplete(metrics);
      throw new Error(metrics.sanitizedError);
    }
  },

  extractFromBuffer(buffer, kind, flush = false) {
    const pieces = [];
    const lines = buffer.split(/\r?\n/);
    const remainder = flush ? '' : lines.pop() || '';

    for (const line of lines) {
      const value = this.extractLine(line, kind);
      if (value) pieces.push(value);
    }

    if (flush && remainder) {
      const value = this.extractLine(remainder, kind);
      if (value) pieces.push(value);
    }

    return { pieces, remainder };
  },

  extractLine(line, kind) {
    let raw = String(line || '').trim();
    if (!raw) return '';
    if (raw.startsWith('data:')) raw = raw.slice(5).trim();
    if (!raw || raw === '[DONE]') return '';

    try {
      const json = JSON.parse(raw);
      if (kind === 'ollama') return json?.message?.content || json?.response || '';
      return json?.choices?.[0]?.delta?.content || json?.choices?.[0]?.message?.content || '';
    } catch {
      return '';
    }
  },

  estimateTokens(text) {
    return Math.max(1, Math.round(String(text || '').length / 4));
  },

  async recordRunComplete(metrics) {
    await chrome.storage.local.set({ lastMetrics: metrics });
    // Forward to Parametizer (best-effort, local-only) to complete the loop.
    this.reportMetricsToParametizer(metrics);
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ action: 'LLM_TESTER_RUN_COMPLETE', payload: metrics }, response => {
          resolve({ ok: !chrome.runtime.lastError && !!response?.ok, response });
        });
      } catch {
        resolve({ ok: false });
      }
    });
  },

  async getStatus() {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ action: 'GET_STATUS' }, response => {
          resolve(response || { ok: false });
        });
      } catch {
        resolve({ ok: false });
      }
    });
  },

  async pingSentinel() {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ action: 'PING_SENTINEL' }, response => {
          resolve(!!response?.ok);
        });
      } catch {
        resolve(false);
      }
    });
  },

  sanitizeError(value) {
    return String(value || 'Unknown error')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
      .replace(/[A-Za-z0-9_\-.]{24,}/g, '[redacted]')
      .replace(/file:\/\/[^\s]+/gi, '[local-path]')
      .replace(/[A-Za-z]:\\[^\s]+/g, '[local-path]')
      .replace(/\/Users\/[^\s]+/g, '[local-path]')
      .slice(0, 160)
      .trim();
  },

  hostFrom(value) {
    try {
      return new URL(value).host;
    } catch {
      return String(value || '').replace(/^https?:\/\//, '').split('/')[0];
    }
  },

  norm(value) {
    const raw = String(value || '').trim().replace(/\/$/, '');
    if (!raw) return '';
    try {
      const url = new URL(raw);
      if (!/^https?:$/.test(url.protocol)) return '';
      return `${url.protocol}//${url.host}`;
    } catch {
      return raw.startsWith('localhost') || raw.startsWith('127.0.0.1') ? `http://${raw}` : raw;
    }
  }
};
