/* Привязка нового аккаунта (мастер, как «Add account» в SDA). Подключается после status-ui.js, до vault-ui.js. */
(() => {
  let dlg = null, body = null, id = null, poll = null, step = '', finished = false;
  const mono = 'font:700 24px ui-monospace,"DejaVu Sans Mono",monospace;letter-spacing:.06em;word-break:break-all';
  const setBody = (...nodes) => body.replaceChildren(...nodes.flat().filter(Boolean));
  const errBox = () => el('p', { className: 'err', style: 'margin:8px 0 0;min-height:1em' });
  const field = (ph, type = 'text') => el('input', { type, placeholder: ph, autocomplete: 'off', required: true });
  const row = (...kids) => el('div', { style: 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px' }, ...kids);

  function close() {
    if (id && !finished && step === 'sms_code' &&
        !confirm('Привязка не завершена. Секреты уже записаны в файл .maFile.pending в папке maFiles — не удаляйте его, пока не разберётесь. Закрыть окно?')) return;
    clearInterval(poll);
    if (id && !finished) api('/api/link/cancel', { id }).catch(() => {});
    dlg.close(); dlg.remove(); dlg = null; id = null; step = ''; finished = false;
  }

  function handle(s) {
    id = s.id || id; step = s.step; clearInterval(poll);
    if (s.step === 'email_code') showCode('Код из письма', s.hint ? `Steam отправил код на почту ${s.hint}.` : 'Steam отправил код на почту аккаунта.', 'Код из письма',
      (code) => api('/api/link/email', { id, code }));
    else if (s.step === 'sms_code') {
      const mail = s.via === 'email';
      showCode(mail ? 'Код из письма' : 'Код из SMS',
        mail ? `Телефон к аккаунту не привязан — Steam отправил код подтверждения привязки на почту${s.hint ? ' ' + s.hint : ' аккаунта'}. Это новое письмо, не то, что было для входа.`
          : (s.hint ? `Steam отправил SMS на номер, оканчивающийся на ${s.hint}.` : 'Steam отправил SMS на привязанный номер.'),
        mail ? 'Код из письма' : 'Код из SMS', (code) => api('/api/link/finalize', { id, code }), s.resumed);
    }
    else if (s.step === 'done') showDone(s);
    else if (s.step === 'error') showError(s.message);
    else showWait(s.step === 'email_confirm' ? 'Откройте письмо от Steam и подтвердите вход по ссылке — окно продолжит само.'
      : s.step === 'enabling' ? 'Создаём аутентификатор…' : 'Входим в аккаунт…');
  }

  function showWait(text) {
    setBody(el('strong', { textContent: 'Привязка аккаунта' }), el('p', { className: 'note', textContent: text }));
    poll = setInterval(async () => {
      try { const s = await api(`/api/link/status?id=${encodeURIComponent(id)}`); if (s.step !== step) handle(s); }
      catch (e) { clearInterval(poll); showError(e.message); }
    }, 2000);
  }

  function showCode(title, text, label, action, resumed) {
    const input = field(label); input.autocomplete = 'one-time-code';
    const err = errBox(); const btn = el('button', { className: 'primary', type: 'submit', textContent: 'Продолжить' });
    const again = step === 'sms_code' ? el('button', { type: 'button', textContent: 'Создать заново', title: 'Steam пришлёт новый код; прежний код и код восстановления станут недействительны',
      onclick: async () => {
        if (!confirm('Аутентификатор будет создан заново: прежний код и прежний код восстановления станут недействительны. Продолжить?')) return;
        again.disabled = true; err.textContent = '';
        try { handle(await api('/api/link/restart', { id })); } catch (ex) { err.textContent = ex.message; again.disabled = false; }
      } }) : null;
    const form = el('form', { method: 'dialog' }, el('strong', { textContent: title }), el('p', { className: 'note', style: 'margin:6px 0 0', textContent: text }),
      resumed ? el('p', { className: 'note', style: 'margin:6px 0 0;font-size:13px', textContent: 'Найдена незавершённая привязка с прошлой попытки — продолжаем её. Если код уже не подходит, нажмите «Создать заново».' }) : null,
      input, err, row(again, btn));
    form.onsubmit = async (e) => {
      e.preventDefault(); btn.disabled = true; err.textContent = '';
      try { handle(await action(input.value)); } catch (ex) { err.textContent = ex.message; btn.disabled = false; input.select(); }
    };
    setBody(form); input.focus();
  }

  function showError(message) {
    setBody(el('strong', { textContent: 'Не получилось' }), el('p', { className: 'err', textContent: message }),
      row(el('button', { textContent: 'Попробовать снова', onclick: () => { id = null; step = ''; showForm(); } }), el('button', { className: 'primary', textContent: 'Закрыть', onclick: close })));
  }

  function showDone(r) {
    finished = true;
    const copy = el('button', { textContent: 'Копировать', onclick: () => navigator.clipboard.writeText(r.revocationCode).then(() => { copy.textContent = 'Скопировано'; setTimeout(() => { copy.textContent = 'Копировать'; }, 1200); }).catch(() => {}) });
    setBody(el('strong', { textContent: `Готово: «${r.accountName}» привязан` }),
      el('p', { className: 'note', style: 'margin:8px 0 4px', textContent: 'Код восстановления:' }),
      el('div', { style: 'display:flex;gap:8px;align-items:center;justify-content:space-between;background:var(--bg);border-radius:8px;padding:10px 12px' }, el('div', { textContent: r.revocationCode, style: mono }), copy),
      el('p', { className: 'err', style: 'margin:10px 0 0', textContent: 'Запишите этот код и храните отдельно от компьютера. Без него аутентификатор не снять, если потеряете maFile.' }),
      el('p', { className: 'note', style: 'margin:8px 0 0;font-size:13px;word-break:break-all', textContent: `maFile: ${r.file}` }),
      row(el('button', { className: 'primary', textContent: 'Готово', onclick: async () => {
        const name = r.accountName; close();
        try { state.accounts = await api('/api/accounts'); renderAccounts(); await selectAccount(name); } catch {}
      } })));
  }

  function showForm() {
    const login = field('Логин Steam'); const pw = field('Пароль', 'password');
    const remember = el('input', { type: 'checkbox', checked: true, style: 'width:auto;margin:0' });
    const rememberWrap = el('label', { style: 'display:none;gap:8px;align-items:center;font-size:14px;margin:0 0 6px' }, remember, 'Сохранить пароль в хранилище');
    api('/api/vault').then((v) => { if (v && v.unlocked) rememberWrap.style.display = 'flex'; }).catch(() => {});
    const err = errBox(); const btn = el('button', { className: 'primary', type: 'submit', textContent: 'Продолжить' });
    const form = el('form', { method: 'dialog' },
      el('strong', { textContent: 'Привязать новый аккаунт' }),
      el('p', { className: 'note', style: 'margin:6px 0 0', textContent: 'Только для своих аккаунтов. Код подтверждения привязки придёт по SMS на телефон аккаунта, а если телефона нет — на почту. Файл maFile появится в папке maFiles.' }),
      login, pw, rememberWrap, err, row(btn));
    form.onsubmit = async (e) => {
      e.preventDefault(); btn.disabled = true; btn.textContent = 'Входим…'; err.textContent = '';
      try { handle(await api('/api/link/start', { accountName: login.value, password: pw.value, remember: remember.checked })); }
      catch (ex) { err.textContent = ex.message; btn.disabled = false; btn.textContent = 'Продолжить'; }
      pw.value = '';
    };
    setBody(form); login.focus();
  }

  function openWizard() {
    if (dlg) return;
    dlg = el('dialog', { style: 'width:min(440px,94vw)' });
    body = el('div');
    dlg.append(el('button', { textContent: '×', title: 'Закрыть', ariaLabel: 'Закрыть', onclick: close,
      style: 'position:absolute;top:8px;right:10px;border:0;background:none;font-size:24px;line-height:1;padding:2px 8px;color:var(--muted)' }), body);
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    document.body.append(dlg); dlg.showModal(); showForm();
  }

  document.querySelector('aside').append(el('div', { id: 'lbar', style: 'margin-top:12px;padding:0 8px' },
    el('button', { textContent: '＋ Привязать новый аккаунт', onclick: openWizard })));
})();