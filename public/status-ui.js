(() => {
  const S = {};
  let busy = false, app = '730';
  const GAMES = [['730', 'CS2'], ['570', 'Dota 2'], ['440', 'TF2'], ['753', 'Предметы Steam']];
  const LABEL = { blocked: 'недоступно', warn: 'есть ограничения', clear: 'нет известных блокировок', unknown: 'не удалось определить' };
  const PRIVACY = { public: 'публичный', friendsonly: 'только друзья', private: 'приватный' };
  const TRADEBAN = { none: 'нет', probation: 'испытательный срок', banned: 'да' };
  const CUR = { 1: 'USD', 2: 'GBP', 3: 'EUR', 4: 'CHF', 5: 'RUB', 6: 'PLN', 7: 'BRL', 8: 'JPY', 9: 'NOK', 10: 'IDR', 11: 'MYR', 12: 'PHP', 13: 'SGD', 14: 'THB', 15: 'VND', 16: 'KRW', 17: 'TRY', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'AUD', 22: 'NZD', 23: 'CNY', 24: 'INR', 25: 'CLP', 26: 'PEN', 27: 'COP', 28: 'ZAR', 29: 'HKD', 30: 'TWD', 31: 'SAR', 32: 'AED', 34: 'ARS', 35: 'ILS', 37: 'KZT' };

  const money = (w) => {
    const v = w.balance_cents / 100, code = CUR[w.currency_id];
    try { return code ? new Intl.NumberFormat('ru-RU', { style: 'currency', currency: code }).format(v) : `${v.toFixed(2)} (валюта ${w.currency_id})`; }
    catch { return `${v.toFixed(2)} ${code || ''}`.trim(); }
  };

  async function check(a) {
    busy = true; renderPanel();
    try { S[a.name] = await api(`/api/status?name=${encodeURIComponent(a.name)}&app=${app}`); }
    catch (e) { S[a.name] = { error: e.message }; }
    busy = false; renderPanel();
  }

  const verdict = (title, v, okText) => {
    const list = v.reasons && v.reasons.length ? v.reasons : (v.reason ? [v.reason] : []);
    const ok = v.state === 'ok';
    return el('div', { style: 'margin:8px 0' },
      el('div', { style: 'display:flex;gap:8px;align-items:baseline' },
        el('span', { className: 'tag' + (ok || v.state === 'clear' ? '' : ' warn'), style: ok ? 'color:var(--ok);border-color:var(--ok);font-weight:600' : '', textContent: ok ? okText : LABEL[v.state] }),
        el('strong', { textContent: title })),
      list.map((t) => el('div', { className: 'note', style: 'margin:3px 0 0 4px;font-size:14px', textContent: `• ${t}` })));
  };
  const yn = (v) => (v == null ? 'неизвестно' : v ? 'да' : 'нет');
  const fact = (k, v) => el('span', { className: 'tag', textContent: `${k}: ${v}` });

  function statusBlock(a) {
    const r = S[a.name];
    const box = el('div', { className: 'card', style: 'max-width:640px;margin-top:18px' }, el('h3', { textContent: 'Обмены и торговая площадка' }));
    const select = el('select', { disabled: busy, onchange: (e) => { app = e.target.value; },
      style: 'font:inherit;padding:6px 8px;border-radius:6px;border:1px solid var(--line);background:var(--panel);color:var(--ink)' },
      GAMES.map(([id, name]) => el('option', { value: id, textContent: name, selected: id === app })));
    box.append(el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 6px' },
      el('button', { textContent: busy ? 'Проверяем…' : (r && !r.error ? 'Проверить ещё раз' : 'Проверить'), disabled: busy, onclick: () => check(a) }),
      el('span', { className: 'note', style: 'font-size:13px', textContent: 'инвентарь для сводки:' }), select));
    if (r && r.error) { box.append(el('p', { className: 'err', textContent: r.error })); return box; }
    if (!r) { box.append(el('p', { className: 'note', textContent: 'Читает статус аккаунта, профиль Steam и инвентарь выбранной игры (только чтение).' })); return box; }

    box.append(verdict('Обмены', r.trades, 'доступны'), verdict('Торговая площадка', r.market, 'доступна'));
    const facts = [fact('Лимитированный', yn(r.limited)),
      fact('Торговый бан', r.tradeBan == null ? 'неизвестно' : (TRADEBAN[String(r.tradeBan).toLowerCase()] || r.tradeBan)),
      fact('VAC', yn(r.vac)),
      fact('Профиль', r.privacy == null ? 'не настроен' : (PRIVACY[String(r.privacy).toLowerCase()] || r.privacy))];
    if (r.inventory) facts.push(fact(`Инвентарь ${r.inventory.name}`, `${r.inventory.total}${r.inventory.partial ? '+' : ''} · обмен ${r.inventory.tradable} · продажа ${r.inventory.marketable}`));
    else if (r.inventoryError) facts.push(fact('Инвентарь', 'не прочитан'));
    if (r.wallet) facts.push(fact('Кошелёк', money(r.wallet)));
    box.append(el('div', { style: 'margin:8px 0' }, facts));

    if (r.profileError && /could not be found/i.test(r.profileError)) {
      box.append(el('p', { className: 'note', style: 'font-size:13px;margin:6px 0', textContent:
        'Профиль сообщества этого аккаунта, скорее всего, не настроен, поэтому торговый бан и лимит по нему не прочитать. Откройте Steam → профиль → «Редактировать профиль» — после этого проверка станет полнее.' }));
    }
    if (r.diag) {
      const d = r.diag, yn2 = (v) => (v ? 'да' : 'нет');
      const sess = { ok: 'действует', guest: 'не принята (гость)', rate_limited: 'лимит запросов 429', unknown: 'не удалось проверить' }[d.session] || d.session;
      const eligTxt = d.eligibility ? `allowed=${d.eligibility.allowed ? 1 : 0}, reason=${d.eligibility.reason}` : 'нет данных';
      box.append(el('p', { className: 'note', style: 'font-size:12px;margin:6px 0 0', textContent:
        `Диагностика: сессия — ${sess} (HTTP ${d.sessionStatus ?? '—'}) · eligibility: ${eligTxt} · кошелёк найден: ${yn2(d.hasWallet)}` }));
    }
    box.append(el('p', { className: 'note', style: 'font-size:13px;margin:6px 0 0', textContent:
      `Проверено ${new Date(r.checkedAt).toLocaleTimeString('ru-RU')}. Проверка работает в режиме только чтения (статус аккаунта, профиль и инвентарь). Временные кулдауны (например, после отмены сделки), которые Steam показывает только в окне обмена, здесь не отображаются.` }));
    return box;
  }

  const baseRender = renderPanel;
  renderPanel = function () { baseRender(); const a = cur(); if (a) $('panel').append(statusBlock(a)); };
})();