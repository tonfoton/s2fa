'use strict';

const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const decode = (s) => s.replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, (m) => ENT[m]).replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n));
const cleanItem = (html) => decode(html
    .replace(/<div[\s\S]*?<\/div>/gi, ' ')
    .replace(/<a[\s\S]*?<\/a>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function parseMarketPage(html) {
    const m = /class="[^"]*market_headertip_container_warning[^"]*"/.exec(html);
    if (m) {
        const seg = html.slice(m.index, m.index + 10000);
        const ul = /<ul[^>]*market_restrictions[^>]*>([\s\S]*?)<\/ul>/i.exec(seg);
        const reasons = ul ? [...ul[1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((x) => cleanItem(x[1])).filter(Boolean) : [];
        return { state: 'blocked', reasons: reasons.length ? reasons : ['Steam сообщает об ограничении, но текст причины разобрать не удалось'] };
    }
    if (/market_search|marketWalletBalance|findItemsSearchBox|market_home_listing_table|market_content_block/.test(html)) {
        return { state: 'clear', reasons: [] };
    }
    return { state: 'unknown', reasons: [] };
}

function parseWallet(html) {
    if (!html) return null;
    const rg = html.match(/var\s+g_rgWalletInfo\s*=\s*(\{[\s\S]*?\});/);
    if (rg) {
        try {
            const w = JSON.parse(rg[1]);
            if (w.wallet_balance !== undefined) return { currency_id: Number(w.wallet_currency) || null, balance_cents: Number(w.wallet_balance || 0), delayed_cents: Number(w.wallet_delayed_balance || 0) };
        } catch {}
    }
    const un = html.replace(/&quot;/g, '"');
    const bal = un.match(/"wallet_balance"\s*:\s*"?(\d+)"?/);
    if (bal) {
        const del = un.match(/"wallet_delayed_balance"\s*:\s*"?(\d+)"?/);
        const cur = un.match(/"wallet_currency"\s*:\s*"?(\d+)"?/);
        return { currency_id: cur ? Number(cur[1]) : null, balance_cents: Number(bal[1]), delayed_cents: del ? Number(del[1]) : 0 };
    }
    return null;
}

function summarizeInventory(body) {
    if (!body || typeof body !== 'object' || !body.success) return { total: 0, tradable: 0, marketable: 0, until: null, partial: false };
    const descs = new Map();
    for (const d of body.descriptions || []) descs.set(`${d.classid}_${d.instanceid}`, d);
    let total = 0, tradable = 0, marketable = 0, until = null;
    for (const a of body.assets || []) {
        const d = descs.get(`${a.classid}_${a.instanceid}`);
        if (!d) continue;
        total++;
        if (Number(d.tradable) === 1) tradable++;
        else if (d.cache_expiration) { const t = Date.parse(d.cache_expiration); if (!Number.isNaN(t) && (until === null || t < until)) until = t; }
        if (Number(d.marketable) === 1) marketable++;
    }
    return { total, tradable, marketable, until: until === null ? null : new Date(until).toISOString(), partial: !!body.more_items };
}

function inspectMarketPage(html) {
    html = String(html || '');
    const found = {
        'g_steamID': /g_steamID\s*=\s*"?7656\d{13}/.test(html),
        'account_pulldown': /id="account_pulldown"/.test(html),
        'logged_in:true': /(?:&quot;|")logged_in(?:&quot;|")\s*:\s*true/.test(html),
        'кошелёк': /g_rgWalletInfo|wallet_balance/.test(html),
        'ссылка «войти»': /global_action_link[^>]*login|href="https:\/\/steamcommunity\.com\/login/i.test(html),
    };
    return {
        bytes: html.length,
        loggedIn: found['g_steamID'] || found['account_pulldown'] || found['logged_in:true'] || found['кошелёк'],
        hasWallet: found['кошелёк'],
        hasWarning: /class="[^"]*market_headertip_container_warning[^"]*"/.test(html),
        markers: Object.keys(found).filter((k) => found[k]),
    };
}

const ELIG_REASONS = [
    [1 << 0, 'временный сбой проверки Steam — повторите позже'],
    [1 << 1, 'аккаунт отключён'],
    [1 << 2, 'аккаунт заблокирован (locked down)'],
    [1 << 3, 'лимитированный аккаунт (нужны покупки/пополнение на $5+)'],
    [1 << 4, 'торговый бан Valve'],
    [1 << 5, 'аккаунт не доверенный (нет подтверждённой покупки старше 7 дней)'],
    [1 << 6, 'не включён Steam Guard'],
    [1 << 7, 'Steam Guard включён недавно (нужно 15 дней)'],
    [1 << 8, 'недавний сброс пароля'],
    [1 << 9, 'использован новый способ оплаты'],
    [1 << 11, 'вход с нового устройства (ограничение 7 дней)'],
    [1 << 12, 'недавний возврат средств на кошелёк Steam'],
    [1 << 13, 'новый способ оплаты не удалось подтвердить'],
    [1 << 14, 'нужна покупка в Steam без возвратов в период от 7 дней до 1 года назад'],
    [1 << 15, 'недавно активирован подарочный код кошелька'],
    [1 << 16, 'временное ограничение на обмены (трейд-кулдаун)'],
];

const TRADE_BLOCK_BITS = new Set([1 << 1, 1 << 2, 1 << 4, 1 << 6, 1 << 7, 1 << 8, 1 << 16]);
const TRADE_WARN_BITS = new Set([1 << 11]);
const MARKET_ONLY_MASK = (1 << 3) | (1 << 5) | (1 << 9) | (1 << 12) | (1 << 13) | (1 << 14) | (1 << 15);

function extractCookie(raw, name) {
    const list = Array.isArray(raw) ? raw : (raw ? [String(raw)] : []);
    const re = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`);
    for (const line of list) {
        const m = re.exec(line);
        if (m) return m[1];
    }
    return null;
}

function parseEligibilityCookie(setCookieHeader, jarCookies = '') {
    const val = extractCookie(setCookieHeader, 'webTradeEligibility') || extractCookie(jarCookies, 'webTradeEligibility');
    if (!val) return null;
    try {
        const j = JSON.parse(decodeURIComponent(val));
        if (typeof j !== 'object' || j === null || j.allowed === undefined) return null;
        return {
            allowed: Boolean(Number(j.allowed)),
            reason: Number(j.reason) || 0,
            allowedAt: Number(j.allowed_at_time) || 0,
            formsRequested: Boolean(Number(j.forms_requested)),
        };
    } catch {
        return null;
    }
}

function formatAllowedAt(ts) {
    if (!ts || ts <= Math.floor(Date.now() / 1000)) return null;
    const dt = new Date(ts * 1000).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
    return `ориентировочно откроется ${dt}`;
}

function decodeEligibility(e) {
    if (!e) return { state: 'unknown', reasons: [] };
    if (e.allowed) return { state: 'ok', reasons: [] };
    const reasons = [];
    let knownMask = 0;
    for (const [bit, text] of ELIG_REASONS) {
        knownMask |= bit;
        if (e.reason & bit) reasons.push(text);
    }
    if (e.formsRequested) reasons.push('Steam требует заполнить налоговую форму (лимит продаж в год)');
    const unknownBits = e.reason & ~knownMask & ~(1 << 10);
    if (unknownBits || !reasons.length) reasons.push(`ограничение торговой площадки (код ${e.reason})`);
    const until = formatAllowedAt(e.allowedAt);
    if (until) reasons.push(until);
    return { state: 'blocked', reasons };
}

function decodeTradeEligibility(e) {
    if (!e) return { state: 'unknown', reasons: [] };
    if (e.allowed) return { state: 'ok', reasons: [] };
    const blocked = [];
    const warned = [];
    for (const [bit, text] of ELIG_REASONS) {
        if (!(e.reason & bit)) continue;
        if (TRADE_BLOCK_BITS.has(bit)) blocked.push(text);
        else if (TRADE_WARN_BITS.has(bit)) warned.push(text);
    }
    const until = formatAllowedAt(e.allowedAt);
    if (blocked.length) {
        if (until) blocked.push(until);
        return { state: 'blocked', reasons: blocked };
    }
    if (warned.length) {
        if (until) warned.push(until);
        return { state: 'warn', reasons: warned };
    }
    if (e.reason & (1 << 0)) {
        return { state: 'unknown', reasons: ['временный сбой проверки Steam — повторите позже'] };
    }
    const unknownBits = e.reason & ~MARKET_ONLY_MASK & ~(1 << 10);
    if (unknownBits) {
        return { state: 'unknown', reasons: [`не удалось однозначно определить ограничения обменов (код ${e.reason})`] };
    }
    return { state: 'market_only', reasons: [] };
}

module.exports = { parseMarketPage, parseWallet, summarizeInventory, inspectMarketPage, parseEligibilityCookie, decodeEligibility, decodeTradeEligibility };