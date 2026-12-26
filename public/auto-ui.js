/* Автоподтверждение обменов и маркета (как в SDA). Подключается после основного скрипта, до vault-ui.js. */
(() => {
  const A = { settings: { pollSeconds: 15, scope: 'each', global: { trades: false, market: false }, accounts: {} }, log: [], status: {} };
  const eff = (n) => (A.settings.scope === 'all' ? A.settings.global : (A.settings.accounts[n] || { trades: false, market: false }));
  let logBox = null;

  async function load() {
    try {
      const before = JSON.stringify(A.settings);
      Object.assign(A, await api('/api/autoconfirm'));
      if (JSON.stringify(A.settings) !== before && state.accounts.length) renderAccounts();
    } catch {}
    fillLog();
  }
  async function save(patch) {
    try { Object.assign(A, await api('/api/autoconfirm', patch)); } catch (e) { alert(e.message); }
    renderAccounts(); renderPanel();
  }

  function fillLog() { if (logBox && logBox.isConnected) renderLog(); }
  function renderLog() {
    const rows = A.log.slice(0, 8).map((l) => el('div', { className: 'note', style: 'font-size:13px',
      textContent: `${new Date(l.at).toLocaleTimeString('ru-RU')} · ${l.account} · ${l.result}${l.title ? ': ' + l.title : ''}` }));
    logBox.replaceChildren(...(rows.length ? rows : [el('div', { className: 'note', style: 'font-size:13px', textContent: 'Пока ничего не подтверждалось автоматически.' })]));
  }

  function autoBlock(a) {
    const all = A.settings.scope === 'all';
    const rule = eff(a.name);
    const check = (label, checked, onchange) => el('label', { style: 'display:flex;gap:8px;align-items:center;margin:6px 0' },
      el('input', { type: 'checkbox', checked, onchange, style: 'width:auto;margin:0' }), label);
    const toggle = (key, what) => async (ev) => {
      if (ev.target.checked && !confirm(`Автоматически подтверждать ${what}${all ? ' на ВСЕХ аккаунтах' : ` на аккаунте ${a.name}`}? Подтверждения будут проходить без вашего участия.`)) { ev.target.checked = false; return; }
      const next = { ...rule, [key]: ev.target.checked };
      await save(all ? { global: next } : { account: { name: a.name, ...next } });
    };

    const box = el('div', { className: 'card', style: 'max-width:640px;margin-top:18px' }, el('h3', { textContent: 'Автоподтверждение' }));
    if (!a.canConfirm) { box.append(el('p', { textContent: 'У аккаунта нет identity_secret — автоподтверждение недоступно.' })); return box; }
    box.append(
      check('Применять ко всем аккаунтам', all, (ev) => save({ scope: ev.target.checked ? 'all' : 'each' })),
      el('p', { className: 'note', style: 'margin:0 0 6px', textContent: all ? 'Настройки ниже действуют для ВСЕХ аккаунтов.' : `Настройки ниже — только для «${a.name}».` }),
      check('Подтверждать обмены', !!rule.trades, toggle('trades', 'обмены')),
      check('Подтверждать продажи на маркете', !!rule.market, toggle('market', 'продажи на маркете')),
      el('label', { style: 'display:flex;gap:8px;align-items:center;margin:8px 0' }, 'Проверять каждые',
        el('input', { type: 'number', min: 10, max: 300, value: A.settings.pollSeconds, style: 'width:80px;margin:0',
          onchange: (ev) => save({ pollSeconds: ev.target.value }) }), 'сек (10–300)'));
    const st = A.status[a.name];
    if ((rule.trades || rule.market) && st) {
      box.append(el('p', { className: st.error ? 'err' : 'note', style: 'margin:4px 0',
        textContent: st.error ? `Ошибка: ${st.error}` : `Последняя проверка: ${new Date(st.checkedAt).toLocaleTimeString('ru-RU')}` }));
    }
    logBox = el('div', { style: 'margin-top:10px;border-top:1px solid var(--line);padding-top:8px' });
    box.append(el('p', { className: 'note', style: 'margin:0 0 4px;font-size:13px', textContent: 'Работает на сервере, пока запущен node server.js — вкладка браузера не нужна. Автоматически подтверждаются только обмены и маркет.' }), logBox);
    renderLog();
    return box;
  }

  const baseRender = renderPanel;
  renderPanel = function () { baseRender(); const a = cur(); if (a) $('panel').append(autoBlock(a)); };

  const baseAccounts = renderAccounts;
  renderAccounts = function () {
    baseAccounts();
    document.querySelectorAll('.acct').forEach((b) => {
      const nm = b.querySelector('.nm'); const r = eff(nm.textContent);
      if (r.trades || r.market) nm.append(el('span', { className: 'badge', textContent: 'авто', style: 'background:var(--ok);color:var(--accent-ink)' }));
    });
  };

  load();
  setInterval(load, 10000);
})();
