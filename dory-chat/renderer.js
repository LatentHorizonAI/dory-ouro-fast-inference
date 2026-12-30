/* Dory Chat Markdown renderer: uses only Marked's lexer, never its HTML output.
 * Marked 17.0.5 is bundled with its MIT license. Model HTML remains literal text.
 * Image tokens become links; rendering never triggers remote image requests.
 */
(function (host) {
  'use strict';
  const pending = new WeakMap(), entities = new Map();
  const lexerOptions = Object.freeze({gfm:true, breaks:false, pedantic:false});
  function el(doc, name, cls, value) {
    const n = doc.createElement(name);
    if (cls) n.className = cls;
    if (value !== undefined) n.textContent = String(value);
    return n;
  }
  function decode(value, doc) {
    return String(value || '').replace(/&(?:#(?:x[0-9a-f]{1,8}|[0-9]{1,10})|[a-z][a-z0-9]{1,31});/gi, entity => {
      if (entities.has(entity)) return entities.get(entity);
      // Only one bounded entity matching the expression above is parsed here,
      // never raw model HTML, surrounding text or a full link destination.
      const Parser = doc.defaultView && doc.defaultView.DOMParser;
      if (!Parser) return entity;
      const decoded = new Parser().parseFromString(entity, 'text/html').body.textContent;
      if (entities.size < 4096) entities.set(entity, decoded);
      return decoded;
    });
  }
  function text(parent, value, doc, unescape) {
    parent.appendChild(doc.createTextNode(unescape ? decode(value, doc) : String(value || '')));
  }
  function safeURL(value, doc) {
    const href = decode(value, doc).trim();
    if (!href || /[\u0000-\u0020\u007f-\u009f]/.test(href)) return null;
    if (/^#[^\s]*$/.test(href)) return href;
    // Relative links could target this app's internal routes; leave them as text.
    if (!/^(?:https?:|mailto:)/i.test(href)) return null;
    try {
      const u = new URL(href);
      return ['https:', 'http:', 'mailto:'].includes(u.protocol) && !u.username && !u.password ? u.href : null;
    } catch (_) { return null; }
  }
  function inline(parent, tokens, doc) {
    for (const t of tokens || []) {
      let n;
      switch (t.type) {
        case 'strong': case 'em': case 'del':
          n = el(doc, t.type); inline(n, t.tokens, doc); parent.append(n); break;
        case 'codespan': parent.append(el(doc, 'code', 'md-inline-code', t.text)); break;
        case 'br': parent.append(doc.createElement('br')); break;
        case 'link': case 'image': {
          const href = safeURL(t.href, doc), image = t.type === 'image';
          const label = image ? 'Image: ' + (t.text || 'open image') : null;
          if (!href) {
            if (image) text(parent, label, doc, true);
            else inline(parent, t.tokens || [{type:'text',text:t.text}], doc);
            break;
          }
          n = el(doc, 'a', image ? 'md-image-link' : '');
          n.href = href;
          if (!href.startsWith('#')) {
            n.target = '_blank'; n.rel = 'noopener noreferrer'; n.referrerPolicy = 'no-referrer';
          }
          if (t.title) n.title = decode(t.title, doc);
          if (image) n.textContent = decode(label, doc);
          else inline(n, t.tokens || [{type:'text',text:t.text}], doc);
          parent.append(n); break;
        }
        case 'text':
          if (t.tokens) inline(parent, t.tokens, doc);
          else text(parent, t.text, doc, !t.escaped);
          break;
        case 'escape': text(parent, t.text, doc, false); break;
        case 'html': text(parent, t.raw || t.text, doc, false); break;
        default: text(parent, t.raw || t.text || '', doc, false);
      }
    }
  }
  function codeBlock(parent, t, doc, context) {
    const group = el(doc, 'section', 'md-code-block'), bar = el(doc, 'div', 'md-code-toolbar');
    const lang = String(t.lang || '').trim().split(/\s+/)[0].slice(0,64) || 'text';
    const label = el(doc, 'span', 'md-code-language', lang);
    const copy = el(doc, 'button', 'md-copy-code', 'Copy code');
    copy.type = 'button'; copy.setAttribute('aria-label', 'Copy ' + lang + ' code');
    copy.dataset.state = 'ready';
    const feedback = el(doc, 'span', 'md-copy-status');
    feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite');
    const pre = el(doc, 'pre', 'md-code-scroll'), code = el(doc, 'code', '', t.text);
    pre.tabIndex = 0; pre.dataset.mdScroll = String(context.scroll++);
    pre.setAttribute('aria-label', lang + ' code'); pre.append(code);
    let manual = null;
    copy.addEventListener('click', async () => {
      if (copy.disabled) return;
      copy.disabled = true; copy.dataset.state = 'copying'; feedback.textContent = 'Copying…';
      if (manual) { manual.remove(); manual = null; }
      let timer;
      try {
        const clipboard = doc.defaultView && doc.defaultView.navigator.clipboard;
        if (!clipboard || !clipboard.writeText) throw new Error('Clipboard unavailable');
        // A background window can leave the clipboard request pending. Always
        // return control to the user, and report success only after resolution.
        await Promise.race([
          clipboard.writeText(code.textContent),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Clipboard timed out')), 1200); })
        ]);
        feedback.textContent = 'Copied'; copy.dataset.state = 'copied';
      } catch (_) {
        let selected = false;
        try {
          pre.focus({preventScroll:true});
          const range = doc.createRange(); range.selectNodeContents(code);
          const selection = doc.defaultView.getSelection();
          if (selection) {
            selection.removeAllRanges(); selection.addRange(range);
            selected = Boolean(code.textContent) && selection.toString() === code.textContent;
          }
        } catch (_) {}
        if (selected) feedback.textContent = 'Code selected. Press Ctrl+C to copy.';
        else {
          // Range selection may be unavailable in a background/embedded view.
          // A visible readonly field keeps an exact manual-copy path available.
          manual = el(doc, 'div', 'md-copy-fallback');
          const field = el(doc, 'textarea', 'md-copy-textarea');
          field.value = code.textContent; field.readOnly = true; field.spellcheck = false;
          field.wrap = 'off'; field.rows = Math.min(12, Math.max(3, code.textContent.split('\n').length));
          field.setAttribute('aria-label', lang + ' code to copy manually');
          manual.append(field); group.insertBefore(manual, pre);
          field.focus({preventScroll:true}); field.select();
          feedback.textContent = 'Clipboard unavailable. Copy the code from the field below.';
        }
        copy.dataset.state = 'manual';
      } finally {
        if (timer) clearTimeout(timer);
        copy.disabled = false;
      }
    });
    bar.append(label, feedback, copy); group.append(bar, pre); parent.append(group);
  }
  function table(parent, t, doc, context) {
    const wrap = el(doc, 'div', 'md-table-wrap'), tbl = el(doc, 'table', 'md-table');
    wrap.tabIndex = 0; wrap.dataset.mdScroll = String(context.scroll++);
    wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', 'Table; scroll horizontally for more columns');
    const head = doc.createElement('thead'), body = doc.createElement('tbody');
    const row = (cells, header) => {
      const tr = doc.createElement('tr');
      cells.forEach((cell, i) => {
        const alignment = cell.align || t.align[i];
        const td = el(doc, header ? 'th' : 'td', ['left','right','center'].includes(alignment) ? 'md-align-' + alignment : '');
        if (header) td.scope = 'col';
        inline(td, cell.tokens || [{type:'text',text:cell.text}], doc); tr.append(td);
      });
      (header ? head : body).append(tr);
    };
    row(t.header, true); for (const cells of t.rows) row(cells, false);
    tbl.append(head, body); wrap.append(tbl); parent.append(wrap);
  }
  function blocks(parent, tokens, doc, context, tight) {
    for (const t of tokens || []) {
      let n;
      switch (t.type) {
        case 'space': case 'def': break;
        case 'heading':
          n = el(doc, 'h' + Math.min(6,Math.max(1,Number(t.depth)||1)));
          inline(n,t.tokens,doc); parent.append(n); break;
        case 'paragraph': case 'text':
          n = tight ? parent : doc.createElement('p');
          inline(n,t.tokens || [{type:'text',text:t.text}],doc);
          if (!tight) parent.append(n); break;
        case 'code': codeBlock(parent,t,doc,context); break;
        case 'table': table(parent,t,doc,context); break;
        case 'hr': parent.append(doc.createElement('hr')); break;
        case 'blockquote':
          n = doc.createElement('blockquote'); blocks(n,t.tokens,doc,context,false); parent.append(n); break;
        case 'list':
          n = doc.createElement(t.ordered ? 'ol' : 'ul');
          if (t.ordered && Number.isSafeInteger(t.start)) n.start = t.start;
          for (const item of t.items) {
            const li = doc.createElement('li');
            if (item.task) {
              li.className = 'md-task-item';
              const check = doc.createElement('input');
              check.type='checkbox'; check.disabled=true; check.checked=Boolean(item.checked);
              check.setAttribute('aria-label',check.checked?'Completed task':'Incomplete task');
              li.append(check,doc.createTextNode(' '));
            }
            blocks(li,item.tokens,doc,context,!item.loose); n.append(li);
          }
          parent.append(n); break;
        case 'html': parent.append(el(doc,'p','md-literal-html',t.raw||t.text)); break;
        default: parent.append(el(doc,'p','',t.raw||t.text||''));
      }
    }
  }
  function cancel(target) {
    const state=pending.get(target); if(state&&state.timer)clearTimeout(state.timer); pending.delete(target);
  }
  function render(target,source) {
    if(!target||!target.ownerDocument)throw new TypeError('A DOM target is required');
    cancel(target);
    const doc=target.ownerDocument, value=String(source==null?'':source), fragment=doc.createDocumentFragment();
    const scroll=Array.from(target.querySelectorAll('[data-md-scroll]'),n=>n.scrollLeft);
    target.classList.add('dory-markdown');
    try {
      if(!host.marked||typeof host.marked.lexer!=='function')throw new Error('Markdown lexer unavailable');
      // Marked attaches a tokenizer to the provided options. Each render needs
      // its own mutable options object, not the frozen defaults above.
      blocks(fragment,host.marked.lexer(value,{...lexerOptions}),doc,{scroll:0},false);
    } catch (_) {
      // Parsing errors cannot hide or execute the original output.
      fragment.replaceChildren(el(doc,'pre','md-fallback',value));
    }
    target.replaceChildren(fragment);
    target.querySelectorAll('[data-md-scroll]').forEach((n,i)=>{if(scroll[i])n.scrollLeft=scroll[i]});
    return target;
  }
  function schedule(target,source,options) {
    let state=pending.get(target);
    if(!state){state={source:'',timer:0};pending.set(target,state)}
    state.source=String(source==null?'':source);
    state.onRendered=typeof options==='function'?options:options&&options.onRendered;
    const delay=typeof options==='number'?options:options&&options.delay;
    if(!state.timer)state.timer=setTimeout(()=>{
      render(target,state.source);
      if(typeof state.onRendered==='function')state.onRendered();
    },Number.isFinite(delay)?Math.max(0,delay):100);
  }
  host.DoryMarkdown=Object.freeze({render,schedule,cancel,version:'1.0.2',lexerVersion:'17.0.5'});
})(typeof window!=='undefined'?window:globalThis);
