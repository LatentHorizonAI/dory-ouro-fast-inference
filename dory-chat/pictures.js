'use strict';
// Attached pictures (Scott, 2026-12-27). The page makes each picture a PNG or JPEG of at most 1920 pixels and
// stores it on this computer. The chat keeps only its id, so the saved history stays small.
(() => {
  const MAX_SIDE = 1920, MAX_PICTURES = 6, PNG_LIMIT = 4 * 1024 * 1024;
  const make = (tag, cls = '', text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
  const valid = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
  const address = id => '/picture/' + id;
  let list = [], strip = null, post = null, say = () => {}, changed = () => {}, waiting = 0;

  async function shrink(file) {
    let bitmap;
    try { bitmap = await createImageBitmap(file, {imageOrientation: 'from-image'}); }
    catch { throw Error((file.name || 'This file') + ' is not a picture this window can open. Use PNG, JPEG, WebP or GIF.'); }
    try {
      const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const c = canvas.getContext('2d');
      c.fillStyle = '#fff';                     // transparent parts would otherwise turn black
      c.fillRect(0, 0, canvas.width, canvas.height);
      c.imageSmoothingQuality = 'high';
      c.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = (type, quality) => new Promise((ok, no) => canvas.toBlob(b => b ? ok(b) : no(Error('The picture could not be prepared.')), type, quality));
      const png = await blob('image/png');
      return png.size <= PNG_LIMIT ? png : await blob('image/jpeg', 0.92);
    } finally { bitmap.close(); }
  }
  async function add(files) {
    const pictures = [...files].filter(f => f && (/^image\//.test(f.type) || /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name || '')));
    if (!pictures.length) return void say('Only pictures can be attached. With Tools on, Dory can open other files itself: write where the file is.', true);
    let problem = '';
    for (const file of pictures) {
      if (list.length + waiting >= MAX_PICTURES) { problem = 'You can attach up to ' + MAX_PICTURES + ' pictures to one message.'; break; }
      waiting++;
      draw();
      try {
        const r = await post(await shrink(file)), data = await r.json().catch(() => ({}));
        if (!r.ok || !valid(data.id)) throw Error(data.error || (r.status === 403 ? 'Reload the chat window to reconnect.' : 'The picture could not be stored.'));
        if (!list.some(x => x.id === data.id)) list.push({id: data.id, name: (file.name || 'Picture').slice(0, 120), width: data.width, height: data.height});
      } catch (e) { problem = e.message === 'Failed to fetch' ? 'Reopen Dory Chat from the desktop to reconnect.' : e.message; }
      waiting--;
      draw();
    }
    say(problem, Boolean(problem));
  }
  function draw() {
    strip.replaceChildren(...list.map(p => {
      const item = make('div', 'thumb'), image = make('img'), remove = make('button', '', '×');
      image.src = address(p.id); image.alt = p.name; item.title = p.name;
      remove.type = 'button'; remove.title = 'Remove this picture'; remove.setAttribute('aria-label', 'Remove ' + p.name);
      remove.onclick = () => { list = list.filter(x => x !== p); draw(); };
      item.append(image, remove);
      return item;
    }));
    for (let i = 0; i < waiting; i++) strip.append(make('div', 'thumb loading', '…'));
    strip.hidden = !list.length && !waiting;
    changed();
  }
  // The pictures of a sent message, with what the picture reader wrote about them.
  function render(images) {
    const row = make('div', 'pictures');
    for (const p of (Array.isArray(images) ? images : []).filter(x => valid(x?.id))) {
      const box = make('figure'), link = make('a'), image = make('img');
      link.href = address(p.id); link.target = '_blank'; link.rel = 'noopener noreferrer';
      image.src = address(p.id); image.alt = p.name || 'Attached picture'; image.loading = 'lazy';
      if (p.width > 0 && p.height > 0) { image.width = p.width; image.height = p.height; }
      image.onerror = () => { link.remove(); box.prepend(make('span', 'gone', 'This picture is no longer stored.')); };
      link.append(image);
      box.append(link);
      if (p.description) {
        const seen = make('details');
        seen.append(make('summary', '', 'What Dory was told about it'), make('div', '', p.description));
        box.append(seen);
      } else if (p.error) box.append(make('figcaption', 'failed', 'Dory could not see this picture: ' + p.error));
      row.append(box);
    }
    return row;
  }
  window.DoryPictures = {
    start(o) {
      ({strip, post, say, changed} = o);
      const {button, input, target, drop} = o;
      button.onclick = () => input.click();
      input.onchange = () => { add(input.files); input.value = ''; };
      target.addEventListener('paste', e => {
        const files = [...(e.clipboardData?.files || [])].filter(f => /^image\//.test(f.type));
        // Copying from a document gives both text and a picture of it. Then the text is what the user wants.
        if (!files.length || e.clipboardData.getData('text/plain').trim()) return;
        e.preventDefault();
        add(files);
      });
      let depth = 0;
      const carries = e => [...(e.dataTransfer?.types || [])].includes('Files');
      const mark = on => document.body.classList.toggle('dropping', on);
      drop.addEventListener('dragenter', e => { if (carries(e)) { e.preventDefault(); depth++; mark(true); } });
      drop.addEventListener('dragover', e => { if (carries(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
      drop.addEventListener('dragleave', e => { if (carries(e) && --depth <= 0) { depth = 0; mark(false); } });
      drop.addEventListener('drop', e => { if (!carries(e)) return; e.preventDefault(); depth = 0; mark(false); if (!button.disabled) add(e.dataTransfer.files); });
    },
    add, render,
    busy: () => waiting > 0,
    count: () => list.length,
    list: () => list.map(({id, name, width, height}) => ({id, name, width, height})),
    take() { const out = list; list = []; draw(); return out; },
    put(images) { list = [...(images || []).map(({id, name, width, height}) => ({id, name, width, height})), ...list].slice(0, MAX_PICTURES); draw(); },
    clear() { list = []; draw(); }
  };
})();
