'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', {fatal: true});
  const from64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  let key = null, generation = 0, previewURL = null;
  const downloadURLs = new Set();
  const login = $('login'), password = $('password'), unlock = $('unlock');
  const viewer = $('viewer');

  async function get(path, type) {
    const response = await fetch(path, {cache: 'no-store', credentials: 'omit'});
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return type === 'json' ? response.json() : new Uint8Array(await response.arrayBuffer());
  }
  async function derive(pw, envelope) {
    const base = await crypto.subtle.importKey('raw', encoder.encode(pw), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({name:'PBKDF2', hash:'SHA-256', salt:from64(envelope.salt), iterations:envelope.iterations},
      base, {name:'AES-GCM', length:256}, false, ['decrypt']);
  }
  async function decrypt(k, bytes, context) {
    if (bytes.length < 28) throw new Error('Invalid encrypted data');
    return crypto.subtle.decrypt({name:'AES-GCM', iv:bytes.subarray(0,12), tagLength:128,
      additionalData:encoder.encode('publication-library-v1:' + context)}, k, bytes.subarray(12));
  }
  function clearPreview() {
    $('preview').removeAttribute('src');
    $('save').removeAttribute('href');
    $('viewer-title').textContent = 'PDF preview';
    if (previewURL) URL.revokeObjectURL(previewURL);
    previewURL = null;
  }
  function lock() {
    generation++;
    key = null;
    if (viewer.open) viewer.close();
    clearPreview();
    for (const url of downloadURLs) URL.revokeObjectURL(url);
    downloadURLs.clear();
    $('articles').replaceChildren();
    $('count').textContent = '';
    $('article-status').textContent = '';
    $('library').hidden = true;
    $('locked').hidden = false;
    $('login-status').textContent = '';
    password.value = '';
    unlock.disabled = false;
    password.focus();
  }
  function para(parent, text, cls) {
    if (!text) return;
    const p = document.createElement('p'); p.className = cls; p.textContent = text; parent.append(p);
  }
  function render(entries) {
    $('articles').replaceChildren();
    $('count').textContent = `(${entries.length})`;
    for (const entry of entries) {
      const li = document.createElement('li');
      para(li, entry.title, 'article-title');
      para(li, entry.authors, 'meta');
      para(li, [entry.journal, entry.year].filter(Boolean).join(' · '), 'meta');
      para(li, entry.doi ? 'DOI: ' + entry.doi : '', 'meta');
      const actions = document.createElement('div'); actions.className = 'actions';
      for (const mode of ['View PDF', 'Download PDF']) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary';
        button.textContent = mode; button.addEventListener('click', () => openArticle(entry, mode, button));
        actions.append(button);
      }
      li.append(actions); $('articles').append(li);
    }
  }
  async function fetchArticle(entry, current) {
    // Legacy, single-file libraries remain readable.
    if (entry.chunks === undefined) return get('files/' + entry.id + '.bin');
    const chunkSize = 20 * 1024 * 1024;
    if (!Number.isSafeInteger(entry.encrypted_size) || entry.encrypted_size < 28 ||
        !Number.isSafeInteger(entry.chunks) || entry.chunks !== Math.ceil(entry.encrypted_size / chunkSize)) {
      throw new Error('Invalid article metadata');
    }
    const encrypted = new Uint8Array(entry.encrypted_size);
    for (let i = 0; i < entry.chunks; i++) {
      if (current !== generation) throw new Error('Library locked');
      $('article-status').textContent = `Retrieving PDF (${i + 1}/${entry.chunks})…`;
      const part = await get('files/' + entry.id + '.' + String(i).padStart(4, '0') + '.bin');
      const offset = i * chunkSize;
      if (part.length !== Math.min(chunkSize, encrypted.length - offset)) throw new Error('Invalid chunk length');
      encrypted.set(part, offset);
    }
    return encrypted;
  }
  async function openArticle(entry, mode, button) {
    const current = generation, activeKey = key;
    if (!activeKey || !/^[0-9a-f]{32}$/.test(entry.id)) return;
    button.disabled = true;
    $('article-status').textContent = 'Decrypting PDF…';
    try {
      const encrypted = await fetchArticle(entry, current);
      if (current !== generation || !key) return;
      $('article-status').textContent = 'Decrypting PDF…';
      const plaintext = await decrypt(activeKey, encrypted, entry.id);
      if (current !== generation || !key) return;
      const blob = new Blob([plaintext], {type:'application/pdf'});
      new Uint8Array(plaintext).fill(0);
      const url = URL.createObjectURL(blob);
      if (mode === 'View PDF') {
        clearPreview(); previewURL = url;
        $('viewer-title').textContent = entry.title;
        $('preview').src = url;
        $('save').href = url; $('save').download = entry.filename;
        if (!viewer.open) viewer.showModal();
      } else {
        downloadURLs.add(url);
        const a = document.createElement('a'); a.href = url; a.download = entry.filename;
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => { URL.revokeObjectURL(url); downloadURLs.delete(url); }, 60000);
      }
      $('article-status').textContent = '';
    } catch (e) {
      if (current === generation) $('article-status').textContent = 'Unable to open this PDF. Reload the page and try again.';
    } finally { button.disabled = false; }
  }
  login.addEventListener('submit', async event => {
    event.preventDefault();
    if (unlock.disabled) return;
    if (!globalThis.crypto?.subtle) { $('login-status').textContent = 'Open this site using HTTPS or localhost.'; return; }
    unlock.disabled = true;
    $('login-status').textContent = 'Unlocking…';
    const current = ++generation;
    let pw = password.value; password.value = '';
    try {
      const envelope = await get('library.json', 'json');
      if (envelope.version !== 1 || envelope.iterations !== 600000 || from64(envelope.salt).length !== 16) throw new Error('Invalid library');
      const candidate = await derive(pw, envelope); pw = '';
      let decoded;
      try { decoded = await decrypt(candidate, from64(envelope.manifest), 'manifest'); }
      catch (e) {
        if (current === generation) $('login-status').textContent = 'Incorrect password or damaged library.';
        return;
      }
      const entries = JSON.parse(decoder.decode(decoded));
      new Uint8Array(decoded).fill(0);
      if (!Array.isArray(entries)) throw new Error('Invalid catalog');
      if (current !== generation) return;
      render(entries); key = candidate;
      $('locked').hidden = true; $('library').hidden = false;
      $('login-status').textContent = ''; $('lock').focus();
    } catch (e) {
      if (current === generation) $('login-status').textContent = 'Could not load the library. Reload the page and try again.';
    } finally { pw = ''; if (current === generation) unlock.disabled = false; }
  });
  $('lock').addEventListener('click', lock);
  $('close').addEventListener('click', () => viewer.close());
  viewer.addEventListener('close', () => { if (!viewer.open) clearPreview(); });
  window.addEventListener('pagehide', lock);
})();
