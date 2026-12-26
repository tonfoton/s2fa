/* Интерфейс хранилища паролей. Подключается после основного скрипта (<script src="/vault-ui.js">). */
(() => {
  const V = { exists: false, unlocked: false, saved: [], lockMinutes: 0, lockAt: null, revealMinutes: 0, revealUntil: null };
  const rawApi = api;

  /* ---------- диалог ввода ---------- */
  function ask(title, text, fields, okText, error) {
    return new Promise((resolve) => {
      const d = el('dialog');
      const inputs = fields.map((f) => el('input', { type: 'password', placeholder: f, autocomplete: 'off', required: true }));
      const cancel = el('button', { type: 'button', textContent: 'Отмена' });
      const form = el('form', { method: 'dialog' },
        el('strong', { textContent: title }),
        el('p', { className: 'note', textContent: text, style: 'margin:6px 0 0' }),
        inputs,
        el('p', { className: 'err', textContent: error || '', style: 'margin:0 0 10px' }),
        el('div', { style: 'display:flex;gap:8px;justify-content:flex-end' }, cancel,
          el('button', { className: 'primary', type: 'submit', textContent: okText })));
      d.append(form); document.body.append(d);
      let done = false;
      const finish = (v) => { if (done) return; done = true; d.close(); d.remove(); resolve(v); };
      cancel.onclick = () => finish(null);
      d.addEventListener('cancel', () => finish(null));
      form.onsubmit = (e) => { e.preventDefault(); finish(inputs.map((i) => i.value)); };
      d.showModal(); inputs[0].focus();
    });
  }
  async function flow(title, text, fields, okText, action) {
    let error = '';
    for (;;) {
      const v = await ask(title, text, fields, okText, error);
      if (!v) return false;
      try { await action(v); return true; } catch (e) { error = e.message; }
    }
  }
  function showSecret(name, pw) {
    const d = el('dialog', { style: 'width:min(420px,94vw)' });
    let timer = null;
    const close = () => { clearInterval(timer); d.close(); d.remove(); };
    const copy = (text, btn) => navigator.clipboard.writeText(text).then(() => {
      const t = btn.textContent; btn.textContent = 'Скопировано'; setTimeout(() => { btn.textContent = t; }, 1200);
    }).catch(() => {});
    const row = (label, value) => {
      const btn = el('button', { textContent: 'Копировать', onclick: () => copy(value, btn) });
      return el('div', { style: 'margin:10px 0' },
        el('div', { className: 'note', style: 'font-size:12px;margin:0 0 4px', textContent: label }),
        el('div', { style: 'display:flex;gap:8px;align-items:center;justify-content:space-between' },
          el('div', { textContent: value, style: 'font:600 16px ui-monospace,monospace;word-break:break-all' }), btn));
    };

    // блок с 2FA-кодом и таймером (живой, как на главной)
    const codeEl = el('div', { style: 'font:700 40px/1.1 ui-monospace,"DejaVu Sans Mono",monospace;letter-spacing:.18em' });
    const barI = el('i', { style: 'width:100%' });
    const bar = el('div', { className: 'bar' }, barI);
    const codeBtn = el('button', { textContent: 'Копировать', onclick: () => copy(codeEl.textContent, codeBtn) });
    const hero = el('div', { className: 'hero', style: 'padding:14px 16px;margin-top:14px;max-width:none' },
      el('div', { className: 'who', textContent: 'Код Steam Guard' }),
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0 10px' }, codeEl, codeBtn), bar);
    const update = () => {
      const left = Math.max(0, state.remaining - (performance.now() - state.fetchedAt) / 1000);
      codeEl.textContent = state.codes[name] || '·····';
      barI.style.width = (left / 30 * 100) + '%';
      bar.classList.toggle('low', left <= 5);
    };
    update(); timer = setInterval(update, 250);

    d.append(
      el('button', { textContent: '×', title: 'Закрыть', ariaLabel: 'Закрыть', onclick: close,
        style: 'position:absolute;top:8px;right:10px;border:0;background:none;font-size:24px;line-height:1;padding:2px 8px;color:var(--muted)' }),
      el('strong', { textContent: `Аккаунт: ${name}` }),
      row('Логин', name), row('Пароль', pw), hero,
      el('p', { className: 'note', textContent: 'Окно закроется через минуту.', style: 'margin:12px 0' }),
      el('div', { style: 'display:flex;justify-content:flex-end' }, el('button', { className: 'primary', textContent: 'Закрыть', onclick: close })));
    d.addEventListener('cancel', close);
    document.body.append(d); d.showModal(); setTimeout(() => { if (d.isConnected) close(); }, 60000);
  }

  /* ---------- действия ---------- */
  const after = async () => { await refreshVault(); await loadItems(); };
  const createVault = async () => (await flow('Создать хранилище',
    'Мастер-пароль шифрует пароли аккаунтов. Восстановить его нельзя — не потеряйте.',
    ['Мастер-пароль (от 10 символов)', 'Повторите мастер-пароль'], 'Создать',
    async ([a, b]) => { if (a !== b) throw new Error('Пароли не совпадают'); await api('/api/vault/create', { master: a }); })) && after();
  const unlockVault = async () => (await flow('Разблокировать хранилище', 'Введите мастер-пароль.', ['Мастер-пароль'], 'Разблокировать',
    async ([m]) => { await api('/api/vault/unlock', { master: m }); })) && after();
  const lockVault = async () => { await api('/api/vault/lock', {}); await after(); };
  const setPassword = async (a) => (await flow(`Пароль аккаунта ${a.name}`, 'Пароль будет сохранён в зашифрованном виде.', ['Пароль Steam'], 'Сохранить',
    async ([pw]) => { await api('/api/vault/set', { name: a.name, password: pw }); })) && after();
  const revealPassword = async (a) => {
    let pw = null;
    try { pw = (await api('/api/vault/reveal', { name: a.name })).password; } // окно просмотра уже открыто?
    catch (e) {
      if (e.code !== 'REVEAL_REQUIRED') { alert(e.message); return; }
      const mins = V.revealMinutes;
      const ok = await flow('Показать пароль',
        mins > 0 ? `Введите мастер-пароль — потом ${mins} мин. пароли всех аккаунтов открываются без повторного ввода.` : 'Введите мастер-пароль.',
        ['Мастер-пароль'], 'Показать',
        async ([m]) => { pw = (await api('/api/vault/reveal', { name: a.name, master: m })).password; });
      if (!ok) return;
    }
    if (pw) showSecret(a.name, pw);
    refreshVault();
  };
  const removePassword = async (a) => { if (confirm(`Удалить сохранённый пароль для ${a.name}?`)) { await api('/api/vault/remove', { name: a.name }); await after(); } };

  /* ---------- состояние ---------- */
  async function reloadAccounts() {
    try { state.accounts = await rawApi('/api/accounts'); renderAccounts(); renderPanel(); } catch {}
  }
  async function refreshVault() {
    try { Object.assign(V, await rawApi('/api/vault')); } catch {}
    renderBar(); syncLoginDialog(); await reloadAccounts();
  }
  api = async (path, body) => {
    if (path === '/api/login' && body && V.unlocked) { const r = $('vRemember'); if (r && r.checked) body = { ...body, remember: true }; }
    const res = await rawApi(path, body);
    if (path === '/api/login') refreshVault();
    return res;
  };

  /* ---------- боковая панель ---------- */
  function renderBar() {
    let b = $('vbar');
    if (!b) { b = el('div', { id: 'vbar', style: 'margin-top:16px;padding:12px 8px 0;border-top:1px solid var(--line)' }); document.querySelector('aside').append(b); }
    const label = !V.exists ? 'Хранилище паролей не создано' : V.unlocked ? 'Хранилище разблокировано' : 'Хранилище заблокировано';
    const btn = !V.exists ? ['Создать хранилище', createVault] : V.unlocked ? ['Заблокировать', lockVault] : ['Разблокировать', unlockVault];
    b.replaceChildren(el('div', { className: 'note', textContent: label, style: 'font-size:13px;margin-bottom:8px' }),
      el('button', { textContent: btn[0], onclick: btn[1] }));
  }

  /* ---------- блок в панели аккаунта ---------- */
  function vaultBlock(a) {
    const saved = V.saved.includes(a.name);
    const box = el('div', { className: 'card', style: 'max-width:640px;margin-top:18px' }, el('h3', { textContent: 'Пароль и автовход' }));
    const row = el('div', { className: 'row' });
    if (!V.exists) {
      box.append(el('p', { textContent: 'Создайте зашифрованное хранилище, чтобы сохранять пароли и входить автоматически, когда сессия истечёт.' }));
      row.append(el('button', { className: 'primary', textContent: 'Создать хранилище', onclick: createVault }));
    } else if (!V.unlocked) {
      box.append(el('p', { textContent: 'Хранилище заблокировано — автовход работает только пока оно разблокировано.' }));
      row.append(el('button', { className: 'primary', textContent: 'Разблокировать', onclick: unlockVault }));
    } else {
      box.append(el('p', { textContent: saved ? 'Пароль сохранён: при истечении сессии вход выполнится автоматически.' : 'Пароль не сохранён.' }));
      row.append(el('button', { className: saved ? '' : 'primary', textContent: saved ? 'Изменить пароль' : 'Сохранить пароль', onclick: () => setPassword(a) }));
      if (saved) row.append(el('button', { textContent: 'Показать', onclick: () => revealPassword(a) }),
        el('button', { className: 'danger', textContent: 'Удалить', onclick: () => removePassword(a) }));
      if (V.revealUntil) {
        const until = new Date(V.revealUntil).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        box.append(el('p', { className: 'note', textContent: `Просмотр паролей открыт до ${until}.` }));
        row.append(el('button', { textContent: 'Закрыть просмотр', onclick: async () => { await api('/api/vault/reveal-close', {}); await refreshVault(); } }));
      }
    }
    box.append(row);
    return box;
  }
  const baseRender = renderPanel;
  renderPanel = function () {
    baseRender();
    const a = cur(); if (!a) return;
    if (!a.loggedIn && state.error && state.error.startsWith('Автовход')) $('panel').prepend(el('p', { className: 'err', textContent: state.error }));
    $('panel').append(vaultBlock(a));
  };

  /* ---------- чекбокс «запомнить» в окне входа ---------- */
  function syncLoginDialog() {
    const form = $('loginForm'); let w = $('vRememberWrap');
    if (!w) {
      w = el('label', { id: 'vRememberWrap', style: 'display:flex;gap:8px;align-items:center;margin:-4px 0 14px;font-size:14px' },
        el('input', { type: 'checkbox', id: 'vRemember', checked: true, style: 'width:auto;margin:0' }), 'Запомнить пароль в хранилище');
      form.insertBefore(w, form.lastElementChild);
    }
    w.style.display = V.unlocked ? 'flex' : 'none';
  }

  refreshVault();
  setInterval(refreshVault, 30000);
})();