const $ = id => document.getElementById(id);
const els = [
  'status','subStatus','serverBox','modelName','serverName','openPrompt','noBox','refresh',
  'customToggle','customBox','customEndpoint','scanCustom','advancedToggle','advancedBox','diag',
  'promptBox','prompt','send','resultBox','output','metricsBox','tps','ttft'
].reduce((acc, id) => ({ ...acc, [id]: $(id) }), {});

let current = null;
let scanId = 0;
let promptOpen = false;
let advancedOpen = false;

document.addEventListener('DOMContentLoaded', async () => {
  bind();
  await restoreLastServer();
  scan({ quiet: !!current });
});

function bind() {
  els.refresh.onclick = () => scan();
  els.customToggle.onclick = () => toggleSection(els.customBox, els.customToggle, 'Custom endpoint');
  els.advancedToggle.onclick = () => toggleAdvanced();
  els.scanCustom.onclick = () => scan({ custom: els.customEndpoint.value.trim() });
  els.openPrompt.onclick = togglePrompt;
  els.send.onclick = send;
  els.prompt.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  });
}

async function restoreLastServer() {
  const last = await APIClient.loadLastServer();
  if (!last?.baseUrl) {
    setStatus('Scanning common endpoints…', 'info');
    return;
  }
  current = last;
  showServer(last, { stale: true });
  setStatus('Last LLM found', 'ready');
  setSubStatus('Checking for updates…');
}

async function scan(options = {}) {
  const id = ++scanId;
  const custom = String(options.custom || '').trim();
  const quiet = !!options.quiet;

  if (!quiet) resetForScan(custom ? 'Scanning custom endpoint…' : 'Scanning common endpoints…');
  else setSubStatus(custom ? 'Checking custom endpoint…' : 'Quietly rescanning…');

  try {
    const servers = await APIClient.discoverServers(custom || null);
    if (id !== scanId) return;

    if (servers.length) {
      current = servers[0];
      showServer(current);
      setStatus('LLM found', 'ready');
      setSubStatus('');
      els.noBox.classList.add('hidden');
      return;
    }

    current = null;
    hideServerOnly();
    setStatus('No LLM found', 'bad');
    setSubStatus('');
    els.noBox.classList.remove('hidden');
  } catch (error) {
    if (id !== scanId) return;
    current = null;
    hideServerOnly();
    setStatus('Scan error', 'bad');
    setSubStatus(APIClient.sanitizeError(error?.message || String(error)));
    els.noBox.classList.remove('hidden');
  } finally {
    refreshDiagnostics();
  }
}

function resetForScan(message) {
  setStatus(message, 'info');
  setSubStatus('');
  current = null;
  hideServerOnly();
  els.noBox.classList.add('hidden');
}

function showServer(server, options = {}) {
  els.modelName.textContent = server.model || server.modelName || 'unknown';
  els.serverName.textContent = server.endpointLabel || server.endpointHost || APIClient.hostFrom(server.baseUrl) || 'local endpoint';
  els.serverBox.classList.remove('hidden');
  els.noBox.classList.add('hidden');
  if (options.stale) setSubStatus('Showing last found model while scanning.');
}

function hideServerOnly() {
  els.serverBox.classList.add('hidden');
  hidePrompt();
}

function togglePrompt() {
  promptOpen = !promptOpen;
  els.promptBox.classList.toggle('hidden', !promptOpen);
  els.openPrompt.textContent = promptOpen ? 'Hide prompt' : 'Run test prompt';
  if (promptOpen) els.prompt.focus();
}

function hidePrompt() {
  promptOpen = false;
  els.promptBox.classList.add('hidden');
  els.openPrompt.textContent = 'Run test prompt';
}

async function send() {
  const prompt = els.prompt.value.trim();
  if (!prompt || !current || els.send.disabled) return;

  setStatus('Running test prompt…', 'thinking');
  setSubStatus('');
  els.output.textContent = '';
  els.tps.textContent = '—';
  els.ttft.textContent = '—';
  els.resultBox.classList.remove('hidden');
  els.metricsBox.classList.add('hidden');
  els.send.disabled = true;

  try {
    const result = await APIClient.streamCompletion(
      current,
      prompt,
      ttft => { els.ttft.textContent = `${ttft}ms`; },
      token => {
        els.output.textContent += token;
        els.output.scrollTop = els.output.scrollHeight;
      }
    );

    els.tps.textContent = result.metrics.tps ?? '—';
    els.ttft.textContent = result.metrics.ttftMs == null ? '—' : `${result.metrics.ttftMs}ms`;
    els.metricsBox.classList.remove('hidden');
    setStatus('Result shown', 'ready');
  } catch (error) {
    els.output.textContent = APIClient.sanitizeError(error?.message || String(error));
    els.metricsBox.classList.add('hidden');
    setStatus('Run failed', 'bad');
  } finally {
    els.send.disabled = false;
    refreshDiagnostics();
  }
}

function toggleSection(section, button, label) {
  const willShow = section.classList.contains('hidden');
  section.classList.toggle('hidden', !willShow);
  button.textContent = willShow ? `Hide ${label}` : label;
}

async function toggleAdvanced() {
  advancedOpen = !advancedOpen;
  els.advancedBox.classList.toggle('hidden', !advancedOpen);
  els.advancedToggle.textContent = advancedOpen ? 'Hide advanced' : 'Advanced';
  if (advancedOpen) await refreshDiagnostics();
}

async function refreshDiagnostics() {
  if (!advancedOpen) return;
  const [status, sentinelOk, param] = await Promise.all([
    APIClient.getStatus(),
    APIClient.pingSentinel(),
    APIClient.pingParametizer()
  ]);
  const last = status?.lastBridgeEvent;
  const server = current || status?.lastServer;
  const lines = [
    `Version: ${status?.version || '2.1.1'}`,
    `Sentinel bridge: ${sentinelOk ? 'detected' : 'not detected'}`
  ];
  // Detect-first: only surface Parametizer when it is actually present.
  if (param?.present) {
    lines.push('Parametizer: detected');
    if (param.model) lines.push(`Parametizer model: ${param.model}`);
    if (param.vram) lines.push(`Parametizer VRAM: ${formatVram(param.vram)}`);
  }
  lines.push(
    `Server: ${server?.endpointLabel || server?.endpointHost || 'none'}`,
    `Model: ${server?.model || server?.modelName || 'none'}`,
    `Last bridge event: ${last ? `${last.action || 'event'} / ${last.status || 'unknown'}` : 'none'}`
  );
  if (status?.lastBridgeError) lines.push(`Last bridge error: ${status.lastBridgeError}`);
  els.diag.textContent = lines.join('\n');
}

function formatVram(v) {
  if (!v || typeof v !== 'object') return String(v || '');
  const name = v.name ? `${v.name}: ` : '';
  if (v.used_gb != null && v.total_gb != null) return `${name}${v.used_gb} / ${v.total_gb} GB`;
  if (v.total_gb != null) return `${name}${v.total_gb} GB`;
  try { return JSON.stringify(v); } catch { return String(v); }
}

function setStatus(text, mode) {
  els.status.textContent = text;
  els.status.className = `badge ${mode || ''}`.trim();
}

function setSubStatus(text) {
  els.subStatus.textContent = text || '';
  els.subStatus.classList.toggle('hidden', !text);
}
