import { PI_SESSION_AFFINITY_COMPAT, PI_SESSION_AFFINITY_HEADER } from "./client-setup.js";

export const clientConfigHtml = `<section aria-labelledby="client-config-heading">
  <h2 id="client-config-heading">Client configuration editor</h2>
  <p>Open a configuration file from the machine running the client. Edit it here, then save and download a copy to install on that machine.</p>
  <p class="muted">Files and edits stay in this tab. This editor checks JSON syntax and accepts other UTF-8 text files up to 1 MiB.</p>
  <label for="client-config-file">Open configuration file</label>
  <input type="file" id="client-config-file">
  <div id="client-config-document" hidden>
    <label for="client-config-text" id="client-config-label">File contents</label>
    <textarea id="client-config-text" rows="17" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off"></textarea>
    <div id="client-config-pi" hidden class="filter-controls">
      <label for="client-config-provider">Pi provider</label>
      <select id="client-config-provider"></select>
      <button type="button" id="client-config-affinity">Apply Pi session affinity</button>
    </div>
    <button type="button" id="client-config-save">Save edits</button>
    <button type="button" id="client-config-download" disabled>Download saved file</button>
    <button type="button" id="client-config-close">Close file</button>
  </div>
  <p id="client-config-status" role="status" aria-live="polite"></p>
  <details><summary>Session affinity on other clients</summary>
    <p>For clients such as Pueblo Agent, enable this only if the client can send a stable UUID for each chat. Send <code>X-M365-Session-Affinity: 1</code> and that chat’s UUID in <code>X-Session-Id</code> on each request. Give every new chat its own UUID and use the same application key throughout the chat.</p>
    <p>The Pi preset configures Pi to emit these headers for the selected provider. A client that already sends <code>X-Conversation-Id</code> or <code>conversation_id</code> must switch to the session headers before opting in.</p>
  </details>
</section>`;

export const clientConfigStyles = `
#client-config-text {
  box-sizing:border-box; width:100%; min-height:16rem; resize:vertical; padding:12px;
  font:14px/1.5 ui-monospace, Consolas, monospace; color:inherit; background:#101721;
  border:1px solid #586a80; border-radius:6px; tab-size:2;
}
#client-config-label { overflow-wrap:anywhere; }
#client-config-pi { margin:12px 0; }
#client-config-pi button { margin:0; }
`;

export const clientConfigScript = String.raw`
{
  const fileInput = el('client-config-file');
  const editor = el('client-config-text');
  const filePanel = el('client-config-document');
  const save = el('client-config-save');
  const download = el('client-config-download');
  const providerSelect = el('client-config-provider');
  const affinityHeader = ${JSON.stringify(PI_SESSION_AFFINITY_HEADER)};
  const affinityCompat = ${JSON.stringify(PI_SESSION_AFFINITY_COMPAT)};
  const byteLimit = 1024 * 1024;
  let opened = null;
  let saved = null;
  let downloaded = null;
  let draftBaseline = '';
  let readGeneration = 0;

  function status(message, warning = false) {
    const target = el('client-config-status');
    target.textContent = message;
    target.classList.toggle('warning', warning);
  }

  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isJson = () => /\.json$/i.test(opened?.name ?? '');
  const cleanJson = text => text.replace(/^\uFEFF/, '');
  const dirty = () => editor.value !== draftBaseline;
  function mayDiscard() {
    const undownloaded = saved !== null && saved !== opened.text && saved !== downloaded;
    return (!dirty() && !undownloaded) || window.confirm('Discard changes that have not been downloaded?');
  }

  function piProviders(config) {
    if (!isObject(config?.providers)) return [];
    return Object.entries(config.providers).filter(([, provider]) =>
      isObject(provider) && (provider.api === 'openai-completions' ||
        (provider.api === undefined && Array.isArray(provider.models) &&
          provider.models.some(model => model?.api === 'openai-completions'))));
  }

  function refreshProviders() {
    const prior = providerSelect.value;
    let providers = [];
    if (isJson()) {
      try { providers = piProviders(JSON.parse(cleanJson(editor.value))); } catch {}
    }
    providerSelect.replaceChildren(...providers.map(([name]) => {
      const option = document.createElement('option');
      option.textContent = option.value = name;
      return option;
    }));
    if (providers.some(([name]) => name === prior)) providerSelect.value = prior;
    else if (providers.some(([name]) => name === 'm365')) providerSelect.value = 'm365';
    el('client-config-pi').hidden = providers.length === 0;
  }

  fileInput.addEventListener('change', async () => {
    const generation = ++readGeneration;
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file || !mayDiscard()) return;
    if (file.size > byteLimit) return status('Choose a configuration file up to 1 MiB.', true);

    let text;
    try {
      const bytes = await file.arrayBuffer();
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (text.includes('\0')) throw new Error();
    } catch {
      if (generation === readGeneration) status('This file could not be opened as UTF-8 text.', true);
      return;
    }
    if (generation !== readGeneration) return;

    opened = { name: file.name, text, crlf: text.includes('\r\n') && !/(^|[^\r])\n/.test(text) };
    saved = downloaded = null;
    editor.value = text;
    draftBaseline = editor.value;
    filePanel.hidden = false;
    download.disabled = true;
    el('client-config-label').textContent = 'Contents of ' + file.name;
    refreshProviders();
    status('File opened. Save edits to enable download.');
  });

  editor.addEventListener('input', () => {
    download.disabled = saved === null || dirty();
    status(dirty() ? 'Unsaved edits.' : saved !== null ? 'Saved in this tab.' : 'Save edits to enable download.');
    refreshProviders();
  });

  el('client-config-affinity').addEventListener('click', () => {
    const name = providerSelect.value;
    try {
      const input = cleanJson(editor.value);
      const config = JSON.parse(input, (_key, value) => {
        if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
          throw new Error('This file contains a number the preset cannot safely rewrite. Edit the settings manually.');
        }
        return value;
      });
      const provider = piProviders(config).find(([id]) => id === name)?.[1];
      if (!provider) return status('Select an OpenAI Chat Completions provider from a Pi configuration.', true);
      const [headerName, value] = Object.entries(affinityHeader)[0];
      function setAffinity(entry) {
        if ((entry.headers !== undefined && !isObject(entry.headers)) ||
            (entry.compat !== undefined && !isObject(entry.compat))) {
          throw new Error('The provider or model has a non-object headers or compat setting. Edit it manually.');
        }
        const headers = Object.entries(entry.headers ?? {});
        const reserved = ['x-conversation-id', 'x-m365-new-conversation', 'x-session-id'];
        if (headers.some(([key]) => reserved.includes(key.toLowerCase()))) {
          throw new Error('Remove fixed conversation or session headers from this provider or model before applying the Pi preset.');
        }
        entry.headers = Object.fromEntries(headers.filter(([key]) => key.toLowerCase() !== headerName.toLowerCase()));
        entry.headers[headerName] = value;
        entry.compat = { ...entry.compat, ...affinityCompat };
      }
      setAffinity(provider);
      for (const model of Array.isArray(provider.models) ? provider.models : []) {
        if (isObject(model) && (model.api ?? provider.api) === 'openai-completions' &&
            (model.headers !== undefined || model.compat !== undefined)) setAffinity(model);
      }
      const bom = editor.value.startsWith('\uFEFF') ? '\uFEFF' : '';
      editor.value = bom + JSON.stringify(config, null, 2) + '\n';
      download.disabled = saved === null || dirty();
      status('Applied Pi session affinity to ' + name + '. Review the changes and save.');
    } catch (error) {
      status(error instanceof SyntaxError ? 'Fix the JSON syntax before applying the Pi preset.' : error.message, true);
    }
  });

  save.addEventListener('click', () => {
    if (!opened) return;
    const text = editor.value;
    if (isJson()) {
      try { JSON.parse(cleanJson(text)); } catch { return status('Fix the JSON syntax before saving.', true); }
    }
    const original = opened.text.replace(/\r\n?/g, '\n');
    const output = text === original ? opened.text : opened.crlf ? text.replace(/\n/g, '\r\n') : text;
    if (new TextEncoder().encode(output).byteLength > byteLimit) return status('Reduce the file to 1 MiB or less before saving.', true);
    saved = output;
    draftBaseline = text;
    download.disabled = false;
    status('Saved in this tab. Download a copy for the client machine.');
  });

  download.addEventListener('click', () => {
    if (!opened || saved === null || dirty()) return;
    const url = URL.createObjectURL(new Blob([saved], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = opened.name;
    link.click();
    downloaded = saved;
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status('Downloaded ' + opened.name + '.');
  });

  el('client-config-close').addEventListener('click', () => {
    if (!mayDiscard()) return;
    readGeneration++;
    opened = saved = downloaded = null;
    editor.value = draftBaseline = '';
    filePanel.hidden = true;
    download.disabled = true;
    fileInput.focus();
    status('File closed.');
  });
}
`;
