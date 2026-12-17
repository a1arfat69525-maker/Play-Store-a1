'use strict';
(() => {
  /* ---------------------------------------------------------------- helpers */
  const $ = (s, r = document) => r.querySelector(s);

  // tiny DOM builder — never uses innerHTML, so user text can't inject HTML
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const nf = new Intl.NumberFormat('bn-BD');
  const fmtNum = (n) => nf.format(n);
  const fmtCount = (n) => (n >= 1000 ? nf.format(Math.round(n / 100) / 10) + 'K' : nf.format(n));
  const fmtSize = (b) => (b >= 1048576 ? nf.format(Math.round(b / 104857.6) / 10) + ' MB' : nf.format(Math.max(1, Math.round(b / 1024))) + ' KB');
  const fmtDate = (iso) => new Date(iso).toLocaleDateString('bn-BD', { day: 'numeric', month: 'long', year: 'numeric' });
  const catName = (c) => (c === 'game' ? 'গেম' : 'অ্যাপ');
  const logoUrl = (a) => `/api/apps/${a.id}/logo?v=${encodeURIComponent(a.updatedAt)}`;
  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

  // remember which version of each app this visitor downloaded, so we can show "আপডেট"
  const installed = () => { try { return JSON.parse(localStorage.getItem('installed') || '{}'); } catch { return {}; } };
  const markInstalled = (id, build) => { try { const o = installed(); o[id] = build; localStorage.setItem('installed', JSON.stringify(o)); } catch {} };

  function toast(msg, bad) {
    const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
    $('#toasts').append(t);
    setTimeout(() => t.remove(), 4000);
  }

  let me = null;
  let maxApkMB = 200;

  async function api(path, opts = {}) {
    const o = { method: opts.method || 'GET', headers: { 'X-Requested-With': 'appstore' } };
    if (opts.body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(opts.body); }
    let r;
    try { r = await fetch('/api' + path, o); } catch { throw new Error('ইন্টারনেট সংযোগ নেই'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (r.status === 401 && me) { me = null; renderNav(); }
      throw Object.assign(new Error(d.error || 'সমস্যা হয়েছে'), { status: r.status });
    }
    return d;
  }

  function xhrUpload(url, file, onProgress) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', url);
      x.setRequestHeader('Content-Type', 'application/vnd.android.package-archive');
      x.setRequestHeader('X-Requested-With', 'appstore');
      x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      x.onload = () => {
        let d = {}; try { d = JSON.parse(x.responseText); } catch {}
        if (x.status >= 200 && x.status < 300) resolve(d);
        else reject(new Error(d.error || 'আপলোড ব্যর্থ হয়েছে'));
      };
      x.onerror = () => reject(new Error('নেটওয়ার্ক সমস্যা — আবার চেষ্টা করুন'));
      x.send(file);
    });
  }

  async function checkApk(file) {
    if (!file) throw new Error('APK ফাইল বেছে নিন');
    if (!/\.apk$/i.test(file.name)) throw new Error('ফাইলটা .apk হতে হবে');
    if (file.size > maxApkMB * 1048576) throw new Error(`APK সর্বোচ্চ ${fmtNum(maxApkMB)}MB হতে পারবে`);
    const b = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (b[0] !== 0x50 || b[1] !== 0x4b || b[2] !== 3 || b[3] !== 4) throw new Error('এটা বৈধ APK ফাইল না');
  }

  // crop to a square and shrink to 512px so every logo looks the same and stays small
  async function logoFromFile(file) {
    if (!file || !/^image\//.test(file.type)) throw new Error('লোগোর জন্য একটা ছবি বেছে নিন');
    const url = URL.createObjectURL(file);
    const img = new Image();
    try {
      await new Promise((ok, bad) => { img.onload = ok; img.onerror = () => bad(new Error('ছবিটা খোলা যায়নি')); img.src = url; });
    } finally { URL.revokeObjectURL(url); }
    const s = Math.min(img.naturalWidth, img.naturalHeight);
    const c = document.createElement('canvas');
    c.width = c.height = 512;
    c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, 512, 512);
    let u = c.toDataURL('image/png');
    if (u.length > 1.8e6) u = c.toDataURL('image/jpeg', 0.9);
    return u;
  }

  /* ------------------------------------------------------------------ modal */
  function modal(title, ...body) {
    const ov = h('div', { class: 'overlay' });
    let locked = false;
    const ctl = {
      close() { ov.remove(); document.removeEventListener('keydown', esc); },
      lock(v) { locked = v; },
    };
    function esc(e) { if (e.key === 'Escape' && !locked) ctl.close(); }
    ov.addEventListener('mousedown', (e) => { if (e.target === ov && !locked) ctl.close(); });
    document.addEventListener('keydown', esc);
    const box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, h('h2', {}, title), ...body);
    ov.append(box);
    $('#modal-root').append(ov);
    const first = box.querySelector('input:not([type=file]),select,textarea');
    if (first) first.focus();
    return ctl;
  }

  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));

  /* ------------------------------------------------------------------- auth */
  function openAuth(mode = 'login', after) {
    let m = mode;
    const err = h('div', { class: 'err' });
    const name = h('input', { type: 'text', maxlength: 30, autocomplete: 'name' });
    const email = h('input', { type: 'email', maxlength: 120, autocomplete: 'email', required: true });
    const pass = h('input', { type: 'password', maxlength: 200, autocomplete: 'current-password', required: true });
    const nameField = field('আপনার নাম', name);
    const submit = h('button', { class: 'btn primary', type: 'submit' });
    const sw = h('div', { class: 'switch' });
    const form = h('form', {}, nameField, field('ইমেইল', email), field('পাসওয়ার্ড', pass, 'কমপক্ষে ৬ অক্ষর'), err,
      h('div', { class: 'modal-actions' }, submit), sw);
    const ctl = modal('', form);
    const title = $('h2', form.parentElement);

    function paint() {
      const signup = m === 'signup';
      title.textContent = signup ? 'নতুন একাউন্ট খুলুন' : 'লগইন করুন';
      nameField.style.display = signup ? '' : 'none';
      pass.autocomplete = signup ? 'new-password' : 'current-password';
      submit.textContent = signup ? 'একাউন্ট খুলুন' : 'লগইন';
      sw.replaceChildren(signup ? 'আগেই একাউন্ট আছে? ' : 'একাউন্ট নেই? ',
        h('a', { onclick: () => { m = signup ? 'login' : 'signup'; err.textContent = ''; paint(); } }, signup ? 'লগইন করুন' : 'একাউন্ট খুলুন'));
    }
    paint();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      submit.disabled = true;
      try {
        const body = m === 'signup'
          ? { name: name.value, email: email.value, password: pass.value }
          : { email: email.value, password: pass.value };
        const d = await api(m === 'signup' ? '/signup' : '/login', { method: 'POST', body });
        me = d.user;
        ctl.close();
        renderNav();
        toast(m === 'signup' ? 'একাউন্ট খোলা হয়েছে, স্বাগতম!' : 'লগইন সফল হয়েছে');
        if (after) after(); else render();
      } catch (ex) { err.textContent = ex.message; submit.disabled = false; }
    });
  }

  async function logout() {
    try { await api('/logout', { method: 'POST' }); } catch {}
    me = null; renderNav();
    if (parseHash().path === '/my') location.hash = '#/';
    else render();
    toast('লগআউট হয়েছে');
  }

  function renderNav() {
    const nav = $('#nav');
    nav.replaceChildren();
    if (me) {
      nav.append(
        h('button', { class: 'btn primary small', onclick: openUpload }, '＋ আপলোড'),
        h('a', { class: 'btn small', href: '#/my' }, 'আমার অ্যাপ'),
        h('button', { class: 'btn small', onclick: logout, title: me.name }, 'লগআউট'),
      );
    } else {
      nav.append(h('button', { class: 'btn primary small', onclick: () => openAuth('login') }, 'লগইন / সাইন আপ'));
    }
  }

  /* ----------------------------------------------------------- upload modal */
  function progressUI() {
    const bar = h('i');
    const label = h('div', { class: 'hint' });
    const box = h('div', { style: 'display:none' }, h('div', { class: 'progress' }, bar), label);
    return {
      box,
      show() { box.style.display = ''; },
      set(p, text) { bar.style.width = Math.round(p * 100) + '%'; label.textContent = text || ''; },
    };
  }

  function openUpload() {
    if (!me) return openAuth('login', openUpload);
    let logoData = null;
    const err = h('div', { class: 'err' });
    const name = h('input', { type: 'text', maxlength: 40, placeholder: 'অ্যাপ/গেমের নাম' });
    const cat = h('select', {}, h('option', { value: 'app' }, 'অ্যাপ'), h('option', { value: 'game' }, 'গেম'));
    const ver = h('input', { type: 'text', maxlength: 20, value: '1.0' });
    const desc = h('textarea', { maxlength: 2000, placeholder: 'অ্যাপটা কী কাজ করে, কী কী সুবিধা আছে লিখুন…' });
    const prev = h('img', { alt: '', src: BLANK });
    const logoIn = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
    const apkIn = h('input', { type: 'file', accept: '.apk,application/vnd.android.package-archive' });
    const prog = progressUI();
    const cancel = h('button', { class: 'btn', type: 'button' }, 'বাতিল');
    const submit = h('button', { class: 'btn primary', type: 'submit' }, 'আপলোড করুন');

    logoIn.addEventListener('change', async () => {
      err.textContent = '';
      try { logoData = await logoFromFile(logoIn.files[0]); prev.src = logoData; }
      catch (ex) { logoData = null; prev.src = BLANK; err.textContent = ex.message; }
    });

    const form = h('form', {},
      field('নাম (একই নামে দুইটা অ্যাপ থাকতে পারবে না)', name),
      field('ধরন', cat),
      field('ভার্সন', ver, 'যেমন 1.0 বা 1.0.3'),
      field('বিবরণ', desc),
      field('লোগো', h('div', { class: 'logo-pick' }, prev, logoIn), 'বর্গাকার ছবি হলে ভালো — আপনা-আপনি ৫১২×৫১২ হয়ে যাবে'),
      field('APK ফাইল', apkIn, `সর্বোচ্চ ${fmtNum(maxApkMB)}MB`),
      err, prog.box,
      h('div', { class: 'modal-actions' }, cancel, submit));
    const ctl = modal('নতুন অ্যাপ/গেম আপলোড', form);
    cancel.addEventListener('click', () => ctl.close());

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      let created = null;
      try {
        if (name.value.trim().length < 2) throw new Error('অ্যাপের নাম লিখুন');
        if (desc.value.trim().length < 10) throw new Error('বিবরণ কমপক্ষে ১০ অক্ষর লিখুন');
        if (!ver.value.trim()) throw new Error('ভার্সন লিখুন');
        if (!logoData) throw new Error('লোগো বেছে নিন');
        const file = apkIn.files[0];
        await checkApk(file);
        ctl.lock(true); submit.disabled = cancel.disabled = true;
        prog.show(); prog.set(0, 'প্রস্তুত হচ্ছে…');
        const d = await api('/apps', { method: 'POST', body: { name: name.value, category: cat.value, description: desc.value, logo: logoData } });
        created = d.app;
        const up = await xhrUpload(`/api/apps/${created.id}/apk?version=${encodeURIComponent(ver.value.trim())}`, file,
          (p) => prog.set(p, `আপলোড হচ্ছে… ${fmtNum(Math.round(p * 100))}%`));
        ctl.lock(false); ctl.close();
        toast('আপলোড সম্পন্ন — অ্যাপটা এখন স্টোরে আছে');
        location.hash = '#/app/' + up.app.id;
      } catch (ex) {
        if (created) api('/apps/' + created.id, { method: 'DELETE' }).catch(() => {});
        err.textContent = ex.message;
        prog.box.style.display = 'none';
        ctl.lock(false); submit.disabled = cancel.disabled = false;
      }
    });
  }

  function openUpdate(app, done) {
    const err = h('div', { class: 'err' });
    const ver = h('input', { type: 'text', maxlength: 20, placeholder: 'এখন: ' + (app.version || '—') });
    const news = h('textarea', { maxlength: 400, placeholder: 'এই আপডেটে কী কী বদলেছে (ঐচ্ছিক)' });
    const apkIn = h('input', { type: 'file', accept: '.apk,application/vnd.android.package-archive' });
    const prog = progressUI();
    const cancel = h('button', { class: 'btn', type: 'button' }, 'বাতিল');
    const submit = h('button', { class: 'btn primary', type: 'submit' }, 'আপডেট দিন');
    const form = h('form', {},
      h('p', { class: 'hint', style: 'margin-top:0' }, 'আগের অ্যাপ ডিলিট করতে হবে না। নতুন APK দিলে এই অ্যাপের পেজেই নতুন ভার্সন চলে আসবে, আর ইউজাররা সেখান থেকে আপডেট করতে পারবে।'),
      field('নতুন ভার্সন', ver, 'যেমন 1.1'),
      field('নতুন কী আছে', news),
      field('নতুন APK ফাইল', apkIn, `সর্বোচ্চ ${fmtNum(maxApkMB)}MB`),
      err, prog.box, h('div', { class: 'modal-actions' }, cancel, submit));
    const ctl = modal(app.name + ' — আপডেট', form);
    cancel.addEventListener('click', () => ctl.close());
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        if (!ver.value.trim()) throw new Error('নতুন ভার্সন লিখুন');
        const file = apkIn.files[0];
        await checkApk(file);
        ctl.lock(true); submit.disabled = cancel.disabled = true;
        prog.show(); prog.set(0, 'আপলোড শুরু হচ্ছে…');
        const q = `version=${encodeURIComponent(ver.value.trim())}&whatsNew=${encodeURIComponent(news.value.trim())}`;
        await xhrUpload(`/api/apps/${app.id}/apk?${q}`, file, (p) => prog.set(p, `আপলোড হচ্ছে… ${fmtNum(Math.round(p * 100))}%`));
        ctl.lock(false); ctl.close();
        toast('আপডেট হয়ে গেছে');
        done();
      } catch (ex) {
        err.textContent = ex.message;
        prog.box.style.display = 'none';
        ctl.lock(false); submit.disabled = cancel.disabled = false;
      }
    });
  }

  function openEdit(app, done) {
    let logoData = null;
    const err = h('div', { class: 'err' });
    const name = h('input', { type: 'text', maxlength: 40, value: app.name });
    const cat = h('select', { value: app.category }, h('option', { value: 'app' }, 'অ্যাপ'), h('option', { value: 'game' }, 'গেম'));
    cat.value = app.category;
    const desc = h('textarea', { maxlength: 2000 }); desc.value = app.description;
    const prev = h('img', { alt: '', src: logoUrl(app) });
    const logoIn = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
    const cancel = h('button', { class: 'btn', type: 'button' }, 'বাতিল');
    const submit = h('button', { class: 'btn primary', type: 'submit' }, 'সেভ করুন');
    logoIn.addEventListener('change', async () => {
      err.textContent = '';
      try { logoData = await logoFromFile(logoIn.files[0]); prev.src = logoData; }
      catch (ex) { logoData = null; err.textContent = ex.message; }
    });
    const form = h('form', {}, field('নাম', name), field('ধরন', cat), field('বিবরণ', desc),
      field('লোগো বদলান (ঐচ্ছিক)', h('div', { class: 'logo-pick' }, prev, logoIn)), err,
      h('div', { class: 'modal-actions' }, cancel, submit));
    const ctl = modal('এডিট করুন', form);
    cancel.addEventListener('click', () => ctl.close());
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = ''; submit.disabled = true;
      try {
        const body = { name: name.value, category: cat.value, description: desc.value };
        if (logoData) body.logo = logoData;
        await api('/apps/' + app.id, { method: 'PUT', body });
        ctl.close(); toast('সেভ হয়েছে'); done();
      } catch (ex) { err.textContent = ex.message; submit.disabled = false; }
    });
  }

  function openDelete(app, done) {
    const err = h('div', { class: 'err' });
    const cancel = h('button', { class: 'btn', type: 'button' }, 'না, থাক');
    const yes = h('button', { class: 'btn primary', type: 'button' }, 'হ্যাঁ, ডিলিট করুন');
    const ctl = modal('ডিলিট করবেন?',
      h('p', {}, `"${app.name}" আর তার APK স্টোর থেকে চিরতরে মুছে যাবে। এটা আর ফেরানো যাবে না।`),
      err, h('div', { class: 'modal-actions' }, cancel, yes));
    cancel.addEventListener('click', () => ctl.close());
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      try { await api('/apps/' + app.id, { method: 'DELETE' }); ctl.close(); toast('ডিলিট হয়েছে'); done(); }
      catch (ex) { err.textContent = ex.message; yes.disabled = false; }
    });
  }

  /* ------------------------------------------------------------------ views */
  let renderId = 0;

  function parseHash() {
    const raw = location.hash.slice(1) || '/';
    const i = raw.indexOf('?');
    return { path: i < 0 ? raw : raw.slice(0, i), q: new URLSearchParams(i < 0 ? '' : raw.slice(i + 1)) };
  }

  function appCard(a) {
    const inst = installed()[a.id];
    const upd = inst !== undefined && inst < a.build;
    return h('a', { class: 'card', href: '#/app/' + a.id },
      upd && h('span', { class: 'badge' }, 'আপডেট'),
      h('img', { src: logoUrl(a), alt: '', loading: 'lazy' }),
      h('div', { class: 'nm' }, a.name),
      h('div', { class: 'sub' }, a.developer),
      h('div', { class: 'sub' }, `${catName(a.category)} · ${fmtSize(a.size)}`));
  }

  async function home(view, q, rid) {
    const st = { q: q.get('q') || '', c: q.get('c') || '', s: q.get('s') || 'new' };
    const input = $('#search-input');
    if (document.activeElement !== input) input.value = st.q;
    const url = (o) => {
      const n = { ...st, ...o }, p = new URLSearchParams();
      if (n.q) p.set('q', n.q); if (n.c) p.set('c', n.c); if (n.s && n.s !== 'new') p.set('s', n.s);
      return '#/?' + p;
    };
    const tab = (c, label) => h('a', { class: 'tab' + (st.c === c ? ' on' : ''), href: url({ c }) }, label);
    const sort = h('select', { 'aria-label': 'সাজান', onchange: () => { location.hash = url({ s: sort.value }); } },
      h('option', { value: 'new' }, 'নতুন আগে'), h('option', { value: 'popular' }, 'জনপ্রিয়'), h('option', { value: 'name' }, 'নাম অনুযায়ী'));
    sort.value = st.s;
    const info = h('div', { class: 'hint', style: 'margin:0 0 10px' });
    const grid = h('div', { class: 'grid' });
    const more = h('button', { class: 'btn more', style: 'display:none' }, 'আরও দেখুন');
    view.replaceChildren(
      h('div', { class: 'toolbar' }, h('div', { class: 'tabs' }, tab('', 'সব'), tab('app', 'অ্যাপ'), tab('game', 'গেম')), sort),
      info, grid, more);

    let offset = 0;
    async function load() {
      more.disabled = true;
      try {
        const p = new URLSearchParams({ sort: st.s, limit: 40, offset });
        if (st.q) p.set('q', st.q); if (st.c) p.set('category', st.c);
        const d = await api('/apps?' + p);
        if (rid !== renderId) return;
        d.apps.forEach((a) => grid.append(appCard(a)));
        offset += d.apps.length;
        info.textContent = d.total ? (st.q ? `"${st.q}" — ${fmtNum(d.total)}টি ফলাফল` : `${fmtNum(d.total)}টি`) : '';
        more.style.display = offset < d.total ? '' : 'none';
        if (!d.total) grid.replaceWith(h('div', { class: 'empty' }, st.q ? `"${st.q}" নামে কিছু পাওয়া যায়নি` : 'এখনো কোনো অ্যাপ বা গেম আপলোড হয়নি। আপনিই প্রথম হতে পারেন!'));
      } catch (ex) { if (rid === renderId) info.textContent = ex.message; }
      more.disabled = false;
    }
    more.addEventListener('click', load);
    await load();
  }

  async function detail(view, id, rid) {
    view.replaceChildren(h('div', { class: 'empty' }, 'লোড হচ্ছে…'));
    let a;
    try { a = (await api('/apps/' + id)).app; }
    catch (ex) { if (rid === renderId) view.replaceChildren(h('div', { class: 'empty' }, ex.message)); return; }
    if (rid !== renderId) return;
    document.title = a.name + ' — অ্যাপ স্টোর';
    const manage = me && (me.admin || me.id === a.ownerId);
    const have = installed()[a.id];
    const isUpd = have !== undefined && have < a.build;
    const refresh = () => render();

    const dl = a.published && h('a', {
      class: 'btn primary', href: `/api/apps/${a.id}/download`,
      onclick: () => {
        markInstalled(a.id, a.build);
        toast('ডাউনলোড শুরু হয়েছে — শেষ হলে ফাইলটা খুলে ইন্সটল করুন');
        setTimeout(() => { if (parseHash().path === '/app/' + a.id) render(); }, 1200);
      },
    }, isUpd ? `আপডেট করুন (${fmtSize(a.size)})` : have === a.build ? 'আবার ডাউনলোড' : `ডাউনলোড (${fmtSize(a.size)})`);

    const facts = a.published && h('div', { class: 'facts' },
      h('div', { class: 'fact' }, h('b', {}, a.version), h('span', {}, 'ভার্সন')),
      h('div', { class: 'fact' }, h('b', {}, fmtSize(a.size)), h('span', {}, 'সাইজ')),
      h('div', { class: 'fact' }, h('b', {}, fmtCount(a.downloads)), h('span', {}, 'ডাউনলোড')),
      h('div', { class: 'fact' }, h('b', {}, fmtDate(a.updatedAt)), h('span', {}, 'সর্বশেষ আপডেট')));

    view.replaceChildren(h('div', { class: 'detail' },
      h('div', { class: 'hero' },
        h('img', { class: 'logo', src: logoUrl(a), alt: '' }),
        h('div', {},
          h('h1', {}, a.name),
          h('div', { class: 'dev' }, a.developer),
          h('div', { style: 'margin-top:6px' }, h('span', { class: 'chip' }, catName(a.category)), ' ', !a.published && h('span', { class: 'chip draft' }, 'খসড়া — APK আপলোড হয়নি')),
          h('div', { class: 'actions' }, dl))),
      isUpd && h('p', { class: 'hint' }, 'আপনার ডাউনলোড করা ভার্সনের চেয়ে নতুন ভার্সন এসেছে। আপডেট করতে নতুন APK ডাউনলোড করে ইন্সটল করুন।'),
      facts,
      a.published && a.whatsNew && h('div', {}, h('h2', {}, 'নতুন কী আছে'), h('div', { class: 'desc' }, a.whatsNew)),
      h('h2', {}, 'বিবরণ'), h('div', { class: 'desc' }, a.description),
      a.published && h('p', { class: 'hint' }, 'ডাউনলোড শেষে APK ফাইলটা খুলুন। ফোনে "অজানা সোর্স থেকে ইন্সটল" অনুমতি দিতে হতে পারে।'),
      a.history.length > 1 && h('div', {}, h('h2', {}, 'ভার্সনের ইতিহাস'),
        h('ul', { class: 'hist' }, a.history.map((v) => h('li', {}, h('b', {}, 'ভার্সন ' + v.version), ' ', h('small', {}, `${fmtDate(v.date)} · ${fmtSize(v.size)}`),
          v.whatsNew && h('div', { class: 'desc' }, v.whatsNew))))),
      manage && h('div', { class: 'owner-actions' },
        h('div', { class: 'actions', style: 'margin:0' },
          h('button', { class: 'btn small primary', onclick: () => openUpdate(a, refresh) }, a.published ? 'নতুন APK দিয়ে আপডেট' : 'APK আপলোড করুন'),
          h('button', { class: 'btn small', onclick: () => openEdit(a, refresh) }, 'এডিট'),
          h('button', { class: 'btn small danger', onclick: () => openDelete(a, () => { location.hash = '#/my'; }) }, 'ডিলিট')))));
  }

  async function mine(view, rid) {
    if (!me) {
      view.replaceChildren(h('div', { class: 'empty' }, 'আপনার অ্যাপ দেখতে লগইন করুন', h('br'), h('br'), h('button', { class: 'btn primary', onclick: () => openAuth('login') }, 'লগইন / সাইন আপ')));
      return;
    }
    view.replaceChildren(h('div', { class: 'empty' }, 'লোড হচ্ছে…'));
    let list;
    try { list = (await api('/apps?owner=me&limit=100&sort=new')).apps; }
    catch (ex) { if (rid === renderId) view.replaceChildren(h('div', { class: 'empty' }, ex.message)); return; }
    if (rid !== renderId) return;
    const refresh = () => render();
    view.replaceChildren(
      h('div', { class: 'toolbar' }, h('h1', { style: 'margin:0' }, 'আমার অ্যাপ ও গেম'), h('button', { class: 'btn primary', style: 'margin-left:auto', onclick: openUpload }, '＋ নতুন আপলোড')),
      ...(list.length ? list.map((a) => h('div', { class: 'row' },
        h('img', { src: logoUrl(a), alt: '' }),
        h('div', { class: 'info' }, h('b', {}, a.name),
          h('span', {}, a.published ? `${catName(a.category)} · ভার্সন ${a.version} · ${fmtCount(a.downloads)} ডাউনলোড` : 'খসড়া — APK আপলোড হয়নি')),
        h('div', { class: 'btns' },
          h('a', { class: 'btn small', href: '#/app/' + a.id }, 'দেখুন'),
          h('button', { class: 'btn small primary', onclick: () => openUpdate(a, refresh) }, a.published ? 'আপডেট' : 'APK দিন'),
          h('button', { class: 'btn small', onclick: () => openEdit(a, refresh) }, 'এডিট'),
          h('button', { class: 'btn small danger', onclick: () => openDelete(a, refresh) }, 'ডিলিট'))))
        : [h('div', { class: 'empty' }, 'এখনো কিছু আপলোড করেননি। "নতুন আপলোড" চেপে আপনার প্রথম অ্যাপ বা গেম দিন।')]));
  }

  function render() {
    const rid = ++renderId;
    const { path, q } = parseHash();
    const view = $('#view');
    document.title = 'অ্যাপ স্টোর';
    let m;
    if (path === '/') home(view, q, rid);
    else if ((m = /^\/app\/([a-f0-9]+)$/.exec(path))) detail(view, m[1], rid);
    else if (path === '/my') mine(view, rid);
    else view.replaceChildren(h('div', { class: 'empty' }, 'পাতাটা পাওয়া যায়নি'));
    window.scrollTo(0, 0);
  }

  /* ------------------------------------------------------------------ start */
  let searchTimer;
  function runSearch() {
    const { path, q } = parseHash();
    const next = new URLSearchParams(path === '/' ? q : '');
    const v = $('#search-input').value.trim();
    if (v) next.set('q', v); else next.delete('q');
    const target = '#/?' + next;
    if (path === '/') { history.replaceState(null, '', target); render(); }
    else location.hash = target;
  }
  $('#search-input').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); });
  $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(searchTimer); runSearch(); });
  window.addEventListener('hashchange', () => { clearTimeout(searchTimer); render(); });

  (async () => {
    try { const d = await api('/me'); me = d.user; maxApkMB = d.maxApkMB || maxApkMB; } catch {}
    renderNav();
    render();
  })();
})();
