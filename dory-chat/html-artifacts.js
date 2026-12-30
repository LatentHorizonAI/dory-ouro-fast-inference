(function (root) {
  'use strict';

  const MAX_SOURCE = 256000;
  const MAX_ELEMENTS = 6000;
  const CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
  const blockedElements = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'link', 'meta', 'base', 'portal', 'fencedframe', 'applet', 'template', 'noscript', 'plaintext', 'xmp', 'animate', 'animatemotion', 'animatetransform', 'set', 'discard']);
  const svgElements = new Set(['svg', 'g', 'path', 'line', 'polyline', 'polygon', 'circle', 'ellipse', 'rect', 'text', 'tspan', 'defs', 'clippath', 'lineargradient', 'radialgradient', 'stop', 'title', 'desc', 'marker', 'pattern']);
  const urlAttributes = new Set(['href', 'src', 'srcset', 'imagesrcset', 'imagesizes', 'action', 'formaction', 'ping', 'poster', 'data', 'background', 'codebase', 'manifest', 'profile', 'archive', 'longdesc', 'cite', 'usemap', 'lowsrc', 'dynsrc']);

  function isDocument(text) {
    if (typeof text !== 'string' || !text.trim()) return false;
    const start = text.replace(/^\uFEFF/, '').trimStart().replace(/^(?:<!--[\s\S]*?-->\s*)+/, '');
    return /^<!doctype\s+html\b/i.test(start) || /^<(?:html|head|body|style|main|article|section|div|table|svg|h[1-6]|p|ul|ol|form)\b[^>]*>/i.test(start);
  }

  // The returned source is the exact text between complete Markdown fence lines.
  // Offsets let a caller retain the surrounding prose without reparsing the HTML.
  function extract(text) {
    if (typeof text !== 'string') return [];
    if (isDocument(text)) return [{source:text, start:0, end:text.length, language:'html'}];
    const result = [];
    const opener = /^ {0,3}(`{3,}|~{3,})[ \t]*(html|xhtml|svg)[ \t]*\r?\n/gim;
    let match;
    while (result.length < 8 && (match = opener.exec(text))) {
      const fence = match[1];
      const closer = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}[ \\t]*(?:\\r?\\n|$)', 'gm');
      closer.lastIndex = opener.lastIndex;
      const end = closer.exec(text);
      if (!end) continue;
      result.push({source:text.slice(opener.lastIndex, end.index), start:match.index, end:closer.lastIndex, language:match[2].toLowerCase()});
      opener.lastIndex = closer.lastIndex;
    }
    return result;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function previewDocument(source) {
    if (typeof source !== 'string' || source.length > MAX_SOURCE) throw new Error('This HTML is too large to preview. You can still copy the complete source.');
    // Template contents are inert and detached. They are never inserted into the
    // application document; only their sanitised serialisation enters srcdoc.
    const template = document.createElement('template');
    template.innerHTML = source;
    const nodes = [...template.content.querySelectorAll('*')];
    if (nodes.length > MAX_ELEMENTS) throw new Error('This HTML has too many elements to preview. You can still copy the complete source.');
    for (const node of nodes) {
      const tag = node.localName.toLowerCase();
      if (blockedElements.has(tag)) { node.remove(); continue; }
      if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' &&
          (node.namespaceURI !== 'http://www.w3.org/2000/svg' || !svgElements.has(tag))) { node.remove(); continue; }
      if (tag === 'form') {
        const replacement = document.createElement('div');
        for (const child of [...node.childNodes]) replacement.append(child);
        node.replaceWith(replacement);
        continue;
      }
      for (const attribute of [...node.attributes]) {
        const name = attribute.name.toLowerCase();
        const localName = attribute.localName.toLowerCase();
        const rasterImage = tag === 'img' && name === 'src' && /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon);(?:base64,|charset=[^,]+,)/i.test(attribute.value);
        if (name.startsWith('on') || name === 'srcdoc' || name === 'target' || name === 'formtarget' || name === 'download' || name === 'autofocus' || name === 'contenteditable' || name === 'http-equiv' || name === 'is' || name === 'nonce' || name === 'integrity' || (urlAttributes.has(localName) && !rasterImage)) node.removeAttributeNode(attribute);
      }
      if (['button', 'input', 'select', 'textarea', 'fieldset'].includes(tag)) node.setAttribute('disabled', '');
      if (tag === 'audio' || tag === 'video') { node.removeAttribute('autoplay'); node.removeAttribute('controls'); }
    }
    return '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="' + CSP + '"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><style>html{color-scheme:light}body{margin:16px;font-family:system-ui,sans-serif;overflow-wrap:anywhere}img,svg,table{max-width:100%}pre{overflow:auto}</style></head><body>' + template.innerHTML + '</body></html>';
  }

  function createArtifact(source, options) {
    if (typeof source !== 'string') throw new TypeError('HTML source must be text.');
    const section = element('section', 'html-artifact');
    const toolbar = element('div', 'html-artifact-toolbar');
    const title = element('strong', '', String(options?.label || 'HTML').slice(0, 100));
    const copy = element('button', 'html-copy', 'Copy HTML');
    const toggle = element('button', 'html-toggle', 'Preview');
    copy.type = toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    const status = element('div', 'html-artifact-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const raw = element('pre', 'html-artifact-source');
    raw.append(element('code', '', source));
    const fallback = element('textarea', 'html-artifact-copy');
    fallback.readOnly = true;
    fallback.hidden = true;
    fallback.setAttribute('aria-label', 'Complete HTML source to copy');
    const preview = element('div', 'html-artifact-preview');
    preview.hidden = true;
    toolbar.append(title, copy, toggle);
    section.append(toolbar, status, raw, fallback, preview);

    let copyAttempt = 0;
    let copyReset;
    copy.addEventListener('click', async function () {
      const attempt = ++copyAttempt;
      clearTimeout(copyReset);
      copy.textContent = 'Copying…';
      status.textContent = 'Copying complete HTML…';
      fallback.hidden = true;
      let timeout;
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        const operation = navigator.clipboard.writeText(source);
        await Promise.race([
          operation,
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Clipboard timed out')), 1200); })
        ]);
        if (attempt !== copyAttempt) return;
        fallback.hidden = true;
        copy.textContent = 'Copied';
        status.textContent = 'Complete HTML copied.';
        copyReset = setTimeout(() => { if (attempt === copyAttempt) copy.textContent = 'Copy HTML'; }, 1400);
      } catch {
        if (attempt !== copyAttempt) return;
        copy.textContent = 'Copy HTML';
        fallback.value = source;
        fallback.hidden = false;
        fallback.focus();
        fallback.select();
        status.textContent = 'HTML selected — press Ctrl+C to copy, or use Copy in the text menu.';
      } finally {
        clearTimeout(timeout);
      }
    });

    let frame;
    toggle.addEventListener('click', function () {
      if (!preview.hidden) {
        preview.hidden = true;
        raw.hidden = false;
        toggle.textContent = 'Preview';
        toggle.setAttribute('aria-expanded', 'false');
        return;
      }
      try {
        if (!frame) {
          const doc = previewDocument(source);
          frame = element('iframe', 'html-artifact-frame');
          frame.title = String(options?.label || 'HTML preview').slice(0, 100);
          frame.setAttribute('sandbox', '');
          frame.setAttribute('referrerpolicy', 'no-referrer');
          frame.setAttribute('allow', '');
          frame.srcdoc = doc;
          preview.append(frame);
        }
        preview.hidden = false;
        raw.hidden = true;
        toggle.textContent = 'Show source';
        toggle.setAttribute('aria-expanded', 'true');
        status.textContent = 'Preview · HTML and CSS. Scripts, external resources and navigation are disabled.';
      } catch (error) {
        status.textContent = error.message || 'The preview could not be opened. You can still copy the HTML.';
      }
    });
    return section;
  }

  root.DoryHtml = Object.freeze({isDocument, extract, createArtifact, previewDocument, maxSource:MAX_SOURCE});
})(typeof globalThis !== 'undefined' ? globalThis : window);
